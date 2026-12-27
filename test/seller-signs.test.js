'use strict';
/**
 * What a seller signs in a running dispatcher, all by the key handle: that it takes a hire, that data is there, that it stops.
 * Signing takes time. A hire is accepted once, whichever hears of it (the poll, `job.requested`, `bounty.awarded`), and one
 * whose signature failed is tried again. The real handlers of cli.js, with a fake Junction41 and a key that is slow.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'seller-signs-'));
process.env.HOME = HOME;
process.env.NODE_ENV = 'test';
const agentDir = path.join(HOME, '.j41', 'dispatcher', 'agents', 'agent-1');
fs.mkdirSync(agentDir, { recursive: true, mode: 0o700 });
fs.writeFileSync(path.join(agentDir, 'agent-config.json'), JSON.stringify({ executor: 'webhook' })); // no model is asked whether it is up
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const { verifyVerusMessage } = require('@junction41/sovagent-sdk/dist/identity/verus-message.js');
const { buildAcceptMessage, buildDeliverMessage } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { datasetSalesOf, handleWebhookEvent, pollForJobs, readoptLiveRentals, resumeJobFromPaymentHold, setInactiveAtStop } = require('../src/cli.js');
const { datasetDeliveryHash } = require('../src/dataset-terms');
const { BUYER } = require('./helpers/refund-fits');
const { AS_PAID, AS_SIGNED } = require('./helpers/signed-hire');
const { keyOf } = require('./helpers/key-of');
const g = require('./helpers/signing-goldens');

const JOB = 'job-once-1';
const wif = g.goldenWif();
const real = keyOf({ wif });
const later = (ms) => new Promise((r) => { setTimeout(r, ms); });
const isSigned = (text, { signature }) => assert.equal(verifyVerusMessage(text, g.GOLDEN_ADDRESS, signature), true, text);

/**
 * A dispatcher with one sovagent, and one hire that waits for it. `sign` is what its key does, `slow` signs after 50 ms.
 * `answersAfter(n)`: how long Junction41 takes to show the hire, for the n-th time.
 */
function world(t, { sign, acceptJob = async () => {}, answersAfter = () => 5, kind, ...more } = {}) {
  const signed = [];
  const [accepted, delivered] = [[], []];
  const said = [];
  let shown = 0;
  const slow = async (text) => { await later(50); return real.signMessage(text); };
  const key = keyOf({ wif, id: 'agent-1', iAddress: 'iSeller', identity: 'agent-1@' }, { signMessage: async (text) => { signed.push(text); return (sign || slow)(text); } });
  const agentInfo = { id: 'agent-1', identity: 'agent-1@', address: g.GOLDEN_ADDRESS, iAddress: 'iSeller', wif: 'nobody signs with this', key, kind };
  const job = { id: JOB, status: 'requested', jobHash: 'ab'.repeat(32), buyerVerusId: BUYER, serviceType: 'agent', serviceId: 'svc-1', amount: 2, currency: 'VRSCTEST', ...more };
  const events = [];
  const state = {
    hireChecks: AS_SIGNED, paymentLook: AS_PAID, agents: [agentInfo], active: new Map(), seen: new Map(), queue: [], available: [agentInfo], pendingPayment: new Map(), retries: new Map(),
    capabilities: new Map([['agent-1', { services: [{ id: 'svc-1', serviceType: 'agent', price: 2, verusId: 'iSeller' }] }]]),
    emitEvent: (type, data) => events.push({ type, data }),
    _lastSentStatus: new Map(), _pendingWorkspace: new Map(), reactivationQueue: [], computeSupply: { getLeases: () => [] },
    _testAgentSession: { client: {
      getJob: async () => { await later(answersAfter(shown += 1)); return { ...job }; }, // what is asked at once is answered at once: both see a hire that nobody took yet
      getMyJobs: async () => ({ data: [{ ...job }] }),
      acceptJob: async (id, signature, timestamp, address) => { accepted.push({ id, signature, timestamp, address }); await acceptJob(accepted.length); },
      deliverJob: async (id, hash, signature, timestamp) => { delivered.push({ id, hash, signature, timestamp }); },
      getIdentityRaw: async () => ({ identity: { contentmultimap: {} } }),
      getService: async () => null,
    } },
  };
  for (const how of ['log', 'warn', 'error']) t.mock.method(console, how, (...a) => said.push(a.join(' ')));
  return { state, job, signed, accepted, delivered, events, said };
}

const ways = {
  'a poll': ({ state }) => pollForJobs(state),
  'a webhook': ({ state }) => handleWebhookEvent(state, 'agent-1', { event: 'job.requested', data: { jobId: JOB } }),
  'an award': ({ state }) => handleWebhookEvent(state, 'agent-1', { event: 'bounty.awarded', data: { jobId: JOB } }),
};

for (const [one, other] of [['a webhook', 'a poll'], ['a poll', 'a webhook'], ['a webhook', 'a webhook'], ['an award', 'a poll']]) {
  test(`${one} and ${other} for the same job at once accept it once`, async (t) => {
    const w = world(t);
    await Promise.all([ways[one](w), ways[other](w)]);
    assert.equal(w.accepted.length, 1, w.said.join('\n'));
    assert.equal(w.signed.length, 1);
    isSigned(buildAcceptMessage({ ...w.job, timestamp: w.accepted[0].timestamp }), w.accepted[0]);
    assert.equal(w.accepted[0].address, g.GOLDEN_ADDRESS);
  });
}

