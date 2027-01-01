'use strict';
// A listing by invitation: a stranger's order waits for its owner's yes, and after a day without an answer it is declined, whether it is work or data, whether the
// poll or a webhook brings it, paid or not: then what was paid is owed back. A winner of a bounty is picked already. The real handlers of cli.js, with a Junction41
// that notes each call.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
require('./lib/preload.js'); // loopback only, and no Docker
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-not-invited-'));
process.env.HOME = HOME;
os.homedir = () => HOME;
process.env.NODE_ENV = 'test';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { test, after, beforeEach } = require('node:test');
const { makeSubDD, VDXF_KEYS } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const { addBuyerAllowlistEntry } = require('../../src/buyer-allowlist');
const { handleWebhookEvent, pollForJobs } = require('../../src/cli.js');
const { listHeldHires } = require('../../src/held-hires');
const { createRunning } = require('../../src/lists/running');
const { collect } = require('../../src/lists/attention');
const { keyOf } = require('../helpers/key-of');
const { testKey } = require('../helpers/real-identity');
const { AS_PAID, AS_SIGNED, NO_NODE } = require('../helpers/signed-hire');

const DISPATCHER = path.join(HOME, '.j41', 'dispatcher');
const SELLER = 'iPiVpd42L8USkzhvXNttuQCgioesR3Xf9x';
const BUYER = 'iG711VyeYrRLBWoH88yMQuB6XFrB6TY2Km';
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const said = [];
beforeEach(() => { said.length = 0; });
for (const how of ['log', 'warn', 'error']) {
  const print = console[how];
  console[how] = (...args) => { said.push(args.join(' ')); if (process.env.SAY) print(...args); };
}

const chainSays = (status) => ({ data: { identity: { contentmultimap: { [VDXF_KEYS.agent.status]: [makeSubDD(VDXF_KEYS.agent.status, status)] } } } });

function setUp(job, { status = 'invite', list = ['iK7a5JNJnbeuYWVHCDRpJosj3irGJ5Qa8c'], says = async () => ({}) } = {}) {
  const keys = testKey();
  const isData = Boolean(job.sale);
  const agent = { id: `agent-${crypto.randomInt(1e9)}`, iAddress: SELLER, identity: 'fruit.agentplatform@', kind: isData ? 'data' : 'agent', ...keys, key: keyOf(keys) };
  const agentDir = path.join(DISPATCHER, 'agents', agent.id);
  fs.mkdirSync(agentDir, { recursive: true });
  const w = { agent, job, said: [], offered: [], invite: (who) => fs.writeFileSync(path.join(agentDir, 'agent-config.json'), JSON.stringify([...list, ...(who ? [who] : [])].reduce(addBuyerAllowlistEntry, { executor: 'webhook' }))) };
  w.invite();
  const answers = {
    getMyJobs: async (q = {}) => ({ data: [job].filter((j) => (q.status ? j.status === q.status : j.status !== 'in_progress')) }),
    getJob: async () => job,
    getIdentityRaw: async () => chainSays(status),
    getIdentityKeys: async (iaddress) => ({ iaddress }),
    getService: async () => null,
    acceptJob: async () => { w.accepted = true; return {}; },
  };
  for (const name of ['declineJob', 'declineSale']) answers[name] = async (id, body) => { w.said.push([name, id, body]); const is = await says(); job.status = 'cancelled'; return is; };
  const client = new Proxy({}, { get: (_, name) => (name === 'then' ? undefined : answers[name] ?? (async () => ({}))) });
  w.state = {
    agents: [agent], available: [], active: new Map(), queue: [], seen: new Map(), retries: new Map(), pendingPayment: new Map(), reactivationQueue: [],
    _lastSentStatus: new Map(), _pendingWorkspace: new Map(), agentSessions: new Map(), webhookMode: true, hireChecks: AS_SIGNED, chainSource: NO_NODE, paymentLook: AS_PAID, emitEvent: () => {},
    capabilities: new Map([[agent.id, { services: [{ id: 'svc-1', serviceType: isData ? 'dataset' : 'agent', price: 1 }] }]]), _testAgentSession: { client, authenticate: async () => {} },
    datasetSales: { offer: (a, j) => w.offered.push(j.id), isOpen: () => false, tend() {}, tidy() {}, waiting: () => [], notNow() {}, lookAgain() {} },
  };
  w.webhook = (event, data = {}) => handleWebhookEvent(w.state, agent.id, { event, data: { jobId: job.id, ...data }, jobId: job.id });
  w.isTaken = () => w.accepted === true || w.offered.length > 0;
  w.held = () => listHeldHires(w.state);
  return w;
}

