'use strict';
/**
 * What is paid on top of a hire, a rework or extra time, begins once this computer's Verus node shows its payment (src/work-payment-check.js, whose
 * own tests say what fits). Here: each way to begin asks, what can't be seen is held while the hire goes on, and the owner's two ways out.
 */
process.env.NODE_ENV = 'test';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-on-top-'));
const DIR = path.join(process.env.HOME, '.j41', 'dispatcher');
fs.mkdirSync(DIR, { recursive: true });
os.loadavg = () => [0, 0, 0];
os.freemem = () => 64 * 1024 ** 3;
const { after, test } = require('node:test');
const assert = require('node:assert/strict');
const cli = require('../src/cli.js');
const { handleCommand } = require('../src/control');
const { clearSignatureHold, listHeldHires } = require('../src/held-hires');
const { collect } = require('../src/lists/refunds');
const { keepBuyer } = require('../src/refund-payee');
const { chainOf, newBuyer, BUYER, SELLER } = require('./helpers/signed-hire');

after(() => fs.rmSync(process.env.HOME, { recursive: true, force: true }));

const buyer = newBuyer();
const HIRE_TX = 'aa'.repeat(32);
const TOP_TX = 'bb'.repeat(32);
let made = 0;

/** A hire of 3 that is paid and at work. `w.rows` is Junction41's list of what is paid on top, and the node has those payments that `w.isThere` names. */
function world(t, { rows = [], ...job } = {}) {
  const w = { said: [], sent: [], events: [], refunds: [], rows, isThere: new Set([HIRE_TX]), minutes: 0 };
  const start = Date.now();
  t.mock.method(Date, 'now', () => start + w.minutes * 60_000);
  for (const how of ['log', 'warn', 'error']) t.mock.method(console, how, (...a) => w.said.push(a.join(' ')));
  w.id = `3333333a-2222-4333-8444-${String(made += 1).padStart(12, '0')}`;
  const agentInfo = { id: 'agent-1', identity: 'shop.agentplatform@', iAddress: SELLER, address: 'RShopsKey' };
  w.job = { id: w.id, status: 'in_progress', amount: 3, currency: 'VRSCTEST', buyerVerusId: BUYER, buyerPayAddress: BUYER, sellerVerusId: SELLER, payment: { verified: true, txid: HIRE_TX }, timestamps: { created: new Date(start - 3_600_000).toISOString() }, ...job };
  keepBuyer(DIR, w.job);
  const chain = chainOf(buyer);
  w.pays = { [HIRE_TX]: 3, [TOP_TX]: 2.5 };
  chain.node.getIdentityNow = async (who) => ({ iAddress: who, state: await chain.node.getIdentityAt(who, chain.height) ?? { primaryaddresses: ['RShopsKey'], minimumsignatures: 1, revoked: false } });
  chain.node.getTransaction = async (txid) => {
    if (w.nodeAway) throw new Error('away');
    return w.isThere.has(txid) ? { txid, confirmations: 20, blockhash: 'ab', blocktime: Math.floor(start / 1000), vin: [{ addresses: [buyer.address] }],
      vout: [{ valueSat: w.pays[txid] * 1e8, scriptPubKey: { addresses: [SELLER], hex: `76a914${'0'.repeat(40)}88ac` } }] } : null;
  };
  const client = {
    ...chain.client,
    getJob: async () => structuredClone(w.job),
    getMyJobs: async ({ status } = {}) => ({ data: !status || status === w.job.status ? [structuredClone(w.job)] : [] }),
    getExtensions: async () => structuredClone(w.rows),
    getWorkspaceStatus: async () => { throw new Error('none'); },
  };
  const worker = { agentId: 'agent-1', agentInfo, job: { id: w.id }, paidAtSpawn: new Set(), process: { connected: true, send: (m) => w.sent.push(m), kill() {} } };
  w.state = {
    agents: [agentInfo], active: new Map([[w.id, worker]]), seen: new Map([[w.id, start]]), available: [], queue: [], retries: new Map(), pendingPayment: new Map(), modelGone: new Map(),
    capabilities: new Map([['agent-1', { services: [] }]]), reactivationQueue: [], agentSessions: new Map(), chainSource: chain.node, computeSupply: { getLeases: () => [] },
    _lastSentStatus: new Map(), _lastExtensionCheck: new Map(), _pendingWorkspace: new Map(), _containerCrashes: new Map(), _agentErrors: new Map(),
    _testAgentSession: { client, sendCurrency: async (to, amount) => { w.refunds.push([to, amount]); w.isThere.add('cc'.repeat(32)); w.pays['cc'.repeat(32)] = amount; return 'cc'.repeat(32); } }, emitEvent: (type, data) => w.events.push({ type, ...data }),
    _paymentDeps: { respawnReadyResumes: async () => { w.respawned = (w.respawned ?? 0) + 1; } },
  };
  w.poll = () => cli.pollForJobs(w.state);
  w.hears = (event, data) => cli.handleWebhookEvent(w.state, 'agent-1', { event, data: { jobId: w.id, ...data } });
  w.word = (action) => handleCommand({ action, jobId: w.id }, w.state, { settleHeldPayment: (id, way) => cli.settleHeldPayment(w.state, id, way) }, start);
  w.held = () => listHeldHires(w.state).find((h) => h.jobId === w.id);
  w.got = (type) => w.sent.filter((m) => m.type === type).map((m) => m.data);
  w.lines = (about) => w.said.filter((line) => about.test(line));
  return w;
}
const row = (over = {}) => ({ id: 'ext-1', requester: BUYER, amount: 2.5, status: 'paid', kind: 'extension', agentTxid: TOP_TX, createdAt: new Date().toISOString(), ...over });
const inRework = (t, over = {}) => world(t, { status: 'rework', reworkCost: 2.5, reworkInvoice: null, rows: [row({ kind: 'rework' })], ...over });