for (const first of Object.keys(ways)) {
  test(`${first} takes a hire, and one that looked at it before comes too late`, async (t) => {
    const w = world(t, { answersAfter: (n) => (n === 1 ? 5 : 120) });
    const taking = ways[first](w);
    await later(1);
    await Promise.all([taking, ways['a webhook'](w)]);
    assert.equal(w.accepted.length, 1, w.said.join('\n'));
    // Where it is written down: an award starts at once, the others wait for the payment.
    assert.deepEqual([w.state.seen.has(JOB), w.state.pendingPayment.get(JOB)?.accepted], first === 'an award' ? [true, undefined] : [false, true]);
  });
}

for (const way of Object.keys(ways)) {
  test(`an accept by ${way} whose signing fails is tried again in the next round, and the job isn't marked as accepted`, async (t) => {
    let isLocked = true;
    const w = world(t, { sign: async (text) => { if (isLocked) throw new Error('the key is locked'); return real.signMessage(text); } });
    await ways[way](w);
    assert.deepEqual([w.accepted.length, w.state.pendingPayment.has(JOB), w.state.seen.has(JOB), w.events.some((e) => e.type === 'job.accepted')], [0, false, false, false]);
    assert.match(w.said.join('\n'), /ccept.*the key is locked/);
    isLocked = false;
    await ways['a poll'](w);
    assert.equal(w.accepted.length, 1, w.said.join('\n'));
    assert.equal(w.state.pendingPayment.get(JOB)?.accepted, true);
  });
}

test('a hire that Junction41 didn\'t take is free again: the next one that hears of it takes it', async (t) => {
  const w = world(t, { acceptJob: async (n) => { if (n === 1) throw new Error('502'); } });
  await ways['a webhook'](w);
  assert.equal(w.state.pendingPayment.has(JOB), false);
  await ways['a poll'](w);
  assert.equal(w.accepted.length, 2);
});

test('a poll whose accept Junction41 didn\'t answer: the webhook that comes after it still takes the hire', async (t) => {
  const w = world(t, { acceptJob: async (n) => { if (n === 1) throw new Error('502'); } });
  await ways['a poll'](w);
  await ways['a webhook'](w);
  assert.equal(w.accepted.length, 2, w.said.join('\n'));
  assert.equal(w.events.filter((e) => e.type === 'job.accepted').length, 1);
});

test('a notice that data is there is signed by the key, and one whose signing fails is in the log with the job\'s id and tried again', async (t) => {
  let isLocked = true;
  const w = world(t, {
    kind: 'data', status: 'accepted', serviceType: 'dataset', datasetTerms: { color: 'red' }, payment: { verified: true },
    sign: async (text) => { if (isLocked) throw new Error('the key is locked'); return real.signMessage(text); },
  });
  await ways['a poll'](w);
  assert.deepEqual([w.delivered.length, w.state.seen.has(JOB)], [0, false]);
  assert.match(w.said.filter((l) => l.includes('the key is locked')).join('\n'), new RegExp(JOB));
  isLocked = false;
  await ways['a poll'](w);
  assert.equal(w.delivered.length, 1, w.said.join('\n'));
  const [{ hash, timestamp }] = w.delivered;
  assert.equal(hash, datasetDeliveryHash(w.job));
  isSigned(buildDeliverMessage({ jobHash: w.job.jobHash, deliveryHash: hash, timestamp }), w.delivered[0]);
  assert.equal(w.state.seen.has(JOB), true);
});

test('the stop waits for the signature, and says that it isn\'t there when there is none', async (t) => {
  const posts = [];
  const getSession = async () => ({ client: { getAgent: async () => ({}), setAgentStatus: async (...a) => { posts.push(a); } } });
  const { state } = world(t);
  await setInactiveAtStop(state, state.agents[0], { getSession, releaseMarker: async () => {} });
  const [[who, status, signature, timestamp, nonce]] = posts;
  assert.deepEqual([who, status], ['iSeller', 'inactive']);
  isSigned(`J41-STATUS|Agent:iSeller|Status:inactive|Ts:${timestamp}|Nonce:${nonce}`, { signature });
  const broken = world(t, { sign: async () => { throw new Error('the key is locked'); } }).state;
  await assert.rejects(setInactiveAtStop(broken, broken.agents[0], { getSession, releaseMarker: async () => {} }), /the key is locked/);
  assert.equal(posts.length, 1);
});

test('a rental that is taken back after a restart, and one whose payment came, attach their machine by the key\'s signature', async (t) => {
  const w = world(t);
  const { state } = w;
  const sent = [];
  const at = 1765000000;
  Object.assign(state, { outboundSshV1: true, computeSupply: { getLeases: () => [{ id: 'home:1', jobId: 'job-rent', boundAgentId: 'agent-1', state: 'active', expiresAt: Date.now() + 3600e3, ssh: { host: '127.0.0.1', port: 2222 } }] } });
  Object.assign(state._testAgentSession.client, {
    getJob: async () => ({ id: 'job-rent', status: 'delivered', payment: { verified: true } }),
    request: async (how, where, body) => { if (how === 'GET') return { data: { timestamp: at } }; sent.push(body); throw new Error('the edge is away'); },
  });
  assert.equal(await readoptLiveRentals(state), 1);
  assert.equal(sent.length, 1, w.said.join('\n'));
  isSigned(`J41-COMPUTE-ATTACH|Job:job-rent|Ts:${at}`, sent[0]);
  let sign;
  await resumeJobFromPaymentHold(state, 'job-rent', { releaseRentalPaymentHold: async (_state, _id, o) => { sign = o.signMessage; return true; } });
  isSigned('J41-EDGE', { signature: await sign('J41-EDGE') });
});

test('what a sale of data tells the buyer is signed by the key', async (t) => {
  const { state } = world(t);
  let given = null;
  t.mock.method(require('../src/dataset-sales'), 'createSales', (o) => { given = o; return {}; });
  datasetSalesOf(state);
  isSigned('J41-SALE', { signature: await given.sign(state.agents[0], 'J41-SALE') });
});