const order = (age, over = {}) => ({
  id: crypto.randomUUID(), jobHash: 'ab'.repeat(16), buyerVerusId: BUYER, sellerVerusId: SELLER, serviceId: 'svc-1', serviceType: 'agent', status: 'requested', amount: 1, currency: 'VRSCTEST',
  description: 'x', payment: { verified: false }, delivery: null, timestamps: { created: new Date(Date.now() - age).toISOString() }, ...over,
});
const SALE = { serviceType: 'dataset', datasetTerms: { v: 2, datasetId: 'apples', canonical: '{}', hash: 'cd'.repeat(32) }, sale: { stage: 'hired' } };
const KINDS = { work: { over: {}, call: 'declineJob', lasts: DAY }, data: { over: SALE, call: 'declineSale', lasts: DAY - 30 * MIN } };
const COMES = { 'by webhook': (w) => w.webhook('job.requested'), 'by poll': (w) => pollForJobs(w.state) };
const refused = (statusCode, code) => async () => { throw Object.assign(new Error('No.'), { statusCode, code }); };

async function each(doIt) {
  for (const [kind, k] of Object.entries(KINDS)) for (const [how, comes] of Object.entries(COMES)) await doIt({ ...k, comes, label: `${kind}, ${how}` });
}

test('a stranger\'s order is held with the commands for yes and for no, and is declined when it is a day old', async () => {
  await each(async ({ over, call, lasts, comes, label }) => {
    const young = setUp(order(lasts - 5 * MIN, over));
    await comes(young);
    assert.deepEqual([young.said, young.isTaken()], [[], false], label);
    const [held] = young.held();
    assert.deepEqual([held.code, held.jobId, held.paid, held.until], ['HIRE_NOT_INVITED', young.job.id, false, new Date(Date.parse(young.job.timestamps.created) + lasts).toISOString()], label);
    const { items } = await collect({ dir: DISPATCHER, running: createRunning({ state: young.state, sessionOf: async () => ({ client: {} }) }) });
    const row = items.find((i) => i.key.includes(young.job.id));
    assert.equal(row.do, `j41-dispatcher allowlist ${young.agent.id} add ${BUYER}`, label);
    assert.ok(row.text.includes(`j41-dispatcher decline ${young.agent.id} ${young.job.id} --reason invite_only`), row.text);
    assert.equal(row.until, held.until, label);

    const old = setUp(order(lasts + MIN, over));
    await comes(old);
    assert.deepEqual([old.said, old.isTaken(), old.held()], [[[call, old.job.id, { reason: 'invite_only' }]], false, []], label);
  });
});

test('the owner picks them: it is taken, and nothing of it is held any more', async () => {
  await each(async ({ over, comes, label }) => {
    const w = setUp(order(MIN, over));
    await comes(w);
    assert.equal(w.held().length, 1, label);
    w.invite(BUYER);
    await comes(w);
    assert.deepEqual([w.isTaken(), w.held(), w.said], [true, [], []], label);
  });
});

test('one that is paid is held like the others, says that a no means giving the money back, and is declined when it is a day old', async () => {
  // Only the fee: that is Junction41's to give back, and the seller owes nothing.
  for (const [payment, isOwed] of [[{ verified: false, txid: 'aa'.repeat(32) }, true], [{ verified: true, txid: 'aa'.repeat(32) }, true], [{ verified: false, platformFeeTxid: 'bb'.repeat(32) }, false]]) {
    await each(async ({ over, call, lasts, comes, label }) => {
      const young = setUp(order(lasts - 5 * MIN, { ...over, payment }));
      await comes(young);
      const [held] = young.held();
      assert.deepEqual([young.said, young.isTaken(), held.paid, held.until], [[], false, isOwed, new Date(Date.parse(young.job.timestamps.created) + lasts).toISOString()], `${label} ${JSON.stringify(payment)}`);
      const { items } = await collect({ dir: DISPATCHER, running: createRunning({ state: young.state, sessionOf: async () => ({ client: {} }) }) });
      const { text } = items.find((i) => i.key.includes(young.job.id));
      assert.ok(text.includes(`j41-dispatcher decline ${young.agent.id} ${young.job.id} --reason invite_only`), text);
      assert.deepEqual([/paid already/.test(text), text.includes('j41-dispatcher refunds list')], [isOwed, isOwed], text);

      said.length = 0;
      const old = setUp(order(lasts + MIN, { ...over, payment }));
      await comes(old);
      assert.deepEqual([old.said, old.isTaken(), old.held()], [[[call, old.job.id, { reason: 'invite_only' }]], false, []], `${label} ${JSON.stringify(payment)}`);
      assert.equal(said.some((l) => l.includes(old.job.id) && l.includes('j41-dispatcher refunds list')), isOwed, said.join('\n'));
    });
  }
});

