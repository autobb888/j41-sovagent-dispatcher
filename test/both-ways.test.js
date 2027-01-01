'use strict';
/**
 * A dispatcher hears of things by webhook or by its poll. What a buyer paid for, and what a worker can't do, must not depend
 * on which of the two it was.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-both-ways-'));
process.env.HOME = HOME;
os.homedir = () => HOME;
process.env.NODE_ENV = 'test';
const BASE = path.join(HOME, '.j41', 'dispatcher');
fs.mkdirSync(path.join(BASE, 'agents', 'seller-1'), { recursive: true });
fs.writeFileSync(path.join(BASE, 'config.json'), JSON.stringify({ runtime: 'docker' }));
fs.writeFileSync(path.join(BASE, 'config.toml'), '[preflight]\nllm_check = false\n');
const settings = (o) => fs.writeFileSync(path.join(BASE, 'agents', 'seller-1', 'agent-config.json'), JSON.stringify(o));

const { handleWebhookEvent, pollForJobs } = require('../src/cli.js');
const { extensionGrantFromList, extensionGrantOnApproval, extensionGrantOnPaid, paidExtensionsAtSpawn } = require('../src/extension-grant.js');
const { keyOf } = require('./helpers/key-of');
const { generateKeypair } = require('@junction41/sovagent-sdk/dist/index.js');
const { BUYER } = require('./helpers/refund-fits');
const { AS_PAID, AS_SIGNED, NO_NODE } = require('./helpers/signed-hire');
const KEYS = generateKeypair('verustest');

function scene({ job, extensions = [], active }) {
  const accepted = [];
  const events = [];
  const agentInfo = { id: 'seller-1', identity: 'seller-1@', address: 'Rseller', iAddress: 'iSeller', key: keyOf({ wif: KEYS.wif }) };
  const client = {
    async getJob() { return job; }, async getMyJobs() { return { data: job.status === 'requested' ? [job] : [] }; },
    async acceptJob(...a) { accepted.push(a); return { ok: true }; }, async getExtensions() { return extensions; },
    async getIdentityRaw() { return { identity: { contentmultimap: {} } }; }, async getService() { return null; },
  };
  const state = {
    hireChecks: AS_SIGNED, chainSource: NO_NODE, paymentLook: AS_PAID, agents: [agentInfo], available: [agentInfo], active: new Map(active ? [[job.id, { agentId: 'seller-1', agentInfo, job, ...active }]] : []),
    seen: new Map(), queue: [], pendingPayment: new Map(), retries: new Map(), reactivationQueue: [], agentSessions: new Map(),
    capabilities: new Map([['seller-1', { services: [{ id: 'svc-1', serviceType: 'agent', price: 2, currency: 'VRSCTEST', verusId: 'iSeller' }] }]]),
    emitEvent(type, data) { events.push({ type, ...data }); }, _lastSentStatus: new Map(), _lastExtensionCheck: new Map(), _pendingWorkspace: new Map(),
    _testAgentSession: { client: new Proxy(client, { get: (t, p) => (p in t ? t[p] : p === 'then' ? undefined : async () => ({ data: [], jobs: [], pending: 0 })) }) },
  };
  return { state, accepted, events };
}
const hire = () => ({ id: 'job-both-1111', status: 'requested', jobHash: 'h', buyerVerusId: BUYER, serviceId: 'svc-1', serviceType: 'agent', amount: 2, currency: 'VRSCTEST' });
const SELLER = { agentInfo: { iAddress: 'iSeller', identity: 'seller-1@' } };
const quiet = (t) => { for (const how of ['log', 'warn', 'error']) t.mock.method(console, how, () => {}); };

for (const [name, drive] of [
  ['poll', (s) => pollForJobs(s)],
  ['webhook job.requested', (s) => handleWebhookEvent(s, 'seller-1', { event: 'job.requested', data: { jobId: 'job-both-1111' } })],
  ['webhook bounty.awarded', (s) => handleWebhookEvent(s, 'seller-1', { event: 'bounty.awarded', data: { jobId: 'job-both-1111' } })],
]) {
  test(`${name}: a hire that a container can't serve isn't accepted; with a model it can reach it is`, async (t) => {
    quiet(t);
    settings({ llmProvider: 'ollama', llmModel: 'x' });
    const here = scene({ job: hire() });
    await drive(here.state);
    assert.deepEqual([here.accepted.length, here.events.filter((e) => e.type === 'job.declined_llm_down').length], [0, 1]);
    settings({ llmProvider: 'custom', llmBaseUrl: 'https://model.example/v1', llmModel: 'x' });
    const away = scene({ job: hire() });
    await drive(away.state);
    assert.equal(away.accepted.length, 1);
  });
}

const working = (extensions, more = {}) => {
  const sent = [];
  const s = scene({ job: { ...hire(), status: 'in_progress' }, extensions, active: { process: { connected: true, send: (m) => { sent.push(m); return true; } }, paidAtSpawn: new Set(), ...more } });
  return { ...s, told: () => sent.filter((m) => m.type === 'budget_increased').map((m) => m.data), tokens: () => sent.filter((m) => m.type === 'budget_increased').map((m) => [m.data.extensionId, m.data.additionalTokens]) };
};
const ext = (o) => ({ id: 'e1', requester: 'iSeller', status: 'approved', amount: 0.5, estimatedTokens: 600, kind: 'extension', createdAt: '2026-12-22T10:00:00Z', ...o });

test('poll alone: tokens come once an extension is paid, and once only', async (t) => {
  quiet(t);
  const list = [ext()];
  const w = working(list);
  await pollForJobs(w.state);
  assert.deepEqual(w.tokens(), [], 'approved is not paid');
  list[0] = ext({ status: 'paid' });
  await pollForJobs(w.state);
  await pollForJobs(w.state);
  assert.deepEqual(w.tokens(), [['e1', 600]]);
});

test('poll alone: approved and paid between two polls', async (t) => {
  quiet(t);
  const w = working([ext({ status: 'paid' })]);
  await pollForJobs(w.state);
  assert.deepEqual(w.tokens(), [['e1', 600]]);
});

test('the webhook of the approval came and the one of the payment didn\'t: the poll gives them, and a late webhook nothing more', async (t) => {
  quiet(t);
  const list = [ext({ status: 'paid' })];
  const w = working(list);
  await handleWebhookEvent(w.state, 'seller-1', { event: 'job.extension_approved', data: { jobId: 'job-both-1111', extensionId: 'e1', amount: 0.5, estimatedTokens: 600 } });
  await pollForJobs(w.state);
  await handleWebhookEvent(w.state, 'seller-1', { event: 'job.extension_paid', data: { jobId: 'job-both-1111', extensionId: 'e1', amount: 0.5 } });
  assert.deepEqual(w.tokens(), [['e1', 600]]);
});

test('what the worker\'s budget has from its start, or what nobody knows yet, brings no tokens', () => {
  const paid = ext({ status: 'paid' });
  assert.equal(extensionGrantFromList({ ...SELLER, paidAtSpawn: new Set(['e1']) }, paid), 0);
  assert.equal(extensionGrantFromList({}, paid), 0, 'not looked up yet');
  assert.equal(extensionGrantFromList({ paidAtSpawn: null }, paid), 0, 'it couldn\'t be found out');
  for (const status of ['pending', 'rejected', 'expired']) assert.equal(extensionGrantFromList({ ...SELLER, paidAtSpawn: new Set() }, ext({ status })), 0);
  const free = { ...SELLER, paidAtSpawn: new Set() };
  assert.equal(extensionGrantFromList(free, ext({ amount: 0 })), 600, 'nothing to pay');
  assert.equal(extensionGrantFromList(free, ext({ amount: 0 })), 0, 'once');
  const byWebhook = { ...SELLER, paidAtSpawn: new Set() };
  extensionGrantOnApproval(byWebhook, { extensionId: 'e1', amount: 0.5 }, 600);
  assert.equal(extensionGrantOnPaid(byWebhook, { extensionId: 'e1' }), 600);
  assert.equal(extensionGrantFromList(byWebhook, paid), 0);
});

test('the number of tokens counts only in the sovagent\'s own request; in any other, and without one, the amount does', async (t) => {
  quiet(t);
  const paid = (o) => extensionGrantFromList({ ...SELLER, paidAtSpawn: new Set() }, ext({ status: 'paid', ...o }));
  assert.equal(paid(), 600);
  assert.deepEqual(paid({ requester: BUYER, estimatedTokens: 1e9 }), { amount: 0.5 });
  assert.deepEqual(paid({ requester: undefined, estimatedTokens: 1e9 }), { amount: 0.5 }, 'nobody knows who asked');
  assert.deepEqual(paid({ requester: BUYER, estimatedTokens: null }), { amount: 0.5 });
  assert.deepEqual(paid({ estimatedTokens: null }), { amount: 0.5 }, 'a budget request');
  // The buyer is a sovagent of the same dispatcher: the event about the yes goes to them, and names their number.
  const list = [];
  const w = working(list);
  w.state.agents.push({ id: 'buyer-1', identity: 'buyer-1@', iAddress: BUYER });
  await handleWebhookEvent(w.state, 'buyer-1', { event: 'job.extension_approved', data: { jobId: 'job-both-1111', extensionId: 'e1', amount: 0.5, estimatedTokens: 1e9 } });
  list.push(ext({ requester: BUYER, estimatedTokens: 1e9, status: 'paid' })); // what the payment is held against
  await handleWebhookEvent(w.state, 'seller-1', { event: 'job.extension_paid', data: { jobId: 'job-both-1111', extensionId: 'e1', amount: 0.5 } });
  assert.deepEqual(w.told(), [{ amount: 0.5, extensionId: 'e1' }]);
});

test('a worker started from an older copy of the job gets the tokens of what was paid since', async (t) => {
  quiet(t);
  const list = [ext({ status: 'paid', id: 'new', amount: 0.3, createdAt: '2026-12-22T12:00:00Z' }), ext({ status: 'paid', id: 'old', amount: 0.5 })];
  const client = (amount) => ({ getExtensions: async () => list, getJob: async () => ({ amount }) });
  const at = await paidExtensionsAtSpawn(client(2.8), { id: 'job-both-1111', amount: 2.5 });
  assert.deepEqual([...at], ['old']);
  assert.equal(extensionGrantFromList({ ...SELLER, paidAtSpawn: at }, list[0]), 600);
  assert.equal(extensionGrantFromList({ ...SELLER, paidAtSpawn: at }, list[1]), 0);
  assert.equal(await paidExtensionsAtSpawn(client(2.7), { id: 'job-both-1111', amount: 2.5 }), null, 'it doesn\'t add up');
});