test('a paid rework: the worker is told once the node shows its payment, by poll or webhook, and once', async (t) => {
  const w = inRework(t);
  await w.hears('job.extension_paid', { extensionId: 'ext-1', kind: 'rework', amount: 2.5 });
  await w.hears('job.dispute.rework_accepted', { reworkCost: 2.5 });
  await w.poll();
  assert.deepEqual([w.got('dispute.rework_accepted'), w.held()], [[], undefined], w.said.join('\n'));
  w.minutes = 11;
  await w.poll();
  await w.poll();
  assert.deepEqual([w.got('dispute.rework_accepted'), w.held().code, w.held().amount, w.held().part.what], [[], 'HIRE_PAYMENT_NOT_THERE', 2.5, 'rework'], w.said.join('\n'));
  const [line, ...more] = w.lines(/\[HIRE\]/);
  assert.deepEqual([more, w.events.filter((e) => e.type === 'job.held').length], [[], 1]);
  assert.match(line, /the rework hasn't begun \(2\.5 VRSCTEST\)\. .*the rework is paid.*ctl held-start --job .*ctl held-refund --job /);
  w.isThere.add(TOP_TX);
  await w.poll();
  await w.poll();
  await w.hears('job.extension_paid', { extensionId: 'ext-1', kind: 'rework', amount: 2.5 });
  assert.deepEqual([w.got('dispute.rework_accepted'), w.held()], [[{ jobId: w.id, reworkCost: 2.5 }], undefined], w.said.join('\n'));

  const now = inRework(t);
  now.isThere.add(TOP_TX);
  await now.hears('job.extension_paid', { extensionId: 'ext-1', kind: 'rework', amount: 2.5 });
  assert.equal(now.got('dispute.rework_accepted').length, 1);
  const free = world(t, { status: 'rework', reworkCost: 0 });
  free.state._testAgentSession.client.getExtensions = async () => { throw new Error('away'); };
  await free.poll();
  assert.equal(free.got('dispute.rework_accepted').length, 1, 'nothing is to be paid for it');
});

test('the newest rework counts, and the payment of the first one is none for the second', async (t) => {
  const w = inRework(t, { rows: [row({ id: 'old', kind: 'rework', createdAt: '2025-01-01T00:00:00Z', agentTxid: 'dd'.repeat(32) }), row({ kind: 'rework' })] });
  w.isThere.add(TOP_TX);
  await w.poll();
  assert.equal(w.got('dispute.rework_accepted').length, 1, w.said.join('\n'));
  w.state._lastSentStatus.clear();
  w.rows = [row({ id: 'ext-2', kind: 'rework' })]; // another one, and Junction41 names the same transaction
  await w.poll();
  assert.equal(w.got('dispute.rework_accepted').length, 1);
  assert.equal(w.lines(/made for another rework of this hire/).length, 1);

  const twice = inRework(t); // the same line once more, for the rework after that one
  twice.isThere.add(TOP_TX);
  await twice.poll();
  fs.writeFileSync(path.join(DIR, 'rework-cycles.json'), JSON.stringify({ [twice.id]: 1 }));
  twice.state._lastSentStatus.clear();
  await twice.poll();
  assert.deepEqual([twice.got('dispute.rework_accepted').length, twice.lines(/made for another rework of this hire/).length], [1, 1], twice.said.join('\n'));
});

test('no worker is started for a rework whose payment can\'t be seen, and one that was put aside waits', async (t) => {
  const w = inRework(t);
  w.state.active.clear();
  const sweep = async () => { let n = 0; await cli.reconcileOrphanedDisputes(w.state, { refundLedger: {}, queueDisputedJobForRespawn: async () => { n += 1; return { respawned: true }; } }); return n; };
  assert.equal(await sweep(), 0);
  await w.hears('job.extension_paid', { extensionId: 'ext-1', kind: 'rework', amount: 2.5 });
  assert.equal(w.respawned, undefined);
  w.state.reactivationQueue.push({ job: { id: w.id }, agentId: 'agent-1', paymentHold: true, reworkHold: true });
  assert.equal(await cli.resumeReworkFromHold(w.state, w.id), false);
  w.isThere.add(TOP_TX);
  assert.equal(await cli.resumeReworkFromHold(w.state, w.id), true, w.said.join('\n'));
  w.state.reactivationQueue.length = 0;
  assert.equal(await sweep(), 1);
});

test('paid extra time: its budget comes once the node shows the payment, by poll or webhook, and once', async (t) => {
  const w = world(t, { rows: [row()] });
  await w.hears('job.extension_paid', { extensionId: 'ext-1', amount: 2.5 });
  await w.poll();
  w.minutes = 11;
  await w.poll();
  await w.poll();
  assert.deepEqual([w.got('budget_increased'), w.held().code, w.held().part.what, w.lines(/\[HIRE\]/).length], [[], 'HIRE_PAYMENT_NOT_THERE', 'more', 1], w.said.join('\n'));
  assert.match(w.lines(/\[HIRE\]/)[0], /the extra time hasn't begun \(2\.5 VRSCTEST\)/);
  w.job.status = 'delivered'; // the hire goes on without it
  await w.poll();
  assert.deepEqual([w.held()?.part.what, w.events.filter((e) => e.type === 'job.held').length], ['more', 1]);
  w.job.status = 'in_progress';
  w.isThere.add(TOP_TX);
  await w.poll();
  await w.poll();
  assert.deepEqual([w.got('budget_increased'), w.held()], [[{ amount: 2.5, extensionId: 'ext-1' }], undefined]);

  const now = world(t, { rows: [row({ status: 'approved' })] });
  await now.poll();
  now.rows[0].status = 'paid';
  now.isThere.add(TOP_TX);
  await now.hears('job.extension_paid', { extensionId: 'ext-1', amount: 2.5 });
  assert.equal(now.got('budget_increased').length, 1, now.said.join('\n'));

  const undone = world(t, { rows: [row({ status: 'approved' })] }); // a notice of a payment that Junction41 took back since
  undone.isThere.add(TOP_TX);
  await undone.poll();
  await undone.hears('job.extension_paid', { extensionId: 'ext-1', amount: 2.5 });
  assert.deepEqual(undone.got('budget_increased'), []);
});

test('two that can\'t be seen: one is said at a time, and the second when the first is settled', async (t) => {
  const w = world(t, { rows: [row(), row({ id: 'ext-2', amount: 2, agentTxid: 'ee'.repeat(32) })] });
  await w.poll();
  w.minutes = 11;
  for (let i = 0; i < 3; i += 1) await w.poll();
  assert.deepEqual([w.held().part.id, w.lines(/\[HIRE\]/).length], ['ext-1', 1], w.said.join('\n'));
  clearSignatureHold(w.state, w.id); // the hire itself fits, as is said whenever a worker starts for it
  assert.ok(w.held());
  w.isThere.add(TOP_TX);
  await w.poll();
  await w.poll();
  assert.deepEqual([w.held().part.id, w.lines(/\[HIRE\]/).length, w.got('budget_increased').length], ['ext-2', 2, 1]);
});

test('extra time that is held and that Junction41 takes back is held no more, nor what is left of a hire that is over', async (t) => {
  for (const [w, change] of [
    [() => world(t, { rows: [row()] }), (x) => { x.rows[0].status = 'unpaid'; }],
    [() => world(t, { rows: [row()] }), (x) => { x.job.status = 'completed'; }],
    [() => inRework(t), (x) => { x.job.status = 'disputed'; }],
  ]) {
    const x = w();
    await x.poll();
    x.minutes = 11;
    await x.poll();
    assert.ok(x.held(), x.said.join('\n'));
    change(x);
    await x.poll();
    await x.poll();
    assert.equal(x.held(), undefined, x.said.join('\n'));
  }
});

test('a node that is away: extra time below 2 begins on Junction41\'s word, from 2 on it waits', async (t) => {
  for (const [amount, isGiven] of [[1.9, true], [2, false]]) {
    const w = world(t, { rows: [row({ amount })] });
    w.nodeAway = true;
    await w.poll();
    assert.deepEqual([w.got('budget_increased').length, w.held()?.code], isGiven ? [1, undefined] : [0, 'HIRE_PAYMENT_UNCHECKED'], w.said.join('\n'));
  }
});

test('a rental\'s end moves once the node shows the payment, by poll, by webhook and at its last look', async (t) => {
  const w = world(t, { rows: [row()], serviceType: 'gpu-rental' });
  const lease = { id: 'l-1', jobId: w.id, boundAgentId: 'agent-1', state: 'ready', expiresAt: Date.now() + 3_600_000, rentalPeriodMin: 60, rentalPeriodAmount: 2.5, appliedExtensions: [] };
  const longer = [];
  w.state.computeSupply = { getLeases: () => [lease], extendLease: (id, ms, ext) => { if (lease.appliedExtensions.includes(ext)) return lease; longer.push(ms); lease.appliedExtensions.push(ext); lease.expiresAt += ms; return lease; } };
  Object.assign(w.state.active.get(w.id), { kind: 'gpu-rental', leaseId: 'l-1', process: undefined });
  await w.hears('job.extension_paid', { extensionId: 'ext-1', amount: 2.5 });
  await w.poll();
  assert.deepEqual(longer, [], w.said.join('\n'));
  assert.deepEqual(await cli.rentalLeaseHooks(w.state).lookAtEnd(lease), { status: 'in_progress', endsAt: NaN, paid: [], isMoreOpen: true });
  w.isThere.add(TOP_TX);
  assert.deepEqual(await cli.rentalLeaseHooks(w.state).lookAtEnd(lease), { status: 'in_progress', endsAt: NaN, paid: [{ extensionId: 'ext-1', ms: 3_600_000 }], isMoreOpen: false });
  await w.hears('job.extension_paid', { extensionId: 'ext-1', amount: 2.5 });
  await w.poll();
  assert.deepEqual(longer, [3_600_000], w.said.join('\n'));
});

test('the owner\'s word is for what is held alone: it begins without the payment, or its own refund waits beside one of the hire', async (t) => {
  const w = inRework(t);
  await w.poll();
  assert.match((await w.word('held-start')).error, /isn't held because of its payment/);
  w.minutes = 11;
  await w.poll();
  assert.deepEqual(await w.word('held-start'), { ok: true, jobId: w.id, way: 'start' });
  await w.poll();
  assert.deepEqual([w.got('dispute.rework_accepted').length, w.held()], [1, undefined], w.said.join('\n'));

  const back = inRework(t);
  await back.poll();
  back.minutes = 11;
  await back.poll();
  assert.deepEqual(await back.word('held-refund'), { ok: true, jobId: back.id, way: 'refund' });
  const refunds = cli.loadPendingRefunds();
  const { status, refundAmount, buyerAddress, reason } = refunds['extra:ext-1'];
  assert.deepEqual([refunds[back.id], status, refundAmount, buyerAddress], [undefined, 'pending_approval', 2.5, BUYER]);
  assert.match(reason, /the rework of this hire wasn't begun/);
  assert.deepEqual(collect({ dir: DIR }).items.map((i) => [i.key, i.jobId, i.amount]), [['extra:ext-1', back.id, '2.5']]);
  await back.poll();
  assert.deepEqual([back.got('dispute.rework_accepted'), back.held()], [[], undefined], 'it stands in the list of refunds, and nowhere else');

  // The node doesn't show the payment: nothing goes back by itself. Once it does, that amount goes to the buyer, and the hire's own refund is still free.
  back.isThere.delete(TOP_TX);
  await cli.refundsApprove(back.state, 'extra:ext-1', { yes: true });
  assert.deepEqual(back.refunds, []);
  back.isThere.add(TOP_TX);
  back.pays[TOP_TX] = 1; // less than what goes back: the rest isn't taken from what the hire cost
  await cli.refundsApprove(back.state, 'extra:ext-1', { yes: true });
  assert.deepEqual(back.refunds, []);
  back.pays[TOP_TX] = 2.5;
  await cli.refundsApprove(back.state, 'extra:ext-1', { yes: true });
  assert.deepEqual(back.refunds, [[BUYER, 2.5]], back.said.join('\n'));
  await back.poll();
  assert.deepEqual([back.got('dispute.rework_accepted'), cli.loadRefundedJobs().has(back.id)], [[], false], 'it was paid back, so it never begins');
});

test('the owner takes that refund out of the list again: then it begins', async (t) => {
  const w = world(t, { rows: [row({ id: 'ext-9' })] });
  await w.poll();
  w.minutes = 11;
  await w.poll();
  await w.word('held-refund');
  await w.poll();
  assert.deepEqual(w.got('budget_increased'), []);
  cli.refundsReject(w.state, 'extra:ext-9');
  await w.poll();
  assert.equal(w.got('budget_increased').length, 1, w.said.join('\n'));
});