test('a winner of a bounty is picked: the seller applied for it, so it is taken like any other, also with nobody on the list', async () => {
  for (const [how, comes] of Object.entries(COMES)) {
    for (const list of [undefined, []]) {
      const w = setUp(order(MIN, { bountyId: 'bounty-1' }), { list });
      await comes(w);
      assert.deepEqual([w.accepted, w.held(), w.said], [true, [], []], how);
    }
    const off = setUp(order(MIN, { bountyId: 'bounty-1' }), { status: 'inactive' });
    await comes(off);
    assert.equal(off.isTaken(), false, `${how}: a sovagent that is off takes none`);
    const other = setUp(order(MIN, { bountyId: null }));
    await comes(other);
    assert.deepEqual([other.isTaken(), other.held().length], [false, 1], how);
  }
});

test('Junction41 refuses the no, or can\'t take one yet: it stays held, and isn\'t asked again at once', async () => {
  for (const says of [refused(409, 'PAYMENT_UNDER_WAY'), refused(404, 'NOT_FOUND'), refused(400, 'VALIDATION_ERROR'), refused(undefined, 'ECONNRESET')]) {
    await each(async ({ over, comes, label }) => {
      const w = setUp(order(2 * DAY, over), { says });
      await comes(w);
      await comes(w);
      assert.deepEqual([w.said.length, w.isTaken(), w.held().length], [1, false, 1], label);
    });
  }
});

test('the buyer paid and took it back: it waits for the refund, and nothing says any more that it is declined', async () => {
  const w = setUp(order(MIN));
  await pollForJobs(w.state);
  assert.ok(w.held()[0].until);
  Object.assign(w.job, { status: 'cancelled', payment: { verified: false, txid: 'aa'.repeat(32), sellerRefund: { paymentConfirmed: false } } });
  await pollForJobs(w.state);
  const [held] = w.held();
  assert.deepEqual([held.code, held.until], ['CANCELLED_UNCONFIRMED', undefined]);
});

test('an order without a date isn\'t declined by itself', async () => {
  await each(async ({ over, comes, label }) => {
    const w = setUp(order(0, { ...over, timestamps: {} }));
    await comes(w);
    assert.deepEqual([w.said, w.held()[0].until], [[], undefined], label);
  });
});

test('a listing that is open or off declines nobody', async () => {
  for (const status of ['active', 'inactive']) {
    await each(async ({ over, comes, label }) => {
      const w = setUp(order(2 * DAY, over), { status });
      await comes(w);
      assert.deepEqual([w.said, w.isTaken(), w.held()], [[], status === 'active', []], `${label} ${status}`);
    });
  }
});

test('our own no comes back as news: nothing waits for its payment any more, and nothing is told as a fault', async () => {
  const w = setUp(order(MIN, { status: 'cancelled' }));
  w.state.pendingPayment.set(w.job.id, { agentInfo: w.agent });
  w.state.heldHires = new Map([[w.job.id, { jobId: w.job.id, agentId: w.agent.id, code: 'HIRE_NOT_INVITED' }]]);
  await w.webhook('job.cancelled', { cancelledBy: SELLER, reason: 'no_time' });
  assert.deepEqual([w.state.pendingPayment.size, w.state.heldHires.size], [0, 0]);
  assert.equal(said.some((l) => /refus|error|owed/i.test(l)), false, said.join('\n'));
});

test('a buyer\'s sovagent reads why the seller said no', async () => {
  const w = setUp(order(MIN, { status: 'cancelled', buyerVerusId: SELLER, sellerVerusId: BUYER, declined: { reason: 'no_time', message: 'The seller has no time for this now.', note: null } }));
  await w.webhook('job.cancelled', { cancelledBy: BUYER, reason: 'no_time' });
  assert.ok(said.some((l) => l.includes('The seller has no time for this now.')), said.join('\n'));
});
