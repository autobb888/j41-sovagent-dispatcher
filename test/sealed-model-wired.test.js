'use strict';
/**
 * Calls of a model in a sealed hire in the dispatcher as it runs: its poll, its webhooks and what it does after a crash, all of cli.js, and the door for calls as cli.js knows it. That
 * what the hire says and does is right stands in sealed-model.test.js.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-sealed-model-wired-'));
process.env.HOME = HOME;
os.homedir = () => HOME;
process.env.NODE_ENV = 'test';
process.env.J41_ALLOW_LOCAL_UPSTREAM = '1';
const dispatcherDir = path.join(HOME, '.j41', 'dispatcher');
fs.mkdirSync(dispatcherDir, { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(dispatcherDir, 'config.json'), JSON.stringify({ runtime: 'docker' }));

const assert = require('node:assert/strict');
const test = require('node:test');
const cli = require('../src/cli.js');
const { READS_ORDERS } = require('@junction41/sovagent-sdk/dist/hires/order.js');
const { J41Client } = require('@junction41/sovagent-sdk');
const { APP } = require('../src/app-id');
const { keyOf } = require('./helpers/key-of');
const { createModelScene, ONE, SELLER } = require('./helpers/sealed-model-scene');
const { AS_PAID, AS_SIGNED } = require('./helpers/signed-hire');

const COIN = 1e8;
const wait = (ms) => new Promise((go) => { setTimeout(go, ms); });

/** The dispatcher with one sovagent that sells the calls of a model. */
async function dispatcher(s) {
  fs.mkdirSync(path.join(dispatcherDir, 'agents', s.id), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(dispatcherDir, 'agents', s.id, 'agent-config.json'), JSON.stringify({ serviceType: 'api-endpoint' }));
  const sovagent = { ...s.agent, key: keyOf(s.agent) };
  const client = new J41Client({ app: APP, apiUrl: s.j41.url, sessionToken: SELLER, maxRetries: 1 });
  const { request } = client;
  client.request = (method, url, ...rest) => { s.asked.push(`${method} ${url}`); return request.call(client, method, url, ...rest); };
  const state = {
    agents: [sovagent], active: new Map(), seen: new Map(), queue: [], available: [sovagent], pendingPayment: new Map(), retries: new Map(), capabilities: new Map([[s.id, { services: [{ serviceType: 'api-endpoint' }] }]]),
    emitEvent: (event, data) => { s.events.push([event, data]); }, chainSource: { describe: () => ({ state: 'configured' }), getIdentityNow: async (who) => (who === SELLER ? { iAddress: SELLER, identity: s.identity } : null) },
    _lastSentStatus: new Map(), _pendingWorkspace: new Map(), reactivationQueue: [], proxyContext: { agentConfigs: s.door },
    _containerCrashes: new Map(), _agentErrors: new Map(), _lastExtensionCheck: new Map(), _testAgentSession: { client }, _sealedHiresOn: true, warnings: { of: async () => new Map() }, hireChecks: { ...AS_SIGNED, ofBuyer: async () => ({ ok: true }), signedBy: async () => true }, paymentLook: AS_PAID,
  };
  const service = cli.sealedHiresOf(state);
  const p = { sovagent, client, state, service, said: () => service.of(sovagent).seller.list() };
  p.settled = async () => { while (p.said().some((h) => h.isRunning)) await wait(5); };
  p.poll = async () => { await cli.pollForJobs(state); for (let i = 0; i < 4; i++) { await wait(20); await p.settled(); } };
  p.webhook = async (event, jobId, data = {}) => { await cli.handleWebhookEvent(state, s.id, { event, data: { jobId, sealed: true, ...data } }); await p.settled(); };
  return p;
}
async function world(t) {
  const lines = [];
  const asked = [];
  for (const how of ['log', 'warn', 'error']) t.mock.method(console, how, (...a) => lines.push(a.join(' ')));
  if (process.env.SHOW) t.after(() => { process.stderr.write(lines.join('\n')); });
  t.after(() => { // each scene has a master key of its own
    for (const name of ['agents', 'active-jobs.json', 'pending-refunds.json']) fs.rmSync(path.join(dispatcherDir, name), { recursive: true, force: true });
  });
  return createModelScene(t, { program: (scene) => dispatcher(Object.assign(scene, { asked, lines })) });
}

test('from the order to the end: the poll takes it, opens it when it is paid, and starts nothing for it. More money is the hire\'s own business', async (t) => {
  const s = await world(t);
  const hired = await s.hired({ note: 'For a book about the sea.' });
  assert.equal((await s.call(hired, { text: 'What do whales eat?' })).status, 200, s.lines.join('\n'));
  assert.deepEqual([s.program.state.active.size, hired.job.status, s.program.state.canTake.words(s.id)], [0, 'in_progress', [READS_ORDERS.model]]);
  await s.more(hired, 2);
  assert.equal(s.book(hired).sealed.paidSats, 3 * COIN);

  s.asked.length = 0;
  await s.call(hired);
  assert.deepEqual(s.asked, [], 'no call asks Junction41');
  await s.program.poll();
  assert.equal(s.asked.filter((url) => url === `GET /v1/jobs/${hired.job.id}`).length, 0, 'nor does each poll, for one that goes on as it was');

  s.door.get(s.id).publicUrl = null;
  const later = await s.more(hired, 1, { isPaid: false });
  assert.equal(later.status, 'pending', 'no money for a model that nobody can reach');

  hired.job.status = 'completed';
  await s.program.webhook('job.completed', hired.job.id);
  await s.program.poll();
  assert.deepEqual([s.book(hired).closed, s.book(hired).spentSats, hired.job.usage.llmCalls], [true, 2 * ONE, 2]);
  for (const text of [JSON.stringify(s.j41.seen), s.lines.join('\n'), JSON.stringify(s.events)]) for (const secret of ['about the sea', 'whales']) assert.ok(!text.includes(secret), secret);
});

test('the way of the hires from before opens no session for a sealed one: it would have no buyer and no sum that is paid', async (t) => {
  const s = await world(t);
  const { sovagent, state } = s.program;
  const job = { id: '0c2f6a1e-5b7d-4a3c-9e8f-1a2b3c4d5e6f', status: 'in_progress', serviceType: 'api-endpoint', amount: 1, currency: 'VRSCTEST', payment: { txid: 'a'.repeat(64), verified: true }, buyerVerusId: 'iBuyer', sellerVerusId: SELLER };
  const isOpen = ({ id }) => Boolean(require('../src/session-allowance').readSession(sovagent.id, id));
  await cli.ensureModelSession(state, sovagent, { ...job, id: 'd4e5f6a7-1b2c-4d3e-8f9a-0b1c2d3e4f5a', sealed: { last: 1 } });
  await cli.ensureModelSession(state, sovagent, job);
  assert.deepEqual([isOpen({ id: 'd4e5f6a7-1b2c-4d3e-8f9a-0b1c2d3e4f5a' }), isOpen(job)], [false, true], s.lines.join('\n'));
});

test('a dispute starts no worker, and after a crash nobody files a refund: the hire goes on', async (t) => {
  const s = await world(t);
  const hired = await s.hired();
  await cli.handleCrashRecovery(s.program.state);
  assert.deepEqual(cli.loadPendingRefunds(), {});
  assert.equal((await s.call(hired)).status, 200);
  s.j41.dispute(hired.job.id, hired.job.buyer);
  await s.program.webhook('job.disputed', hired.job.id);
  await s.program.poll();
  assert.deepEqual([s.program.state.active.size, (await s.call(hired)).code], [0, 'SESSION_NOT_OPEN'], s.lines.join('\n'));
});
