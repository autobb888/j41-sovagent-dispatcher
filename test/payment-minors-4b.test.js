'use strict';
// Task 4b (J41 WS4/WS5/minors plan): the deferred dispatcher minors of the payment-integrity
// work. Every job and webhook here comes from test/fixtures/backend-wire.js, which is ported
// from the backend code (formatJob, watch-view, extension-awaiting, payment-watch-sweep).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-4b-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
process.env.NODE_ENV = 'test';

const cli = require('../src/cli.js');
const { handleWebhookEvent, pollForJobs } = cli;
const paySig = require('../src/payment-signal.js');
const wire = require('./fixtures/backend-wire.js');
const { extensionGrantOnApproval, extensionGrantOnPaid } = require('../src/extension-grant.js');

let seq = 0;

// The dispatcher's client: every read is formatJob of the backend state AS IT IS NOW.
function client(h) {
  return new Proxy({
    async getJob() { if (h.fail) throw new Error('ECONNRESET'); return wire.formatJob(h.be); },
    async getExtensions() { if (h.fail) throw new Error('ECONNRESET'); return wire.extensionList(h.be); },
    async postRentalSecret(jobId, body) { h.posted.push({ jobId, body }); return { ok: true }; },
  }, {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (prop === 'then') return undefined;
      return async () => ({ data: [], jobs: [], pending: 0 });
    },
  });
}

function harness({ kind = 'labour', be, edge = null } = {}) {
  seq++;
  const h = {
    be: be || wire.backendState({ serviceType: kind === 'gpu-rental' ? 'gpu-rental' : 'agent' }),
    fail: false, posted: [], access: [], released: [], stopped: [], respawns: [], starts: [], attaches: [], sent: [],
    extensionRequests: [],
  };
  const jobId = h.be.db.id;
  const agentInfo = { id: `agent-4b-${seq}`, identity: `agent4b${seq}@`, iAddress: `iAgent4b${seq}`, address: 'Ragent' };
  h.be.db.seller_verus_id = agentInfo.iAddress;
  const lease = { id: `lease-4b-${seq}`, jobId, boundAgentId: agentInfo.id, state: 'ready', expiresAt: Date.now() + 3_600_000, appliedExtensions: [] };
  const leases = new Map([[lease.id, lease]]);
  const proc = { connected: true, send: (m) => h.sent.push(m), kill() {} };
  const active = kind === 'gpu-rental'
    ? { kind: 'gpu-rental', leaseId: lease.id, agentId: agentInfo.id, agentInfo, edge }
    : { agentId: agentInfo.id, agentInfo, job: { id: jobId }, process: proc, container: { stop: async () => { h.stopped.push('stop'); }, remove: async () => {} } };
  const state = {
    agents: [agentInfo],
    active: new Map([[jobId, active]]),
    reactivationQueue: [],
    available: [],
    queue: [],
    seen: new Map([[jobId, Date.now()]]),
    retries: new Map(),
    pendingPayment: new Map(),
    agentSessions: new Map(),
    _lastSentStatus: new Map(),
    _lastExtensionCheck: new Map(),
    _pendingWorkspace: new Map(),
    emitEvent() {},
    _paymentDeps: {
      respawnReadyResumes: async () => { h.respawns.push(jobId); return 0; },
      startJob: async (st, j) => { h.starts.push(j.id); st.active.set(j.id, { agentId: agentInfo.id, agentInfo }); },
      attachEdge: async (opts) => { h.attaches.push(opts.jobId); return { host: 'edge.example', port: 4022 }; },
      signMessage: () => 'sig',
      services: [],
    },
    computeSupply: {
      getLeases() { return [...leases.values()]; },
      setLeasePaymentHold(id, at, flags = {}) {
        const cur = leases.get(id);
        // Mirrors compute-supply.js setLeasePaymentHold (fix round 1, I1: accessRestorePending is
        // kept by a clear that asks for it, and reset by a new hold).
        const next = at == null
          ? { ...cur, paymentHoldAt: null, paymentHoldEdge: false, paymentHoldAccessRevoked: false, paymentHoldKind: null, paymentHoldExt: null, accessRestorePending: !!flags.accessRestorePending }
          : { ...cur, paymentHoldAt: at, paymentHoldEdge: !!flags.paymentHoldEdge, paymentHoldAccessRevoked: !!flags.paymentHoldAccessRevoked, paymentHoldKind: flags.paymentHoldKind || null, paymentHoldExt: flags.paymentHoldExt || null, accessRestorePending: !!cur.accessRestorePending };
        leases.set(id, next);
        h.persists = (h.persists || []).concat([{ at, ...flags }]);
        return next;
      },
      async suspendLeaseAccess(l) { h.access.push(['suspend', l.id]); return { ok: true }; },
      async restoreLeaseAccess(l) { h.access.push(['restore', l.id]); return { ok: true }; },
      async releaseLease(l) { h.released.push(l.id); leases.set(l.id, { ...leases.get(l.id), state: 'released' }); },
      extendLease(id, ms, extId) {
        const cur = leases.get(id);
        const applied = cur.appliedExtensions || [];
        if (extId && applied.includes(extId)) return cur;
        const next = { ...cur, expiresAt: cur.expiresAt + ms, appliedExtensions: [...applied, extId], extensionMs: { ...(cur.extensionMs || {}), [extId]: ms } };
        leases.set(id, next);
        return next;
      },
      revertLeaseExtension(id, extId) {
        const cur = leases.get(id);
        if (!(cur.appliedExtensions || []).includes(extId)) return null;
        const next = { ...cur, expiresAt: cur.expiresAt - cur.extensionMs[extId], appliedExtensions: cur.appliedExtensions.filter((x) => x !== extId) };
        leases.set(id, next);
        return next;
      },
    },
  };
  state.paymentLook = require('./helpers/signed-hire').AS_PAID;
  state._testAgentSession = { client: client(h), async requestMore(...a) { h.extensionRequests.push(a); return { id: null, status: 'paid' }; } };
  Object.assign(h, { state, jobId, agentInfo, lease, leases, proc });
  return h;
}

// Deliver a webhook body exactly as the backend posts it.
async function deliver(h, body) {
  await handleWebhookEvent(h.state, h.agentInfo.id, body);
}
async function deliverAll(h, bodies) {
  for (const b of bodies) await deliver(h, b);
}

function captureLogs(fn) {
  const lines = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  console.log = (...a) => lines.push(a.join(' '));
  console.warn = (...a) => lines.push(a.join(' '));
  console.error = (...a) => lines.push(a.join(' '));
  return Promise.resolve().then(fn).finally(() => Object.assign(console, orig)).then(() => lines);
}

const holdOf = (h) => { const a = h.state.active.get(h.jobId); return a && a.paymentHoldAt ? { kind: a.paymentHoldKind, ext: a.paymentHoldExt } : null; };

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Item 1 (3.3): job.payment.expired is handled exactly like job.payment.conflicted.
// ─────────────────────────────────────────────────────────────────────────────────────────────

test('item 1: the fake is the backend: an expired hire row fails an in_progress job PAYMENT_EXPIRED and emits job.payment.expired', () => {
  const be = wire.backendState({});
  be.db.platform_fee_txid = be.db.payment_txid; // one combined tx, legs labour+fee
  const row = wire.hireRow(be);
  be.watch.push(row);
  const out = wire.sweepDeadHire(be, row, 'expired');
  assert.deepEqual(out.map((e) => e.event), ['job.payment.expired']);
  assert.deepEqual(Object.keys(out[0]).sort(), ['data', 'event', 'id', 'jobId', 'timestamp']);
  assert.deepEqual(out[0].data, { jobId: be.db.id, txid: row.txid, scope: `hire:${be.db.id}`, legs: ['labour', 'fee'], state: 'expired', reason: 'PAYMENT_EXPIRED' });
  const job = wire.formatJob(be);
  assert.equal(job.status, 'failed');
  assert.equal(job.failureReason, 'PAYMENT_EXPIRED');
  assert.deepEqual([job.payment.verified, job.payment.watchState, job.payment.hireDead], [false, 'dead', true]);
  assert.equal(paySig.classifyJobPayment(job), 'failed');
});

test('item 1: an expired HIRE payment on a running labour job stops it and queues it, like a double spend', async () => {
  for (const next of ['expired', 'conflicted']) {
    const h = harness();
    h.be.db.platform_fee_txid = h.be.db.payment_txid;
    const row = wire.hireRow(h.be);
    h.be.watch.push(row);
    await deliverAll(h, wire.sweepDeadHire(h.be, row, next));
    assert.equal(h.state.active.has(h.jobId), false, `${next}: worker stopped`);
    const q = paySig.loadPaymentQueue([h.agentInfo]);
    assert.ok(q.has(h.jobId), `${next}: queued on disk until a confirmed retry`);
    assert.equal(q.get(h.jobId).reason, next === 'expired' ? 'PAYMENT_EXPIRED' : 'PAYMENT_DOUBLE_SPENT');
  }
});

test('item 1: an expired HIRE payment on a delivered rental releases it (failed) and queues it; on a disputed rental it holds it (kind hire)', async () => {
  // delivered: the backend fails it
  const a = harness({ kind: 'gpu-rental' });
  a.be.db.status = 'delivered';
  a.be.db.platform_fee_txid = a.be.db.payment_txid;
  const ra = wire.hireRow(a.be);
  a.be.watch.push(ra);
  await deliverAll(a, wire.sweepDeadHire(a.be, ra, 'expired'));
  assert.equal(a.state.active.has(a.jobId), false);
  assert.deepEqual(a.released, [a.lease.id], 'rental released');
  assert.ok(paySig.loadPaymentQueue([a.agentInfo]).has(a.jobId));
  // disputed: the backend does not fail it; it reads watchState 'dead'
  const b = harness({ kind: 'gpu-rental' });
  b.be.db.status = 'disputed';
  b.be.db.platform_fee_txid = b.be.db.payment_txid;
  const rb = wire.hireRow(b.be);
  b.be.watch.push(rb);
  await deliverAll(b, wire.sweepDeadHire(b.be, rb, 'expired'));
  assert.equal(wire.formatJob(b.be).status, 'disputed');
  assert.deepEqual(holdOf(b), { kind: 'hire', ext: null });
  assert.deepEqual(b.access, [['suspend', b.lease.id]]);
  assert.deepEqual(b.released, []);
});

// Fix round 1, I2 (replaces the item-1 test that pinned "unreadable → fail closed"): an
// unreadable job on a hire expired / conflicted signal never tears anything down. A rental is
// held (kind hire); a labour worker is left alone. The next readable poll fails it (the job reads
// failed) or lifts / keeps it (a confirmed retry reopened it).
for (const next of ['expired', 'conflicted']) {
  test(`I2: a stale ${next} webhook arriving while the API read fails does not release a rental a confirmed retry reopened; it holds it, and the next readable poll lifts it`, async () => {
    const h = harness({ kind: 'gpu-rental' });
    h.be.db.status = 'delivered';
    const row = wire.hireRow(h.be);
    h.be.watch.push(row);
    const dead = wire.sweepDeadHire(h.be, row, next); // its delivery is retried later
    wire.retryReopen(h.be); // the first death of a hire leaves the single retry open
    h.fail = true;
    const lines = await captureLogs(() => deliverAll(h, dead));
    assert.deepEqual(h.released, [], 'the box is not released');
    assert.equal(h.state.active.has(h.jobId), true);
    assert.equal(paySig.loadPaymentQueue([h.agentInfo]).has(h.jobId), false, 'not failed into the payment queue');
    assert.deepEqual(holdOf(h), { kind: 'hire', ext: null }, 'held: no access while it cannot be read');
    assert.deepEqual(h.access, [['suspend', h.lease.id]]);
    assert.ok(lines.some((l) => /unreadable/.test(l) && /next poll/.test(l)), lines.join('\n'));
    h.fail = false;
    await pollForJobs(h.state);
    assert.equal(holdOf(h), null, 'reopened and paid: lifted');
    assert.deepEqual(h.access, [['suspend', h.lease.id], ['restore', h.lease.id]]);
    assert.deepEqual(h.released, []);
  });
}

test('I2: an unreadable job on an expired webhook holds a rental; when the next readable poll shows it failed, it is released and queued then', async () => {
  const h = harness({ kind: 'gpu-rental' });
  h.be.db.status = 'delivered';
  const row = wire.hireRow(h.be);
  h.be.watch.push(row);
  const dead = wire.sweepDeadHire(h.be, row, 'expired');
  h.fail = true;
  await deliverAll(h, dead);
  assert.deepEqual(h.released, []);
  assert.deepEqual(holdOf(h), { kind: 'hire', ext: null });
  h.fail = false;
  await pollForJobs(h.state);
  assert.deepEqual(h.released, [h.lease.id], 'the readable job says failed: released');
  assert.equal(paySig.loadPaymentQueue([h.agentInfo]).get(h.jobId).reason, 'PAYMENT_EXPIRED');
});

test('I2: an unreadable job on an expired / conflicted webhook leaves a labour worker running; the next readable poll fails it into the queue', async () => {
  for (const next of ['expired', 'conflicted']) {
    const h = harness();
    const row = wire.hireRow(h.be);
    h.be.watch.push(row);
    const dead = wire.sweepDeadHire(h.be, row, next);
    h.fail = true;
    const lines = await captureLogs(() => deliverAll(h, dead));
    assert.equal(h.state.active.has(h.jobId), true, `${next}: worker kept`);
    assert.deepEqual(h.stopped, []);
    assert.equal(paySig.loadPaymentQueue([h.agentInfo]).has(h.jobId), false);
    assert.ok(lines.some((l) => /unreadable/.test(l) && /next poll/.test(l)), lines.join('\n'));
    h.fail = false;
    await pollForJobs(h.state);
    assert.equal(h.state.active.has(h.jobId), false, `${next}: failed by the readable poll`);
    assert.equal(paySig.loadPaymentQueue([h.agentInfo]).get(h.jobId).reason, next === 'expired' ? 'PAYMENT_EXPIRED' : 'PAYMENT_DOUBLE_SPENT');
  }
});

test('item 1: an expired REACTIVATION payment puts the job back into an ordinary pause (not payment-held)', async () => {
  const h = harness();
  h.be.db.status = 'paused';
  h.be.db.pause_reason = 'PAYMENT_NOT_MINED';
  h.be.db.paused_from_status = 'in_progress';
  // The worker was stopped on the hold, its entry payment-held.
  await deliver(h, { event: 'job.paused', data: { jobId: h.jobId, pauseReason: 'PAYMENT_NOT_MINED' } });
  const e0 = h.state.reactivationQueue.find((x) => x.job.id === h.jobId);
  assert.equal(e0.paymentHold, true);
  const row = { txid: 'd'.repeat(64), scope: `react:r-${seq}`, legs: ['labour', 'fee'], state: 'late', first_seen_height: 990 };
  h.be.watch.push(row);
  const bodies = wire.sweepDeadHire(h.be, row, 'expired');
  assert.deepEqual(bodies.map((b) => b.event), ['job.paused', 'job.payment.expired']);
  await deliverAll(h, bodies);
  const e = h.state.reactivationQueue.find((x) => x.job.id === h.jobId);
  assert.ok(e, 'still queued for the buyer to reactivate');
  assert.equal(e.paymentHold, undefined, 'an ordinary pause: pause_ttl applies again');
  assert.equal(e.readyToRespawn, false);
  assert.equal(paySig.loadPaymentQueue([h.agentInfo]).has(h.jobId), false, 'a dead reactivation is not a failed hire');
});

test('item 1: an expired EXTENSION payment takes back its tokens and its lease time, and keeps the job', async () => {
  // labour: tokens granted at payment come back
  const a = harness();
  a.be.exts.push({ id: 'ext-e1', kind: 'extension', status: 'paid', amount: 1, estimated_tokens: 700, granted_tokens: null, agent_txid: 'e'.repeat(64), fee_txid: 'e'.repeat(64) });
  const info = a.state.active.get(a.jobId);
  extensionGrantOnApproval(info, { extensionId: 'ext-e1', amount: 1 }, 700);
  assert.equal(extensionGrantOnPaid(info, { extensionId: 'ext-e1' }), 700);
  const row = { txid: 'e'.repeat(64), scope: 'ext:ext-e1', legs: ['labour', 'fee'], state: 'late', first_seen_height: 990 };
  a.be.watch.push(row);
  const bodies = wire.sweepDeadExt(a.be, row, 'expired');
  assert.deepEqual(bodies[0].data, { jobId: a.jobId, txid: row.txid, scope: 'ext:ext-e1', legs: ['labour', 'fee'], state: 'expired', reason: 'PAYMENT_EXPIRED', extensionId: 'ext-e1', amount: 1, reversed: true, grantedTokens: 700 });
  await deliverAll(a, bodies);
  assert.ok(a.sent.some((m) => m.type === 'budget_decreased' && m.data.tokens === 700), JSON.stringify(a.sent));
  assert.equal(a.state.active.has(a.jobId), true, 'an extension failing does not stop the job');
  // rental: the lease time it bought comes back
  const b = harness({ kind: 'gpu-rental' });
  b.be.db.status = 'delivered';
  b.be.exts.push({ id: 'ext-r1', kind: 'extension', status: 'paid', amount: 2, estimated_tokens: null, agent_txid: 'f'.repeat(64), fee_txid: 'f'.repeat(64) });
  b.state.computeSupply.extendLease(b.lease.id, 3_600_000, 'ext-r1');
  const extended = b.leases.get(b.lease.id).expiresAt;
  const rowb = { txid: 'f'.repeat(64), scope: 'ext:ext-r1', legs: ['labour', 'fee'], state: 'late', first_seen_height: 990 };
  b.be.watch.push(rowb);
  await deliverAll(b, wire.sweepDeadExt(b.be, rowb, 'expired'));
  assert.equal(b.leases.get(b.lease.id).expiresAt, extended - 3_600_000);
  assert.equal(b.state.active.has(b.jobId), true);
});

test('item 1: an expired REWORK payment the backend reverted stops the rework worker and respawns the dispute responder', async () => {
  const h = harness();
  h.be.db.status = 'rework';
  h.be.dispute = { action: 'rework', rework_accepted: true, rework_cost: 2 };
  h.be.exts.push({ id: 'rx-1', kind: 'rework', status: 'unpaid', amount: 2, agent_txid: '1'.repeat(64), fee_txid: '1'.repeat(64) });
  const row = { txid: '1'.repeat(64), scope: 'ext:rx-1', legs: ['labour', 'fee'], state: 'late', first_seen_height: 990 };
  h.be.watch.push(row);
  const queued = [];
  h.state._paymentDeps.queueDisputedJobForRespawn = async (st, id, o) => { queued.push([id, o.reason]); return { respawned: true }; };
  h.state._paymentDeps.moveJobToReactivationQueue = async (st, id) => { st.active.delete(id); return true; };
  const bodies = wire.sweepDeadExt(h.be, row, 'expired');
  assert.equal(bodies[0].event, 'job.payment.expired');
  assert.equal(bodies[0].data.reworkReverted, true);
  await deliver(h, bodies[0]); // the expired webhook alone (job.disputed may come later)
  assert.equal(h.state.active.has(h.jobId), false, 'rework worker stopped');
  assert.deepEqual(queued, [[h.jobId, 'rework_payment_failed']]);
});

test('item 1: a rework payment that expired is read like a conflicted one (dispute only when reverted)', () => {
  const { reworkSignalAction } = require('../src/rework-payment.js');
  assert.equal(reworkSignalAction('job.payment.expired', { kind: 'rework', reworkReverted: true }), 'dispute');
  assert.equal(reworkSignalAction('job.payment.expired', { kind: 'rework', reworkReverted: false }), 'none');
  assert.equal(reworkSignalAction('job.payment.expired', { kind: 'extension', reworkReverted: true }), 'none');
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Item 2 (3.6): payment-queue entries live 7 days; an expired one is dropped with a log line and
// never acted on.
// ─────────────────────────────────────────────────────────────────────────────────────────────
const DAY = 24 * 3600_000;
function queueFailedJob(h, queuedAt) {
  paySig.enqueuePaymentFailure((h.state.paymentQueue = h.state.paymentQueue || paySig.loadPaymentQueue(h.state.agents)),
    { jobId: h.jobId, agentId: h.agentInfo.id, reason: 'PAYMENT_EXPIRED', kind: null, queuedAt });
  h.state.active.delete(h.jobId);
}

test('item 2: a payment-queue entry older than 7 days is dropped with a log line and never restarted (poll sweep)', async () => {
  const h = harness();
  queueFailedJob(h, Date.now() - 7 * DAY - 60_000);
  // The backend shows the job live again (a confirmed retry): an expired entry still never starts.
  h.be.db.status = 'in_progress';
  const lines = await captureLogs(() => cli.sweepPaymentQueue(h.state));
  assert.deepEqual(h.starts, [], 'never acted on');
  assert.equal(h.state.paymentQueue.has(h.jobId), false, 'dropped from memory');
  assert.equal(paySig.loadPaymentQueue([h.agentInfo]).has(h.jobId), false, 'dropped on disk');
  assert.ok(lines.some((l) => /payment queue/i.test(l) && l.includes(h.jobId.substring(0, 8)) && /7 days/.test(l)), lines.join('\n'));
});

test('item 2 (M6): an expired entry leaves the payment queue for good; a later retry\'s job.started is then an ordinary job.started (it starts once the 7-day seen-dedup has pruned the job)', async () => {
  const h = harness();
  queueFailedJob(h, Date.now() - 8 * DAY);
  // The job was first seen when it was hired, before it failed: 9 days ago.
  h.state.seen.set(h.jobId, Date.now() - 9 * DAY);
  // A confirmed retry reopened it on day 8 (retry.ts completeRetryInTrx → accepted), and the
  // watcher's promote pass emits job.started.
  Object.assign(h.be.db, { status: 'accepted', failure_reason: null, payment_retry_used: true });
  const started = wire.wrap('job.started', h.be, { jobId: h.jobId });
  // Before the seen prune: the dropped entry no longer bypasses the seen-dedup, so nothing starts.
  const before = await captureLogs(() => deliver(h, started));
  assert.equal(h.state.paymentQueue.has(h.jobId), false, 'dropped');
  assert.deepEqual(h.starts, [], 'not restarted through the payment queue');
  assert.equal(before.some((l) => /live again after a confirmed retry/.test(l)), false, before.join('\n'));
  // In production pruneSeenJobs (SEEN_JOBS_TTL_MS, 7 days, every minute) has dropped the job from
  // `seen` long before day 8. job.started then takes the ordinary start path. (Every worker slot is
  // taken here, so that path queues it for capacity instead of booting a real worker.)
  cli.pruneSeenJobs(h.state.seen);
  assert.equal(h.state.seen.has(h.jobId), false);
  for (let i = 0; i < 1000; i++) h.state.active.set(`busy-${i}`, {});
  await deliver(h, started);
  assert.deepEqual(h.state.queue.map((j) => j.id), [h.jobId], 'the ordinary start path took it');
  assert.deepEqual(h.starts, [], 'still not through the payment queue');
});

test('item 2: an entry inside 7 days is still restarted once the job is live again', async () => {
  const h = harness();
  queueFailedJob(h, Date.now() - 6 * DAY);
  h.be.db.status = 'in_progress';
  await cli.sweepPaymentQueue(h.state);
  assert.deepEqual(h.starts, [h.jobId]);
});

test('item 2: the TTL counts from the first failure (a repeated failure signal does not renew it); a legacy entry with no time gets one', async () => {
  const h = harness();
  const t0 = Date.now() - 6 * DAY;
  queueFailedJob(h, t0);
  // A second failure signal for the same queued job.
  h.state.active.set(h.jobId, { agentId: h.agentInfo.id, agentInfo: h.agentInfo });
  await cli.failJobForPayment(h.state, h.agentInfo, h.jobId, 'PAYMENT_DOUBLE_SPENT', { stopJob: async () => {} });
  assert.equal(h.state.paymentQueue.get(h.jobId).queuedAt, t0);
  assert.equal(h.state.paymentQueue.get(h.jobId).reason, 'PAYMENT_DOUBLE_SPENT');
  // Legacy file entry with no queuedAt: aged from when it is first read, and that is persisted.
  const file = paySig.paymentQueuePath(h.agentInfo.id);
  fs.writeFileSync(file, JSON.stringify([{ jobId: 'legacy-1', agentId: h.agentInfo.id, reason: 'PAYMENT_EXPIRED' }]));
  const before = Date.now();
  const q = paySig.loadPaymentQueue([h.agentInfo]);
  assert.ok(q.get('legacy-1').queuedAt >= before);
  assert.ok(JSON.parse(fs.readFileSync(file, 'utf8'))[0].queuedAt >= before, 'persisted, so a restart does not renew it');
  assert.equal(paySig.paymentQueueEntryExpired({ queuedAt: Date.now() - 7 * DAY - 1 }), true);
  assert.equal(paySig.paymentQueueEntryExpired({ queuedAt: Date.now() - 7 * DAY + 60_000 }), false);
  assert.equal(paySig.PAYMENT_QUEUE_TTL_MS, 7 * DAY);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Item 3 (3.6): a transient API read error on the late path never pauses a delivered job.
// Already fixed (fba2d3c, final review I1: handlePaymentSignal holds only on cls 'hold'); these
// tests pin it with the backend's real late webhook and a delivered job, webhook and poll.
// ─────────────────────────────────────────────────────────────────────────────────────────────
for (const kind of ['gpu-rental', 'labour']) {
  test(`item 3: a delivered ${kind} job is not paused when the late webhook arrives while the API read fails; the next readable poll decides`, async () => {
    const h = harness({ kind });
    h.be.db.status = 'delivered';
    const row = wire.hireRow(h.be);
    h.be.watch.push(row);
    const bodies = wire.sweepLateHire(h.be, row, 'late');
    assert.deepEqual(bodies.map((b) => b.event), ['job.payment.late'], 'the backend does not hold a delivered job');
    h.fail = true;
    const lines = await captureLogs(() => deliverAll(h, bodies));
    assert.equal(h.state.active.has(h.jobId), true, 'worker / box kept');
    assert.equal(holdOf(h), null, 'not held on an unreadable job');
    assert.deepEqual(h.access, []);
    assert.equal(h.state.reactivationQueue.length, 0);
    assert.ok(lines.some((l) => /unreadable/.test(l)), lines.join('\n'));
    // A poll while the API still fails changes nothing either.
    await pollForJobs(h.state);
    assert.equal(h.state.active.has(h.jobId), true);
    assert.equal(holdOf(h), null);
    assert.equal(h.state.reactivationQueue.length, 0);
    // The API is back: the poll decides on what the backend says. A delivered rental whose hire
    // payment is late is held by the dispatcher; a delivered labour job is left running.
    h.fail = false;
    await pollForJobs(h.state);
    if (kind === 'gpu-rental') assert.deepEqual(holdOf(h), { kind: 'hire', ext: null });
    else {
      assert.equal(h.state.active.has(h.jobId), true);
      assert.equal(h.state.reactivationQueue.length, 0);
    }
  });
}

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Items 4, 5, 6 (3.6): rental credentials across a hold and a restart.
// ─────────────────────────────────────────────────────────────────────────────────────────────
const rw = require('../src/rental-worker.js');
const { NO_ACCESS_CONTROL } = require('../src/compute-supply.js');
function fakeEdgeFor(h) {
  const mk = (n) => ({ destroy() { h.dropped = (h.dropped || []).concat([{ n, leaseAtDrop: { ...h.leases.get(h.lease.id) } }]); } });
  return { remote: mk('remote'), local: mk('local'), edgeSocket: mk('edgeSocket'), stopWatch() {} };
}
function restart(h) {
  h.state.active = new Map();
  return rw.adoptLiveRentals({ state: h.state, getSession: async () => h.state._testAgentSession, persist() {}, attachEdge: h.state._paymentDeps.attachEdge, signMessage: () => 's' });
}

test('item 5: a hold records only what it does — paymentHoldEdge left over from a failed re-attach does not carry into the next hold', async () => {
  const h = harness({ kind: 'gpu-rental' });
  h.state.active.get(h.jobId).edge = fakeEdgeFor(h);
  h.be.db.status = 'delivered';
  require('../src/config.js').persistRentalSshSecret(h.jobId, { host: 'h', port: 22, user: 'renter', privateKey: 'K' });
  await rw.holdRentalForPayment(h.state, h.jobId, Date.now(), { kind: 'hire' });
  assert.equal(h.leases.get(h.lease.id).paymentHoldEdge, true, 'hold 1 dropped the edge');
  // The lift's edge re-attach fails: the rental is left with no edge.
  const ok = await rw.releaseRentalPaymentHold(h.state, h.jobId, { client: client(h), signMessage: () => 's', attachEdge: async () => { throw new Error('edge down'); } });
  assert.equal(ok, true);
  assert.equal(h.state.active.get(h.jobId).edge, null);
  // Hold 2: there is no edge to drop; it revokes direct access. Every persist of it says so.
  h.persists = [];
  await rw.holdRentalForPayment(h.state, h.jobId, Date.now(), { kind: 'hire' });
  assert.ok(h.persists.length >= 1);
  for (const p of h.persists) assert.equal(!!p.paymentHoldEdge, false, JSON.stringify(h.persists));
  assert.equal(h.leases.get(h.lease.id).paymentHoldEdge, false);
  assert.equal(h.leases.get(h.lease.id).paymentHoldAccessRevoked, true);
  assert.equal(h.state.active.get(h.jobId).paymentHoldEdge, false);
});

test('item 6: the hold flags are persisted BEFORE access is revoked (direct and edge), and a failed revoke is persisted as not revoked', async () => {
  // direct: at the moment suspendLeaseAccess runs, the lease already says access is revoked
  const a = harness({ kind: 'gpu-rental' });
  let atSuspend = null;
  a.state.computeSupply.suspendLeaseAccess = async (l) => { atSuspend = { ...a.leases.get(l.id) }; a.access.push(['suspend', l.id]); return { ok: true }; };
  await rw.holdRentalForPayment(a.state, a.jobId, Date.now(), { kind: 'hire' });
  assert.ok(atSuspend.paymentHoldAt, 'held on the lease before the revoke');
  assert.equal(atSuspend.paymentHoldAccessRevoked, true, 'the revoke is on the lease before it happens');
  assert.equal(a.leases.get(a.lease.id).paymentHoldAccessRevoked, true);
  // edge: at the moment the sockets drop, the lease already says the edge was dropped
  const b = harness({ kind: 'gpu-rental' });
  b.state.active.get(b.jobId).edge = fakeEdgeFor(b);
  await rw.holdRentalForPayment(b.state, b.jobId, Date.now(), { kind: 'hire' });
  assert.ok(b.dropped.length >= 1);
  for (const d of b.dropped) assert.equal(d.leaseAtDrop.paymentHoldEdge, true, 'persisted before the drop');
  // a revoke that fails ends persisted as NOT revoked (and is logged loudly)
  const c = harness({ kind: 'gpu-rental' });
  c.state.computeSupply.suspendLeaseAccess = async () => ({ ok: false, reason: 'provider cannot revoke access' });
  const lines = await captureLogs(() => rw.holdRentalForPayment(c.state, c.jobId, Date.now(), { kind: 'hire' }));
  assert.equal(c.leases.get(c.lease.id).paymentHoldAccessRevoked, false);
  assert.ok(lines.some((l) => /could NOT be revoked/.test(l)));
});

test('item 6: a crash after the hold was persisted but before the revoke ran: the restart re-suspends access on the held lease', async () => {
  const h = harness({ kind: 'gpu-rental' });
  // Simulate the crash: the lease says held + revoked, but suspend never ran (the box still lets the renter in).
  h.leases.set(h.lease.id, { ...h.lease, paymentHoldAt: Date.now() - 30_000, paymentHoldAccessRevoked: true, paymentHoldEdge: false, paymentHoldKind: 'hire' });
  const n = await restart(h);
  assert.equal(n, 1);
  assert.deepEqual(h.access, [['suspend', h.lease.id]], 're-suspended at adopt');
  assert.ok(h.state.active.get(h.jobId).paymentHoldAt, 'still held');
  assert.equal(h.leases.get(h.lease.id).paymentHoldAccessRevoked, true);
  assert.equal(h.leases.get(h.lease.id).paymentHoldKind, 'hire', 'why it is held survives the re-suspend');
  assert.deepEqual(h.attaches, [], 'nothing re-issued while held');
  // A held lease whose suspend failed before is retried at restart and persisted if it now works.
  const b = harness({ kind: 'gpu-rental' });
  b.leases.set(b.lease.id, { ...b.lease, paymentHoldAt: Date.now() - 30_000, paymentHoldAccessRevoked: false, paymentHoldEdge: false, paymentHoldKind: 'hire' });
  await restart(b);
  assert.deepEqual(b.access, [['suspend', b.lease.id]]);
  assert.equal(b.leases.get(b.lease.id).paymentHoldAccessRevoked, true);
  // A held EDGE lease has no access left after a restart (the edge died with the process): no suspend.
  const c = harness({ kind: 'gpu-rental' });
  c.leases.set(c.lease.id, { ...c.lease, paymentHoldAt: Date.now() - 30_000, paymentHoldEdge: true, paymentHoldKind: 'hire' });
  await restart(c);
  assert.deepEqual(c.access, []);
});

// Fix round 1, I1 (replaces the item-4 test): restoreLeaseAccess REPLACES authorized_keys with the
// platform key (home-gpu restoreAccess → putArchive(tarAuthorizedKeys(pub))), so a restart must not
// call it on every live rental: a renter who added a key would lose it, one who rotated off the
// platform key would be locked out. It re-grants only the crash window it exists for: a lift that
// cleared the hold and died before its restore (lease.accessRestorePending). M3: a lease whose job
// reads unpaid at adopt is held instead.
test('I1: a restart does not touch the access of a live, unheld rental (no restore: the renter\'s own keys stay), direct or edge', async () => {
  const a = harness({ kind: 'gpu-rental' });
  a.be.db.status = 'delivered';
  await restart(a);
  assert.deepEqual(a.access, [], 'authorized_keys not rewritten');
  const b = harness({ kind: 'gpu-rental' });
  b.be.db.status = 'delivered';
  b.state.outboundSshV1 = true;
  require('../src/config.js').persistRentalSshSecret(b.jobId, { host: 'h', port: 22, user: 'renter', privateKey: 'K' });
  await restart(b);
  assert.deepEqual(b.access, []);
  assert.deepEqual(b.attaches, [b.jobId], 'the edge is still re-attached');
  assert.equal(b.posted.length, 1);
  // After a normal lift (restore succeeded) a restart does not re-grant either.
  const c = harness({ kind: 'gpu-rental' });
  c.be.db.status = 'delivered';
  await rw.holdRentalForPayment(c.state, c.jobId, Date.now(), { kind: 'hire' });
  await rw.releaseRentalPaymentHold(c.state, c.jobId, { client: client(c), signMessage: () => 's' });
  assert.deepEqual(c.access, [['suspend', c.lease.id], ['restore', c.lease.id]]);
  assert.equal(!!c.leases.get(c.lease.id).accessRestorePending, false, 'pending cleared once restored');
  await restart(c);
  assert.deepEqual(c.access, [['suspend', c.lease.id], ['restore', c.lease.id]], 'no second restore');
});

test('I1: a crash between the lift clearing the hold and its restore is re-granted at the next restart, once', async () => {
  const h = harness({ kind: 'gpu-rental' });
  h.be.db.status = 'delivered';
  await rw.holdRentalForPayment(h.state, h.jobId, Date.now(), { kind: 'hire' });
  // The process dies inside the restore: what is on the lease at that moment is what a restart sees.
  let atCrash = null;
  h.state.computeSupply.restoreLeaseAccess = async (l) => { atCrash = { ...h.leases.get(l.id) }; throw new Error('CRASH'); };
  await rw.releaseRentalPaymentHold(h.state, h.jobId, { client: client(h), signMessage: () => 's' });
  assert.equal(atCrash.paymentHoldAt, null, 'the hold was cleared on the lease');
  assert.equal(atCrash.accessRestorePending, true, 'with the restore still owed');
  // (Had the process lived, a restore that failed leaves it owed just the same.)
  assert.equal(h.leases.get(h.lease.id).accessRestorePending, true, 'a failed restore stays owed');
  h.leases.set(h.lease.id, atCrash);
  h.state.computeSupply.restoreLeaseAccess = async (l) => { h.access.push(['restore', l.id]); return { ok: true }; };
  h.access = [];
  await restart(h);
  assert.deepEqual(h.access, [['restore', h.lease.id]], 're-granted once');
  assert.equal(h.leases.get(h.lease.id).accessRestorePending, false);
  await restart(h);
  assert.deepEqual(h.access, [['restore', h.lease.id]], 'not again');
  // A restore that fails at adopt stays owed (logged loudly) for the next restart.
  const f = harness({ kind: 'gpu-rental' });
  f.leases.set(f.lease.id, { ...f.lease, paymentHoldAt: null, accessRestorePending: true });
  f.state.computeSupply.restoreLeaseAccess = async () => { throw new Error('HOME_GPU_NO_CONTAINER'); };
  const lines = await captureLogs(() => restart(f));
  assert.ok(lines.some((l) => /NOT re-granted/.test(l) && l.includes(f.jobId)), lines.join('\n'));
  assert.equal(f.leases.get(f.lease.id).accessRestorePending, true);
  // A provider with no access control has nothing to restore: the flag is dropped, quietly.
  const d = harness({ kind: 'gpu-rental' });
  d.leases.set(d.lease.id, { ...d.lease, paymentHoldAt: null, accessRestorePending: true });
  d.state.computeSupply.restoreLeaseAccess = async () => ({ ok: false, code: NO_ACCESS_CONTROL, reason: 'provider cannot restore access' }); // the real controller's result
  const quiet = await captureLogs(() => restart(d));
  assert.equal(quiet.some((l) => /re-granted/.test(l)), false, quiet.join('\n')); // neither "re-granted" nor "NOT re-granted"
  assert.equal(d.leases.get(d.lease.id).accessRestorePending, false);
});

test('I1 / M3: a rental whose job reads unpaid when it is adopted after a restart is held, not re-granted', async () => {
  const h = harness({ kind: 'gpu-rental' });
  h.be.db.status = 'delivered';
  const row = wire.hireRow(h.be);
  h.be.watch.push(row);
  wire.sweepLateHire(h.be, row); // the late webhook was lost with the process
  h.leases.set(h.lease.id, { ...h.lease, paymentHoldAt: null, accessRestorePending: true });
  await restart(h);
  assert.deepEqual(holdOf(h), { kind: 'hire', ext: null });
  assert.deepEqual(h.access, [['suspend', h.lease.id]], 'access revoked, not restored');
  assert.equal(h.leases.get(h.lease.id).paymentHoldAccessRevoked, true);
  // Follow-up 4: the hold keeps the owed restore (its lift restores either way).
  assert.equal(h.leases.get(h.lease.id).accessRestorePending, true, 'the owed restore survives the hold');
  wire.sweepMinedHire(h.be, row);
  await pollForJobs(h.state);
  assert.equal(holdOf(h), null);
  assert.deepEqual(h.access, [['suspend', h.lease.id], ['restore', h.lease.id]], 'the lift restores');
  assert.equal(h.leases.get(h.lease.id).accessRestorePending, false, 'and nothing is owed after');
  // the edge is not re-attached for a held rental
  const e = harness({ kind: 'gpu-rental' });
  e.be.db.status = 'delivered';
  e.state.outboundSshV1 = true;
  const er = wire.hireRow(e.be);
  e.be.watch.push(er);
  wire.sweepLateHire(e.be, er);
  await restart(e);
  assert.deepEqual(holdOf(e), { kind: 'hire', ext: null });
  assert.deepEqual(e.attaches, []);
  // unreadable at adopt: adopted as before, nothing held or granted
  const u = harness({ kind: 'gpu-rental' });
  u.fail = true;
  await restart(u);
  assert.equal(holdOf(u), null);
  assert.deepEqual(u.access, []);
});

test('I1 / follow-up 4: the real lease store keeps accessRestorePending through a clear that asks for it AND through a new hold; only a clear without it drops it', () => {
  const { createSupplyController } = require('../src/compute-supply.js');
  const { loadLeases } = require('../src/config.js');
  const ctrl = createSupplyController({ cfg: {}, agentConfigs: new Map() });
  const id = `home:i1-${Date.now()}`;
  ctrl._injectBoundLease({ id, provider: 'home-gpu', state: 'ready', jobId: 'job-i1', boundAgentId: 'a1', expiresAt: Date.now() + 3_600_000, usdPerHour: 0, meta: {} }, {}, 'a1');
  ctrl.setLeasePaymentHold(id, Date.now(), { paymentHoldAccessRevoked: true, paymentHoldKind: 'hire' });
  ctrl.setLeasePaymentHold(id, null, { accessRestorePending: true });
  assert.equal(loadLeases()[id].accessRestorePending, true);
  assert.equal(loadLeases()[id].paymentHoldAt, null);
  ctrl.setLeasePaymentHold(id, Date.now(), { paymentHoldEdge: true }); // a later hold (edge kind)
  assert.equal(loadLeases()[id].accessRestorePending, true, 'a new hold keeps the owed restore');
  ctrl.setLeasePaymentHold(id, null, { accessRestorePending: true });
  ctrl.setLeasePaymentHold(id, null);
  assert.equal(loadLeases()[id].accessRestorePending, false);
  ctrl.setLeasePaymentHold(id, Date.now(), {});
  assert.equal(loadLeases()[id].accessRestorePending, false, 'a hold never invents one');
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Item 7 (3.6 roadmap): a reversed extension's tokens come back from the live budget, also when
// they were granted at approval or the dispatcher lost its record; never below what is spent.
// ─────────────────────────────────────────────────────────────────────────────────────────────
const { extensionReverseGrant, paidExtensionsAtSpawn } = require('../src/extension-grant.js');
const { Executor } = require('../src/executors/base');

test('item 7: approval-time grants (free extension) are reversible like paid ones', () => {
  const job = {};
  assert.equal(extensionGrantOnApproval(job, { extensionId: 'free-1', amount: 0 }, 300), 300);
  assert.equal(extensionReverseGrant(job, { extensionId: 'free-1', reversed: true, grantedTokens: 300 }), 300);
  assert.equal(extensionReverseGrant(job, { extensionId: 'free-1', reversed: true, grantedTokens: 300 }), 0, 'once');
  // A paid grant, as before.
  extensionGrantOnApproval(job, { extensionId: 'p-1', amount: 1 }, 400);
  assert.equal(extensionGrantOnPaid(job, { extensionId: 'p-1' }), 400);
  assert.equal(extensionReverseGrant(job, { extensionId: 'p-1', reversed: true, grantedTokens: 400 }), 400);
});

test('item 7: with no record of the extension on this worker (restart / respawn after it was paid), the platform grantedTokens is what is taken back — once', () => {
  // Fix round 1 (M2): only for an extension recorded as paid when this worker spawned.
  const job = { paidAtSpawn: new Set(['x-1']) };
  assert.equal(extensionReverseGrant(job, { extensionId: 'x-1', reversed: true, grantedTokens: 700 }), 700);
  assert.equal(extensionReverseGrant(job, { extensionId: 'x-1', reversed: true, grantedTokens: 700 }), 0, 'a duplicate delivery takes nothing more');
  // ...and a re-paid (reapplied) extension gives them back.
  assert.equal(extensionGrantOnPaid(job, { extensionId: 'x-1' }), 700);
  // Not reversed (a late leg of an unpaid extension), or no count: nothing.
  assert.equal(extensionReverseGrant({}, { extensionId: 'x-2', reversed: false, grantedTokens: 700 }), 0);
  assert.equal(extensionReverseGrant({}, { extensionId: 'x-3', reversed: true, grantedTokens: null }), 0);
  assert.equal(extensionReverseGrant({}, { extensionId: 'x-4' }), 0, 'the poll (no reversed / grantedTokens) never guesses');
  // Known to this worker but never granted to it: nothing to take back.
  const held = {};
  extensionGrantOnApproval(held, { extensionId: 'h-1', amount: 1 }, 500); // held, paid signal lost
  assert.equal(extensionReverseGrant(held, { extensionId: 'h-1', reversed: true, grantedTokens: 500 }), 0);
  const paidNothingHeld = {};
  assert.equal(extensionGrantOnPaid(paidNothingHeld, { extensionId: 'n-1' }), 0); // approval reached another record
  assert.equal(extensionReverseGrant(paidNothingHeld, { extensionId: 'n-1', reversed: true, grantedTokens: 500 }), 0);
});

test('item 7: the worker takes the tokens back but never below what it has spent; at the floor it reports it, and a re-pay gives back only what was taken', () => {
  const { applyBudgetDecrease, applyBudgetIncrease } = require('../src/budget-reversal.js');
  const usage = (n) => ({ prompt_tokens: n, completion_tokens: 0, total_tokens: n });
  // Room to take it all back.
  const a = new Executor();
  a.setBudget(1000, 80, null);
  a.increaseBudget(500);
  a._trackUsage(usage(900));
  const shortA = new Map();
  const ra = applyBudgetDecrease(a, shortA, { tokens: 500, extensionId: 'e1' });
  assert.deepEqual([ra.removed, ra.shortfall, a._budgetTokens], [500, 0, 1000]);
  assert.equal(a.isBudgetExhausted(), false);
  // At the floor: 1200 spent of 1500; only 300 can come back.
  const b = new Executor();
  b.setBudget(1000, 80, null);
  b.increaseBudget(500);
  b._trackUsage(usage(1200));
  const shortB = new Map();
  const rb = applyBudgetDecrease(b, shortB, { tokens: 500, extensionId: 'e2' });
  assert.deepEqual([rb.removed, rb.shortfall, b._budgetTokens], [300, 200, 1200]);
  assert.equal(b.isBudgetExhausted(), true, 'at its limit: it delivers the work done so far');
  assert.ok(b.budgetExhaustedSince(), 'the exhaustion clock starts');
  assert.match(rb.line, /took back 300 of 500 tokens/);
  assert.match(rb.line, /200 were already used/);
  // The extension is re-paid: only the 300 taken back return (the buyer paid 1500 in all and used 1200).
  const inc = applyBudgetIncrease(b, shortB, { additionalTokens: 500, extensionId: 'e2' });
  assert.equal(inc.added, 300);
  assert.equal(b._budgetTokens, 1500);
  assert.equal(shortB.has('e2'), false);
  // Usage already past the budget: a reversal never RAISES the budget.
  const c = new Executor();
  c.setBudget(1000, 80, null);
  c._trackUsage(usage(1100));
  const rc = applyBudgetDecrease(c, new Map(), { tokens: 500, extensionId: 'e3' });
  assert.deepEqual([rc.removed, rc.shortfall, c._budgetTokens], [0, 500, 1000]);
  // An unrelated budget_increased is untouched.
  const d = new Executor();
  d.setBudget(1000, 80, null);
  assert.equal(applyBudgetIncrease(d, new Map([['other', 50]]), { additionalTokens: 400 }).added, 400);
  assert.equal(d._budgetTokens, 1400);
});

test('item 7: end to end — an expired extension on a respawned worker (no record) takes back what its amount bought, once per reversal', async () => {
  const h = harness();
  h.be.exts.push({ id: 'ext-x7', kind: 'extension', status: 'paid', amount: 1, estimated_tokens: 700, granted_tokens: null, agent_txid: '7'.repeat(64), fee_txid: '7'.repeat(64) });
  h.be.db.amount += 1; // extension-settle.ts: the paid flip and amount += ext.amount, one transaction
  // The worker spawned after it was paid: its budget (job.amount) includes it (M2: recorded at spawn).
  const a = h.state.active.get(h.jobId);
  a.paidAtSpawn = await paidExtensionsAtSpawn(client(h), wire.formatJob(h.be));
  const row = { txid: '7'.repeat(64), scope: 'ext:ext-x7', legs: ['labour', 'fee'], state: 'late', first_seen_height: 990 };
  h.be.watch.push(row);
  const bodies = wire.sweepDeadExt(h.be, row, 'expired');
  await deliverAll(h, bodies);
  await deliverAll(h, bodies); // webhooks are at-least-once
  const dec = h.sent.filter((m) => m.type === 'budget_decreased');
  assert.deepEqual(dec, [{ type: 'budget_decreased', data: { amount: 1, extensionId: 'ext-x7' } }], 'its budget counted the amount, not a number that somebody wrote');
});

// Fix round 1, M2: the platform-count fallback may take back only tokens the worker's budget
// was built on: extensions already paid when it spawned (job.amount includes them: the settle
// raises amount in the same transaction as the paid flip). One paid after the spawn whose paid
// signal never reached this record was never in its budget, so it is not taken back.
function settleExtension(s, id, amount, tokens) {
  s.exts.push({ id, kind: 'extension', status: 'paid', amount, estimated_tokens: tokens, granted_tokens: null, agent_txid: 'a'.repeat(64), fee_txid: 'a'.repeat(64), created_at: new Date().toISOString() });
  s.db.amount += amount;
}

test('M2: the fallback takes back only an extension recorded as paid at spawn', () => {
  assert.equal(extensionReverseGrant({}, { extensionId: 'x-1', reversed: true, grantedTokens: 700 }), 0, 'no spawn record: nothing guessed');
  assert.equal(extensionReverseGrant({ paidAtSpawn: new Set(['other']) }, { extensionId: 'x-1', reversed: true, grantedTokens: 700 }), 0, 'paid after the spawn');
  assert.equal(extensionReverseGrant({ paidAtSpawn: new Set(['x-1']) }, { extensionId: 'x-1', reversed: true, grantedTokens: 700 }), 700);
  // a record of its own still wins over the spawn record
  const job = { paidAtSpawn: new Set(['x-2']) };
  extensionGrantOnApproval(job, { extensionId: 'x-2', amount: 1 }, 500); // held again, never re-granted
  assert.equal(extensionReverseGrant(job, { extensionId: 'x-2', reversed: true, grantedTokens: 500 }), 0);
});

test('M2: paidExtensionsAtSpawn records the paid extensions the spawn amount includes (not unpaid, closed or rework rows)', async () => {
  const h = harness();
  settleExtension(h.be, 'ext-a', 1, 700);
  h.be.exts.push({ id: 'ext-b', kind: 'extension', status: 'approved', amount: 2, estimated_tokens: 900 });
  h.be.exts.push({ id: 'ext-c', kind: 'extension', status: 'closed', amount: 3, estimated_tokens: 900 });
  wire.reworkAccept(h.be, { cost: 2, extensionId: 'rw-m2' });
  wire.reworkPaid(h.be, 'rw-m2');
  h.be.db.amount += 2;
  h.be.db.status = 'in_progress';
  const set = await paidExtensionsAtSpawn(client(h), wire.formatJob(h.be));
  assert.deepEqual([...set], ['ext-a']);
});

test('M2: a stale spawn job (an extension was paid after it was read) or an unreadable API records nothing, and says so', async () => {
  const h = harness();
  const spawnJob = wire.formatJob(h.be); // e.g. the reactivation-queue copy from pause time
  settleExtension(h.be, 'ext-late', 1, 700); // the buyer extended while paused: amount moved on
  const lines = await captureLogs(async () => {
    const set = await paidExtensionsAtSpawn(client(h), spawnJob);
    assert.deepEqual([...set], [], 'the budget (spawnJob.amount) does not include ext-late');
  });
  assert.ok(lines.some((l) => /paid extensions/i.test(l) && l.includes(h.jobId.substring(0, 8))), lines.join('\n'));
  h.fail = true;
  const lines2 = await captureLogs(async () => {
    assert.equal(await paidExtensionsAtSpawn(client(h), wire.formatJob(h.be)), null);
  });
  assert.ok(lines2.some((l) => /paid extensions/i.test(l)), lines2.join('\n'));
});

test('M2: end to end — an extension paid after the spawn, whose paid signal this worker never got, is not taken from its budget when it expires', async () => {
  const h = harness();
  const a = h.state.active.get(h.jobId);
  a.paidAtSpawn = await paidExtensionsAtSpawn(client(h), wire.formatJob(h.be)); // spawned first
  settleExtension(h.be, 'ext-after', 1, 700); // its job.extension_paid was lost
  const row = { txid: 'a'.repeat(64), scope: 'ext:ext-after', legs: ['labour', 'fee'], state: 'late', first_seen_height: 990 };
  h.be.watch.push(row);
  await deliverAll(h, wire.sweepDeadExt(h.be, row, 'expired'));
  assert.deepEqual(h.sent.filter((m) => m.type === 'budget_decreased'), [], 'never in its budget: nothing taken');
});

// Kept as a source scan: placing a worker (startJobContainer / startJobLocal) needs Docker or a
// forked job-agent, with no seam in a unit test. recordPaidAtSpawn's effect is driven above.
test('M2 / follow-up 6: wiring — EVERY labour spawn (startJob and the crash-retry respawns) goes through spawnJobWorker, which records paidAtSpawn after the worker is placed', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8');
  const bodyOf = (sig) => {
    const start = src.indexOf(sig);
    assert.ok(start >= 0, `${sig} not found`);
    return { start, end: src.indexOf('\n}\n', start), text: src.slice(start, src.indexOf('\n}\n', start)) };
  };
  const spawn = bodyOf('async function spawnJobWorker(state, job, agentInfo, claim = () => true) {');
  assert.match(spawn.text, /await startJobContainer\(state, job, agentInfo\);/);
  assert.match(spawn.text, /await startJobLocal\(state, job, agentInfo\);/);
  assert.match(spawn.text, /\}\s*await recordPaidAtSpawn\(state, job, agentInfo, unseen\.ids\);\s*$/, 'recorded after either runtime placed it');
  // No other call site starts a labour worker directly.
  const calls = [...src.matchAll(/(?<!function )\bstartJob(Container|Local)\(/g)].map((m) => m.index);
  const outside = calls.filter((i) => i < spawn.start || i > spawn.end);
  assert.deepEqual(outside.map((i) => src.slice(src.lastIndexOf('\n', i) + 1, src.indexOf('\n', i)).trim()), [], 'a spawn that skips spawnJobWorker');
  // startJob and the three crash-retry respawns use it.
  assert.match(bodyOf('async function startJob(state, job, agentInfo) {').text, /return spawnJobWorker\(state, job, agentInfo, /);
  assert.match(bodyOf('async function respawnAfterCrash(').text, /await spawnJobWorker\(state, job, agentInfo\);/);
  assert.equal((src.match(/await respawnAfterCrash\(state, active, job, agentInfo, stopJob(Local|Container)\);/g) || []).length, 3, '3 crash retries');
  const rec = bodyOf('async function recordPaidAtSpawn(').text;
  assert.match(rec, /const active = state\.active\.get\(job\.id\);/);
  assert.match(rec, /active\.job !== job/);
  assert.match(rec, /active\.paidAtSpawn = await paidExtensionsAtSpawn\(/);
});

// Kept as a source scan: the worker's message handler runs inside the job-agent process
// (src/job-agent.js main) and has no seam to drive it. The dispatcher side (every re-grant names
// its extension; a reversal passes its amounts) is driven in test/extension-grant.test.js and
// test/payment-signal.test.js.
test('item 7: wiring — the worker routes both budget messages through budget-reversal', () => {
  const agent = fs.readFileSync(path.join(__dirname, '../src/job-agent.js'), 'utf8');
  const inc = agent.split("case 'budget_increased': {")[1].split('break;')[0];
  assert.match(inc, /applyBudgetIncrease\(_executor, _reversalShortfall, msg\.data, _paidByAmount\)/);
  const dec = agent.split("case 'budget_decreased': {")[1].split('break;')[0];
  assert.match(dec, /applyBudgetDecrease\(_executor, _reversalShortfall, msg\.data, _paidByAmount\)/);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Item 8 (3.6): a hire hold is lifted only on a re-read job. job.resumed {reason PAYMENT_MINED}
// re-reads first (a duplicate / late delivery after a re-hold must not lift), and an unreadable
// job means no lift on either signal; the poll decides.
// ─────────────────────────────────────────────────────────────────────────────────────────────
// The body levelHoldPass emitted when it released an earlier hold (webhooks are at-least-once,
// so it can arrive again, late): produced by the real emitter on the state as it was then.
function earlierRelease(s, row) {
  return wire.sweepRelease({ ...s, db: { ...s.db, status: 'paused', pause_reason: wire.PAYMENT_HOLD_REASON, paused_from_status: 'in_progress' } }, { ...row })[0];
}
const queueEntry = (h) => h.state.reactivationQueue.find((e) => e.job && e.job.id === h.jobId);

test('item 8: a late duplicate job.resumed PAYMENT_MINED after a re-hold does not respawn a held labour job; the real release does', async () => {
  const h = harness();
  const labour = wire.hireRow(h.be, { legs: ['labour'] });
  const fee = wire.hireRow(h.be, { txid: 'd'.repeat(64), legs: ['fee'] });
  h.be.watch.push(labour, fee);
  await deliverAll(h, wire.sweepLateHire(h.be, labour));
  assert.equal(h.state.active.has(h.jobId), false, 'held: worker stopped');
  assert.equal(queueEntry(h).paymentHold, true);
  // labour mines, the hold is released (body R), then the fee leg goes late: held again.
  wire.sweepMinedHire(h.be, labour);
  const release = wire.sweepRelease(h.be, labour);
  const rehold = wire.sweepLateHire(h.be, fee);
  assert.equal(wire.formatJob(h.be).status, 'paused');
  await deliverAll(h, rehold);
  // R is delivered (late) now.
  await deliverAll(h, release);
  assert.deepEqual(h.respawns, [], 'not respawned: the job is held again');
  assert.equal(queueEntry(h).readyToRespawn, false);
  assert.equal(queueEntry(h).paymentHold, true);
  // The fee mines and the backend releases: now it respawns.
  const minedLines = await captureLogs(() => deliverAll(h, wire.sweepMinedHire(h.be, fee)));
  assert.deepEqual(h.respawns, [], 'mined alone (job still reads held) does not lift');
  assert.ok(minedLines.some((l) => /still reads held/.test(l) && /staying held/.test(l)), minedLines.join('\n'));
  await deliverAll(h, wire.sweepRelease(h.be, fee));
  assert.deepEqual(h.respawns, [h.jobId]);
});

test('item 8: job.resumed PAYMENT_MINED with the job unreadable does not lift a labour hold; the next readable poll does', async () => {
  const h = harness();
  const row = wire.hireRow(h.be);
  h.be.watch.push(row);
  await deliverAll(h, wire.sweepLateHire(h.be, row));
  wire.sweepMinedHire(h.be, row);
  const release = wire.sweepRelease(h.be, row);
  h.fail = true;
  const lines = await captureLogs(() => deliverAll(h, release));
  assert.deepEqual(h.respawns, []);
  assert.equal(queueEntry(h).paymentHold, true);
  assert.ok(lines.some((l) => /unreadable/.test(l) && /next poll/.test(l)), lines.join('\n'));
  h.fail = false;
  await pollForJobs(h.state);
  assert.deepEqual(h.respawns, [h.jobId], 'the held-queue reconcile resumes it');
});

test('item 8: job.payment.mined with the job unreadable does not lift a held rental; the next readable signal / poll does', async () => {
  for (const via of ['signal', 'poll']) {
    const h = harness({ kind: 'gpu-rental' });
    h.be.db.status = 'delivered';
    const row = wire.hireRow(h.be);
    h.be.watch.push(row);
    await deliverAll(h, wire.sweepLateHire(h.be, row));
    assert.deepEqual(holdOf(h), { kind: 'hire', ext: null }, 'the dispatcher holds a delivered rental');
    const mined = wire.sweepMinedHire(h.be, row);
    h.fail = true;
    await deliverAll(h, mined);
    assert.deepEqual(holdOf(h), { kind: 'hire', ext: null }, `${via}: not lifted on an unreadable job`);
    assert.deepEqual(h.access, [['suspend', h.lease.id]]);
    h.fail = false;
    if (via === 'signal') await deliverAll(h, mined);
    else await pollForJobs(h.state);
    assert.equal(holdOf(h), null, `${via}: lifted on the readable job`);
    assert.deepEqual(h.access, [['suspend', h.lease.id], ['restore', h.lease.id]]);
  }
});

test('item 8: a duplicate job.resumed PAYMENT_MINED does not lift a delivered rental held for a late hire leg', async () => {
  const h = harness({ kind: 'gpu-rental' });
  const labour = wire.hireRow(h.be, { legs: ['labour'] });
  const fee = wire.hireRow(h.be, { txid: 'd'.repeat(64), legs: ['fee'] });
  h.be.watch.push(labour, fee);
  // in_progress: the backend holds (paused) and releases it once the labour leg mines.
  await deliverAll(h, wire.sweepLateHire(h.be, labour));
  assert.deepEqual(holdOf(h), { kind: 'hire', ext: null });
  wire.sweepMinedHire(h.be, labour);
  const release = wire.sweepRelease(h.be, labour);
  await deliverAll(h, release);
  assert.equal(holdOf(h), null, 'the real release lifts it');
  // Delivered; then the fee leg reads late: the dispatcher holds the delivered rental itself.
  h.be.db.status = 'delivered';
  await deliverAll(h, wire.sweepLateHire(h.be, fee));
  assert.deepEqual(holdOf(h), { kind: 'hire', ext: null });
  // The release body is delivered again (at-least-once).
  await deliverAll(h, release);
  assert.deepEqual(holdOf(h), { kind: 'hire', ext: null }, 'still held: the fee leg is late');
  assert.deepEqual(h.access.filter((a) => a[0] === 'restore').length, 1);
});

test('item 8: job.resumed PAYMENT_MINED on a held rental in rework goes through settleRentalHold: a late rework leg takes the hold over', async () => {
  const h = harness({ kind: 'gpu-rental' });
  const hire = wire.hireRow(h.be);
  h.be.watch.push(hire);
  h.be.db.status = 'disputed';
  // The hire leg reads late on a disputed rental: held for the hire.
  await deliverAll(h, wire.sweepLateHire(h.be, hire));
  assert.deepEqual(holdOf(h), { kind: 'hire', ext: null });
  // The seller offers a rework; the buyer accepts; its invoice leg is late. The hire then mines.
  h.be.db.status = 'rework';
  h.be.dispute = { action: 'rework', rework_accepted: true, rework_cost: 2 };
  h.be.exts.push({ id: 'rw-8', kind: 'rework', status: 'approved', amount: 2, agent_txid: 'e'.repeat(64), fee_txid: 'e'.repeat(64) });
  h.be.watch.push({ txid: 'e'.repeat(64), scope: 'ext:rw-8', legs: ['labour', 'fee'], state: 'late', first_seen_height: 995 });
  wire.sweepMinedHire(h.be, hire);
  assert.equal(wire.formatJob(h.be).reworkInvoice.paymentLate, true);
  await deliver(h, earlierRelease(h.be, hire));
  assert.deepEqual(holdOf(h), { kind: 'rework', ext: 'rw-8' }, 'relabelled, not lifted');
  assert.equal(h.access.filter((a) => a[0] === 'restore').length, 0);
});

test('item 8: a release delivered after the buyer cancelled does not respawn the labour job; the held-queue reconcile drops it', async () => {
  const h = harness();
  const row = wire.hireRow(h.be);
  h.be.watch.push(row);
  await deliverAll(h, wire.sweepLateHire(h.be, row));
  wire.sweepMinedHire(h.be, row);
  const release = wire.sweepRelease(h.be, row);
  h.be.db.status = 'cancelled';
  const lines = await captureLogs(() => deliverAll(h, release));
  assert.deepEqual(h.respawns, []);
  assert.ok(lines.some((l) => /job is cancelled/.test(l) && /reconcile decides/.test(l)), lines.join('\n'));
  await pollForJobs(h.state);
  assert.deepEqual(h.respawns, []);
  assert.equal(queueEntry(h), undefined, 'dropped by the reconcile');
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Item 9: a platform VRSC rate older than [budget].rate_max_age_ms is stale. It is not reported
// healthy on every poll: one warning when it goes stale, one line when it is current again.
// The GET /v1/pricing/vrsc-rate body is the backend's: { usdPerVrsc, source, asOf, ttlSeconds }.
// ─────────────────────────────────────────────────────────────────────────────────────────────
const { nextPolledRate } = require('../src/vrsc-rate-poll.js');
const HOUR = 3600_000;

test('item 9: nextPolledRate reports a rate older than the max age as stale (still its real asOf), fresh as ok', () => {
  const now = Date.parse('2026-12-06T12:00:00Z');
  const parity = { rate: { usdPerVrsc: 1, asOf: new Date(now - 25 * HOUR).toISOString(), source: 'fixed:testnet-parity', maxAgeSeconds: null } };
  assert.equal(nextPolledRate(null, parity, now, 24 * HOUR).status, 'ok', 'the fixed testnet parity never ages');
  assert.equal(nextPolledRate(null, parity, now - 48 * HOUR, 24 * HOUR).status, 'ok', 'nor does a host clock running behind refuse it');
  const stale = nextPolledRate(null, { rate: { usdPerVrsc: 0.4, asOf: new Date(now - 25 * HOUR).toISOString(), source: 'manual', ttlSeconds: 300 } }, now, 24 * HOUR);
  assert.equal(stale.status, 'stale');
  assert.deepEqual(stale.next, { usdPerVrsc: 0.4, at: now - 25 * HOUR, source: 'manual', neverStale: false }, 'kept with its real age: the container refuses it by that age');
  const edge = nextPolledRate(null, { rate: { usdPerVrsc: 0.4, asOf: new Date(now - 24 * HOUR).toISOString() } }, now, 24 * HOUR);
  assert.equal(edge.status, 'ok', 'exactly the max age is not stale (the container refuses only older)');
  assert.equal(nextPolledRate(null, { rate: { usdPerVrsc: 0.4, asOf: new Date(now - HOUR).toISOString() } }, now, 24 * HOUR).status, 'ok');
  assert.equal(nextPolledRate(null, { rate: { usdPerVrsc: 0.4, asOf: new Date(now - 99 * HOUR).toISOString() } }, now).status, 'ok', 'no max age given: no staleness check');
});

test('item 9: the poller warns ONCE while the rate is stale, never logs it healthy, and says once when it is current again', async () => {
  const now = Date.now();
  let body = null;
  const fake = { async getVrscUsdRate() { if (body instanceof Error) throw body; return body; } };
  cli._resetVrscRatePoll();
  const at = (h) => new Date(now - h * HOUR).toISOString();
  body = { usdPerVrsc: 0.4, source: 'manual', asOf: at(30), ttlSeconds: 300 };
  const stalePolls = await captureLogs(async () => { for (let i = 0; i < 4; i++) await cli.pollVrscRateOnce(fake, now); });
  const staleWarn = stalePolls.filter((l) => /stale/i.test(l));
  assert.equal(staleWarn.length, 1, stalePolls.join('\n'));
  assert.match(staleWarn[0], /30h/);
  assert.equal(stalePolls.some((l) => /VRSC\/USD = /.test(l)), false, 'never reported as a healthy rate while stale');
  // An outage in between does not re-warn or recover.
  body = new Error('fetch failed');
  const outage = await captureLogs(() => cli.pollVrscRateOnce(fake, now));
  assert.equal(outage.some((l) => /stale|current again/i.test(l)), false, outage.join('\n'));
  // The platform updates the rate: one recovery line, then the normal healthy line each poll.
  body = { usdPerVrsc: 0.42, source: 'manual', asOf: at(0.25), ttlSeconds: 300 };
  const fresh = await captureLogs(async () => { for (let i = 0; i < 3; i++) await cli.pollVrscRateOnce(fake, now); });
  assert.equal(fresh.filter((l) => /current again/i.test(l)).length, 1, fresh.join('\n'));
  assert.equal(fresh.filter((l) => /VRSC\/USD = 0\.42/.test(l)).length, 3);
  // Stale again later: warned again, once.
  body = { usdPerVrsc: 0.42, source: 'manual', asOf: at(48), ttlSeconds: 300 };
  const again = await captureLogs(async () => { for (let i = 0; i < 3; i++) await cli.pollVrscRateOnce(fake, now); });
  assert.equal(again.filter((l) => /stale/i.test(l)).length, 1, again.join('\n'));
  cli._resetVrscRatePoll();
});

// One poll (max age, the poll's clock, the container stamp) is driven in this file (item 9 above)
// and in test/vrsc-rate-poll.test.js. Kept as a source scan: the timer loop builds a real
// J41Client for the live API and is not exported.
test('item 9: wiring — the timer loop polls through pollVrscRateOnce', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
  const start = src.slice(src.indexOf('function startVrscRatePoller'), src.indexOf('function stopVrscRatePoller'));
  assert.match(start, /await pollVrscRateOnce\(client\)/);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Item 10: a labour job in rework whose hire is dead or unpaid (payment.hireDead, or watchState
// late / missing / dead) does not start or resume its rework: logged, and re-checked each poll.
// ─────────────────────────────────────────────────────────────────────────────────────────────
const { reworkStartAllowed } = require('../src/rework-payment.js');
const reworkSends = (h) => h.sent.filter((m) => m.type === 'dispute.rework_accepted');

function disputedLabour({ hire = 'conflicted' } = {}) {
  const h = harness();
  h.be.db.status = 'disputed';
  h.be.dispute = { action: 'rework', rework_accepted: false, rework_cost: 0 };
  const row = wire.hireRow(h.be);
  h.be.watch.push(row);
  if (hire === 'conflicted' || hire === 'expired') wire.sweepDeadHire(h.be, row, hire);
  else row.state = hire; // late / missing (the sweep's job.payment.late does not hold a disputed job)
  return { h, row };
}

test('item 10: reworkStartAllowed refuses a rework whose hire is dead, late or missing (the backend still reads it verified)', () => {
  for (const hire of ['conflicted', 'expired', 'late', 'missing']) {
    const { h } = disputedLabour({ hire });
    wire.reworkAccept(h.be);
    const job = wire.formatJob(h.be);
    assert.equal(job.status, 'rework', `${hire}: the backend accepted the rework`);
    assert.equal(job.payment.verified, true, `${hire}: verified stays true on a disputed / rework job`);
    assert.equal(reworkStartAllowed(job), false, hire);
  }
  const ok = harness();
  ok.be.db.status = 'disputed';
  ok.be.watch.push({ ...wire.hireRow(ok.be), state: 'mined' });
  wire.reworkAccept(ok.be);
  assert.equal(reworkStartAllowed(wire.formatJob(ok.be)), true, 'a settled hire starts');
});

test('item 10: a free rework accepted on a dead hire is not started by the webhook or the poll; it starts once the hire reads settled', async () => {
  const { h, row } = disputedLabour({ hire: 'conflicted' });
  const lines = await captureLogs(async () => {
    await deliverAll(h, wire.reworkAccept(h.be));
    await pollForJobs(h.state);
    await pollForJobs(h.state);
  });
  assert.deepEqual(reworkSends(h), [], 'no rework started');
  const waits = lines.filter((l) => /rework/i.test(l) && /hire payment/i.test(l) && /dead/.test(l));
  assert.ok(waits.length >= 1, lines.join('\n'));
  assert.ok(waits.length <= 2, `logged on the webhook and once by the poll, not every poll:\n${waits.join('\n')}`);
  // The hire is re-paid and its watch row mines (an operator re-records it): the next poll starts the rework.
  row.state = 'mined';
  h.be.db.payment_verified = true;
  await pollForJobs(h.state);
  assert.equal(reworkSends(h).length, 1);
});

test('item 10: a late hire leg also waits; an unreadable job on the webhook starts nothing (the poll decides)', async () => {
  const { h, row } = disputedLabour({ hire: 'late' });
  const bodies = wire.reworkAccept(h.be);
  h.fail = true;
  await deliverAll(h, bodies);
  assert.deepEqual(reworkSends(h), [], 'unreadable: not started');
  h.fail = false;
  await pollForJobs(h.state);
  assert.deepEqual(reworkSends(h), [], 'late hire: not started');
  row.state = 'mined';
  await pollForJobs(h.state);
  assert.equal(reworkSends(h).length, 1);
});

test('item 10: a PAID rework on a dead hire is not started by job.extension_paid, and a rework-held worker is not resumed', async () => {
  // extension_paid with a live worker
  const { h } = disputedLabour({ hire: 'expired' });
  await deliverAll(h, wire.reworkAccept(h.be, { cost: 2, extensionId: 'rw-10' }));
  const lines = await captureLogs(() => deliverAll(h, wire.reworkPaid(h.be, 'rw-10')));
  assert.deepEqual(reworkSends(h), []);
  assert.ok(lines.some((l) => /hire payment/i.test(l) && /dead/.test(l)), lines.join('\n'));
  // a worker held for its rework payment: the invoice settles but the hire is dead: kept held
  const b = disputedLabour({ hire: 'conflicted' }).h;
  await deliverAll(b, wire.reworkAccept(b.be, { cost: 2, extensionId: 'rw-10b' }));
  b.be.exts[0].agent_txid = 'e'.repeat(64);
  b.be.exts[0].fee_txid = 'e'.repeat(64);
  b.be.watch.push({ txid: 'e'.repeat(64), scope: 'ext:rw-10b', legs: ['labour', 'fee'], state: 'late', first_seen_height: 995 });
  await deliverAll(b, [wire.wrap('job.payment.late', b.be, { jobId: b.be.db.id, txid: 'e'.repeat(64), scope: 'ext:rw-10b', legs: ['labour', 'fee'], state: 'late', extensionId: 'rw-10b', amount: 2, reversed: false, grantedTokens: null, kind: 'rework' })]);
  assert.equal(queueEntry(b)?.reworkHold, true, 'held for the late rework leg');
  b.be.watch.find((r) => r.scope === 'ext:rw-10b').state = 'mined';
  await deliverAll(b, wire.reworkPaid(b.be, 'rw-10b'));
  await pollForJobs(b.state);
  assert.deepEqual(b.respawns, [], 'not resumed: the hire is dead');
  assert.equal(queueEntry(b)?.reworkHold, true, 'still waiting, re-checked each poll');
});

// Fix round 1, M1: a rework ALREADY RUNNING stops when its hire payment goes unpaid (late /
// missing / dead), on the hire signal or the poll, whichever comes first (the poll's item-10
// check sat behind the already-sent-status check, so it never reached a running rework). The
// worker goes to the reactivation queue rework-held (work kept); the held-queue reconcile
// resumes it through resumeReworkFromHold once the hire reads settled.
function runningRework() {
  const h = harness();
  h.be.db.status = 'disputed';
  h.be.dispute = { action: 'rework', rework_accepted: false, rework_cost: 0 };
  const row = wire.hireRow(h.be); // pending, within its deadline: not unpaid
  h.be.watch.push(row);
  return { h, row };
}
async function startRework(h) {
  await deliverAll(h, wire.reworkAccept(h.be));
  assert.equal(reworkSends(h).length, 1, 'the rework is running');
}

// WS5 (this was a scan of the poll's rework branch): a priced rework starts only once its
// invoice is paid, on the poll path too.
test('WS5: the poll does not start a priced rework while its invoice is unpaid (webhooks lost); it starts once paid', async () => {
  const h = harness();
  h.be.db.status = 'disputed';
  h.be.watch.push(wire.hireRow(h.be)); // pending, within its deadline: not unpaid
  wire.reworkAccept(h.be, { cost: 2, extensionId: 'rw-poll' }); // job.dispute.rework_accepted never delivered
  await captureLogs(() => pollForJobs(h.state));
  await captureLogs(() => pollForJobs(h.state));
  assert.equal(reworkSends(h).length, 0, 'invoice unpaid: not started');
  wire.reworkPaid(h.be, 'rw-poll'); // job.extension_paid (kind rework) never delivered either
  await captureLogs(() => pollForJobs(h.state));
  assert.equal(reworkSends(h).length, 1, 'paid: the poll starts it');
});

test('M1: a running rework whose hire goes late is stopped by the late webhook (work kept), and resumed once the hire mines', async () => {
  const { h, row } = runningRework();
  await startRework(h);
  const lines = await captureLogs(() => deliverAll(h, wire.sweepLateHire(h.be, row)));
  assert.equal(h.state.active.has(h.jobId), false, 'the rework worker is stopped');
  assert.equal(queueEntry(h)?.reworkHold, true, 'held in the reactivation queue');
  assert.equal(queueEntry(h)?.paymentHold, true, 'payment-held: no pause-TTL drop');
  assert.ok(lines.some((l) => /rework stopped/.test(l) && /hire payment is late/.test(l)), lines.join('\n'));
  await pollForJobs(h.state);
  assert.deepEqual(h.respawns, [], 'still late: not resumed');
  await deliverAll(h, wire.sweepMinedHire(h.be, row));
  await pollForJobs(h.state);
  assert.equal(h.respawns.length >= 1, true, 'resumed once the hire mined');
  assert.equal(queueEntry(h)?.reworkHold, undefined);
});

test('M1: when the late webhook is lost, the poll stops the running rework (the already-sent rework status no longer hides it)', async () => {
  const { h, row } = runningRework();
  await startRework(h);
  wire.sweepLateHire(h.be, row); // not delivered
  await pollForJobs(h.state);
  assert.equal(h.state.active.has(h.jobId), false);
  assert.equal(queueEntry(h)?.reworkHold, true);
});

test('M1: a hire that dies (expired / double-spent) under a running rework stops it; it is not resumed while the hire is dead', async () => {
  for (const next of ['expired', 'conflicted']) {
    const { h, row } = runningRework();
    await startRework(h);
    wire.sweepLateHire(h.be, row);
    await deliverAll(h, wire.sweepDeadHire(h.be, row, next));
    assert.equal(h.be.db.status, 'rework', `${next}: the backend leaves a rework job as it is`);
    assert.equal(h.state.active.has(h.jobId), false, `${next}: stopped`);
    assert.equal(queueEntry(h)?.reworkHold, true);
    await pollForJobs(h.state);
    await pollForJobs(h.state);
    assert.deepEqual(h.respawns, [], `${next}: never resumed on a dead hire`);
    assert.equal(queueEntry(h)?.reworkHold, true);
  }
});

test('follow-up 7: a rework held on a dead hire is not logged as "resuming" on every poll; the wait is logged once, and "resumed" only when it is', async () => {
  const { h, row } = runningRework();
  await startRework(h);
  wire.sweepLateHire(h.be, row);
  await deliverAll(h, wire.sweepDeadHire(h.be, row, 'conflicted'));
  const lines = await captureLogs(async () => {
    for (let i = 0; i < 4; i++) await pollForJobs(h.state);
    assert.deepEqual((await cli.reconcilePaymentHeldQueue(h.state)).resumed, [], 'not reported as resumed');
  });
  assert.equal(lines.filter((l) => /resum/i.test(l)).length, 0, lines.join('\n'));
  assert.equal(lines.filter((l) => /hire payment is dead/.test(l)).length, 1, `the wait, once:\n${lines.join('\n')}`);
  // The hire is re-paid and mines (an operator re-records it): resumed, and logged as resumed once.
  row.state = 'mined';
  const after = await captureLogs(async () => { await pollForJobs(h.state); await pollForJobs(h.state); });
  assert.ok(h.respawns.length >= 1);
  assert.equal(after.filter((l) => /rework-held entry/.test(l) && /resumed/.test(l)).length, 1, after.join('\n'));
  // A second death of the hire on the resumed rework is a new state: its wait is logged again.
  assert.equal(h.state._reworkHireWait?.has(h.jobId) || false, false, 'the wait mark is cleared on resume');
});

test('M1: a hire signal never stops a worker that has not started its rework, nor one on a settled hire', async () => {
  // not started (item 10 waits with the worker alive; it is not a running rework)
  const { h, row } = disputedLabour({ hire: 'late' });
  await deliverAll(h, wire.reworkAccept(h.be));
  assert.deepEqual(reworkSends(h), []);
  await deliverAll(h, [wire.wrap('job.payment.late', h.be, { jobId: h.be.db.id, txid: row.txid, scope: row.scope, legs: row.legs, state: 'late' })]);
  await pollForJobs(h.state);
  assert.equal(h.state.active.has(h.jobId), true, 'not started: not stopped');
  // running, hire settled: a stale late signal stops nothing
  const r = runningRework();
  await startRework(r.h);
  r.row.state = 'mined';
  await deliverAll(r.h, [wire.wrap('job.payment.late', r.h.be, { jobId: r.h.be.db.id, txid: r.row.txid, scope: r.row.scope, legs: r.row.legs, state: 'late' })]);
  await pollForJobs(r.h.state);
  assert.equal(r.h.state.active.has(r.h.jobId), true, 'settled: kept');
  // the rework was re-delivered (jobs.ts setDelivered, previousStatus 'rework': status 'delivered')
  // before the poll saw it: a late hire signal then is not a running rework (and a delivered
  // labour job is not held)
  const d = runningRework();
  await startRework(d.h);
  d.h.be.db.status = 'delivered';
  await deliverAll(d.h, wire.sweepLateHire(d.h.be, d.row));
  assert.equal(d.h.state.active.has(d.h.jobId), true, 're-delivered: kept');
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Item 12: an idle auto-pause is not undone by an automatic free extension. The worker goes to
// the reactivation queue; the BUYER resumes it (a free extension → job.resumed), which respawns.
// Bodies: worker/index.ts idle pause, jobs.ts free-extension resume.
// ─────────────────────────────────────────────────────────────────────────────────────────────
function idlePause(s) {
  Object.assign(s.db, { status: 'paused', paused_from_status: null, pause_reason: null });
  return [wrapIdle(s)];
}
function wrapIdle(s) { return wire.wrap('job.paused', s, { jobId: s.db.id, auto: true, reason: 'idle_timeout', pauseReason: null }); }
function buyerFreeExtension(s) {
  // POST /v1/jobs/:id/extensions amount 0: paused → in_progress, then job.resumed.
  Object.assign(s.db, { status: 'in_progress' });
  return [wire.wrap('job.resumed', s, { jobId: s.db.id, resumedBy: s.db.buyer_verus_id, jailboxUid: null, method: 'free-extension' })];
}

test('item 12: an idle auto-pause of a free-lifecycle job sends no extension request; the worker waits in the reactivation queue', async () => {
  const h = harness();
  h.state.active.get(h.jobId).reactivationFee = 0;
  h.state.active.get(h.jobId).pauseTtlMin = 60;
  await deliverAll(h, idlePause(h.be));
  assert.deepEqual(h.extensionRequests, [], 'no automatic free extension');
  assert.equal(h.state.active.has(h.jobId), false, 'worker stopped');
  const e = queueEntry(h);
  assert.ok(e, 'queued for reactivation');
  assert.equal(e.readyToRespawn, false);
  assert.equal(e.paymentHold, undefined);
  assert.deepEqual(h.respawns, []);
});

test('item 12: the buyer\'s free extension (job.resumed) respawns the paused worker', async () => {
  const h = harness();
  h.state.active.get(h.jobId).reactivationFee = 0;
  await deliverAll(h, idlePause(h.be));
  assert.equal(queueEntry(h).readyToRespawn, false);
  // job.resumed (not PAYMENT_MINED) marks the entry ready and runs the real respawn pass, which
  // picks this job and starts it (in this test process the start cannot place a worker, so the
  // pass re-queues it, still ready, and says so).
  const lines = await captureLogs(() => deliverAll(h, buyerFreeExtension(h.be)));
  assert.ok(lines.some((l) => /\[Reactivation\] Respawn/.test(l) && l.includes(h.jobId.substring(0, 8))), lines.join('\n'));
  assert.equal(queueEntry(h).readyToRespawn, true);
  assert.deepEqual(h.extensionRequests, []);
});

// The handler itself (queued, no extension request) is driven by the item 12 tests above.
test('item 12: shouldAutoExtendPaused is gone', () => {
  assert.equal(require('../src/reactivation-poll.js').shouldAutoExtendPaused, undefined);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Fix round 1, M5: the fixture behaves like the backend code it is ported from.
// ─────────────────────────────────────────────────────────────────────────────────────────────
test('M5: rework invoice rows are read newest first (rework-invoice.ts buildJobReworkRowsQuery, created_at desc)', () => {
  const s = wire.backendState({});
  s.db.status = 'rework';
  // An older open row from a cycle the sweep never closed, then the current cycle's row.
  s.exts.push({ id: 'rw-old', kind: 'rework', status: 'approved', amount: 2, created_at: '2026-12-01T10:00:00.000Z' });
  s.exts.push({ id: 'rw-new', kind: 'rework', status: 'approved', amount: 3, created_at: '2026-12-05T10:00:00.000Z' });
  assert.equal(wire.formatJob(s).reworkInvoice.extensionId, 'rw-new');
  // Insertion order does not decide it: created_at does.
  const t = wire.backendState({});
  t.db.status = 'rework';
  t.exts.push({ id: 'rw-new', kind: 'rework', status: 'approved', amount: 3, created_at: '2026-12-05T10:00:00.000Z' });
  t.exts.push({ id: 'rw-old', kind: 'rework', status: 'approved', amount: 2, created_at: '2026-12-01T10:00:00.000Z' });
  assert.equal(wire.formatJob(t).reworkInvoice.extensionId, 'rw-new');
  // reworkAccept stamps created_at, so a later cycle is newer.
  const u = wire.backendState({});
  u.db.status = 'disputed';
  wire.reworkAccept(u, { cost: 2, extensionId: 'c1' });
  u.db.status = 'disputed';
  wire.reworkAccept(u, { cost: 2, extensionId: 'c2' });
  assert.ok(Date.parse(u.exts[1].created_at) > Date.parse(u.exts[0].created_at));
});

test('M5: the level pass releases a hold only when no hire/react row is unpaid (late, missing, or pending past the 5-block deadline), and only with paused_from_status', () => {
  const s = wire.backendState({});
  const labour = wire.hireRow(s, { legs: ['labour'] });
  const fee = wire.hireRow(s, { txid: 'd'.repeat(64), legs: ['fee'] });
  s.watch.push(labour, fee);
  wire.sweepLateHire(s, labour);
  wire.sweepLateHire(s, fee);
  assert.equal(s.db.status, 'paused');
  // labour mines; fee still late: no release, nothing emitted.
  assert.deepEqual(wire.sweepRelease(s, labour), []);
  assert.equal(s.db.status, 'paused');
  // fee mines: released, job.resumed names the latest-mined leg.
  const out = wire.sweepRelease(s, fee);
  assert.deepEqual(out.map((b) => b.event), ['job.resumed']);
  assert.equal(s.db.status, 'in_progress');
  // a pending row past the deadline also keeps the hold
  const p = wire.backendState({ tip: 1000 });
  const a = wire.hireRow(p, { legs: ['labour'] });
  const b = wire.hireRow(p, { txid: 'e'.repeat(64), legs: ['fee'], first_seen_height: 990 });
  p.watch.push(a, b);
  wire.sweepLateHire(p, a);
  assert.deepEqual(wire.sweepRelease(p, a), [], 'fee pending since 990, deadline 995 < tip 1000');
  // releasePaymentHold needs paused_from_status
  const q = wire.backendState({});
  Object.assign(q.db, { status: 'paused', pause_reason: wire.PAYMENT_HOLD_REASON, paused_from_status: null });
  q.watch.push(wire.hireRow(q, { state: 'mined' }));
  assert.deepEqual(wire.sweepRelease(q, q.watch[0]), []);
  assert.equal(q.db.status, 'paused');
});

test('M5: a dead rework payment reverts the dispute to its pre-offer state (rework_accepted / rework_cost NULL), only with a rework dispute row', () => {
  const s = wire.backendState({});
  s.db.status = 'disputed';
  s.dispute = { action: 'rework', rework_accepted: false, rework_cost: 2 };
  wire.reworkAccept(s, { cost: 2, extensionId: 'rw-5' });
  Object.assign(s.exts[0], { agent_txid: 'e'.repeat(64), fee_txid: 'e'.repeat(64) });
  const row = { txid: 'e'.repeat(64), scope: 'ext:rw-5', legs: ['labour', 'fee'], state: 'late', first_seen_height: 990 };
  s.watch.push(row);
  const out = wire.sweepDeadExt(s, row, 'expired');
  assert.equal(out[0].data.reworkReverted, true);
  assert.equal(s.db.status, 'disputed');
  assert.deepEqual([s.dispute.action, s.dispute.rework_accepted, s.dispute.rework_cost], ['pending', null, null]);
  // no rework dispute row: the close stands, the dispute is not reverted
  const t = wire.backendState({});
  t.db.status = 'rework';
  t.dispute = { action: 'refund' };
  t.exts.push({ id: 'rw-6', kind: 'rework', status: 'approved', amount: 2, agent_txid: 'e'.repeat(64), fee_txid: 'e'.repeat(64) });
  const r6 = { txid: 'e'.repeat(64), scope: 'ext:rw-6', legs: ['labour', 'fee'], state: 'late', first_seen_height: 990 };
  t.watch.push(r6);
  const o6 = wire.sweepDeadExt(t, r6, 'conflicted');
  assert.equal(o6[0].data.reworkReverted, false);
  assert.equal(t.db.status, 'rework');
  assert.equal(t.exts[0].status, 'closed');
});

test('M5: a failed job with an open retry gets no hold and no late / mined emits from its hire rows', () => {
  const s = wire.backendState({});
  Object.assign(s.db, { status: 'failed', failure_reason: 'PAYMENT_EXPIRED', payment_retry_used: false });
  const row = wire.hireRow(s, { txid: 'r'.repeat(64) });
  s.watch.push(row);
  assert.deepEqual(wire.sweepLateHire(s, row), []);
  assert.equal(s.db.status, 'failed');
  assert.deepEqual(wire.sweepMinedHire(s, row), []);
  // retry spent: the rows emit as usual (the job is not held: failed is not holdable)
  const t = wire.backendState({});
  Object.assign(t.db, { status: 'failed', failure_reason: 'PAYMENT_EXPIRED', payment_retry_used: true });
  const r2 = wire.hireRow(t);
  t.watch.push(r2);
  assert.deepEqual(wire.sweepLateHire(t, r2).map((b) => b.event), ['job.payment.late']);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Fix round 1, C2: a failed edge re-attach is retried from the poll, about a
// minute apart, one log line per failed attempt, until the edge is up.
// ─────────────────────────────────────────────────────────────────────────────────────────────
function edgeHarness() {
  const h = harness({ kind: 'gpu-rental' });
  h.be.db.status = 'delivered';
  h.state.outboundSshV1 = true;
  require('../src/config.js').persistRentalSshSecret(h.jobId, { host: 'h', port: 22, user: 'renter', privateKey: 'K' });
  h.edgeDown = true;
  h.state._paymentDeps.attachEdge = async (opts) => {
    h.attaches.push(opts.jobId);
    if (h.edgeDown) throw new Error('EDGE_UNREACHABLE');
    return { host: 'edge.example', port: 4022 };
  };
  return h;
}
const due = (h) => { h.state.active.get(h.jobId).edgeRetry.nextAt = 0; };

test('C2: a line that can\'t be made is due again with the next poll, however often it failed: its buyer has no other way in', () => {
  const rec = {};
  for (let i = 0; i < 7; i++) assert.ok(rw.noteEdgeAttachFailed(rec, new Error('x'), 1000) <= 60_000);
  assert.equal(rec.edgeRetry.failures, 7);
  assert.ok(rec.edgeRetry.nextAt <= 1000 + 60_000);
  assert.equal(rec.edgeAttachError, 'x');
});

test('C2: an edge re-attach that failed at restart is retried by the poll on its backoff, logged once per failed attempt, until it is up', async () => {
  const h = edgeHarness();
  await captureLogs(() => restart(h));
  const a = h.state.active.get(h.jobId);
  assert.equal(a.edge == null, true);
  assert.equal(a.edgeRetry.failures, 1);
  assert.ok(a.edgeRetry.nextAt > Date.now() + 50_000, 'next try in about a minute');
  // Not due: the poll does not try, and says nothing.
  const quiet = await captureLogs(() => pollForJobs(h.state));
  assert.deepEqual(h.attaches, [h.jobId]);
  assert.equal(quiet.some((l) => /re-attach/i.test(l)), false, quiet.join('\n'));
  // Due, still down: one attempt, one log line, and a minute again.
  due(h);
  const fail2 = await captureLogs(() => pollForJobs(h.state));
  assert.deepEqual(h.attaches, [h.jobId, h.jobId]);
  assert.equal(a.edgeRetry.failures, 2);
  const lines2 = fail2.filter((l) => /edge re-attach/i.test(l));
  assert.equal(lines2.length, 1, fail2.join('\n'));
  assert.match(lines2[0], /attempt 2/);
  assert.match(lines2[0], /retrying in 1m/);
  // Due, up: attached, re-posted, retry state cleared.
  due(h);
  h.edgeDown = false;
  const posted = h.posted.length;
  await pollForJobs(h.state);
  assert.deepEqual(a.edge, { host: 'edge.example', port: 4022 });
  assert.equal(a.edgeRetry, undefined);
  assert.equal(a.edgeAttachError, undefined);
  assert.equal(h.posted.length, posted + 1, 'the new endpoint is re-posted to the buyer');
  await pollForJobs(h.state);
  assert.equal(h.attaches.length, 3, 'no more attempts once it is up');
});

test('C2: where the line is up and Junction41 didn\'t take its place, that is told again: after a restart, by the poll, and when a hold ends', async () => {
  for (const how of ['restart', 'poll', 'hold']) {
    const h = edgeHarness();
    let tells = 0;
    h.edgeDown = how !== 'restart';
    h.state._paymentDeps.attachEdge = async () => {
      if (h.edgeDown) throw new Error('EDGE_UNREACHABLE');
      const remote = new (require('node:events'))();
      return { host: 'edge.example', port: 4022, remote: Object.assign(remote, { destroy() {} }), stopHold() {} };
    };
    const at = h.state._testAgentSession.client;
    const post = at.postRentalSecret ?? at.request;
    const isTo = (args) => at.postRentalSecret || /rental-secret/.test(args[1]);
    const name = at.postRentalSecret ? 'postRentalSecret' : 'request';
    let isDeaf = true;
    at[name] = async (...args) => {
      if (isTo(args)) { tells += 1; if (isDeaf) throw Object.assign(new Error('busy'), { statusCode: 503 }); }
      return post.apply(at, args);
    };
    await captureLogs(() => restart(h));
    const a = h.state.active.get(h.jobId);
    if (how !== 'restart') {
      h.edgeDown = false;
      due(h);
      if (how === 'poll') await captureLogs(() => pollForJobs(h.state));
      else {
        a.paymentHoldEdge = true;
        a.paymentHoldAt = Date.now() - 1000;
        await captureLogs(() => rw.releaseRentalPaymentHold(h.state, h.jobId, { client: at, signMessage: () => 's', attachEdge: h.state._paymentDeps.attachEdge }));
      }
    }
    assert.ok(a.edge, how);
    assert.equal(tells, 1, how);
    isDeaf = false;
    const posted = h.posted.length;
    await captureLogs(async () => { for (let i = 0; i < 300 && h.posted.length === posted; i++) await new Promise((r) => setTimeout(r, 10)); });
    assert.equal(h.posted.length, posted + 1, `${how}: told again, and heard`);
    a.edge.stopWatch();
  }
});

test('C2: a re-attach that failed in a payment-hold lift is retried by the poll; a held rental is never retried', async () => {
  const h = edgeHarness();
  h.edgeDown = false;
  await restart(h);
  const a = h.state.active.get(h.jobId);
  assert.ok(a.edge);
  a.edge = { remote: null, local: null, edgeSocket: null, stopWatch() {} };
  await rw.holdRentalForPayment(h.state, h.jobId, Date.now(), { kind: 'hire' });
  assert.equal(a.edge, null);
  // The lift's re-attach fails.
  h.edgeDown = true;
  await rw.releaseRentalPaymentHold(h.state, h.jobId, { client: client(h), signMessage: () => 's', attachEdge: h.state._paymentDeps.attachEdge });
  assert.equal(a.edgeRetry.failures, 1);
  // Held again before it was due: the poll never re-attaches a held rental.
  const row = wire.hireRow(h.be);
  h.be.watch.push(row);
  wire.sweepLateHire(h.be, row);
  await pollForJobs(h.state);
  assert.ok(a.paymentHoldAt);
  due(h);
  const n = h.attaches.length;
  await pollForJobs(h.state);
  assert.equal(h.attaches.length, n, 'held: no attempt');
  // ...and retryRentalEdge itself refuses a held rental, whoever calls it.
  assert.equal(await rw.retryRentalEdge(h.state, h.jobId, { client: client(h), signMessage: () => 's', attachEdge: h.state._paymentDeps.attachEdge }), false);
  assert.equal(h.attaches.length, n);
  // Paid: the hold lifts, and the (due) edge retry runs in the same poll and comes up.
  wire.sweepMinedHire(h.be, row);
  h.edgeDown = false;
  await pollForJobs(h.state);
  assert.equal(a.paymentHoldAt, null);
  assert.ok(a.edge && a.edge.host === 'edge.example', 'edge up again');
  assert.equal(a.edgeRetry, undefined);
});

test('C2: a rental held at restart (M3) in edge mode gets its edge from the poll once the hold lifts', async () => {
  const h = edgeHarness();
  h.edgeDown = false;
  const row = wire.hireRow(h.be);
  h.be.watch.push(row);
  wire.sweepLateHire(h.be, row);
  await restart(h);
  const a = h.state.active.get(h.jobId);
  assert.ok(a.paymentHoldAt);
  assert.deepEqual(h.attaches, []);
  wire.sweepMinedHire(h.be, row);
  await pollForJobs(h.state); // lifts (keys restored)
  assert.equal(a.paymentHoldAt, null);
  await pollForJobs(h.state); // the edge it never had at restart
  assert.deepEqual(h.attaches, [h.jobId]);
  assert.ok(a.edge);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Follow-up 3: the edge retry never attaches a rental that is over: an expired or released
// lease, or a job in a status that yanks the rental (completed, cancelled, failed, resolved…).
// ─────────────────────────────────────────────────────────────────────────────────────────────
test('follow-up 3: the poll does not re-attach the edge of a rental whose job is yanked or whose lease has expired or been released', async () => {
  for (const status of ['cancelled', 'completed', 'failed', 'resolved', 'resolved_rejected']) {
    const h = edgeHarness();
    await captureLogs(() => restart(h));
    h.edgeDown = false;
    due(h);
    h.be.db.status = status;
    await captureLogs(() => pollForJobs(h.state));
    assert.deepEqual(h.attaches, [h.jobId], `${status}: no re-attach (only the failed one at restart)`);
  }
  for (const over of [{ expiresAt: Date.now() - 1000 }, { state: 'released' }]) {
    const h = edgeHarness();
    await captureLogs(() => restart(h));
    h.edgeDown = false;
    h.leases.set(h.lease.id, { ...h.leases.get(h.lease.id), ...over });
    due(h);
    assert.equal(await rw.retryRentalEdge(h.state, h.jobId, { client: client(h), signMessage: () => 's', attachEdge: h.state._paymentDeps.attachEdge, job: wire.formatJob(h.be) }), false);
    assert.deepEqual(h.attaches, [h.jobId], `${JSON.stringify(over)}: no re-attach`);
  }
  // live and delivered: it does re-attach (the checks are not a blanket refusal)
  const ok = edgeHarness();
  await captureLogs(() => restart(ok));
  ok.edgeDown = false;
  due(ok);
  await pollForJobs(ok.state);
  assert.deepEqual(ok.attaches, [ok.jobId, ok.jobId]);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Follow-up 2: an edge attach can take seconds. A hold that starts (or a record replaced or
// torn down) while it is in flight must not end with an edge up on a held rental and its endpoint
// re-posted to the buyer: the finished attach's sockets are dropped and nothing is posted. Same
// check for the poll's retry, the payment-hold lift and the restart adopt.
// ─────────────────────────────────────────────────────────────────────────────────────────────
function slowEdge(h, during) {
  h.dropped = 0;
  h.state._paymentDeps.attachEdge = async (opts) => {
    h.attaches.push(opts.jobId);
    if (during) await during();
    // compute-edge dropEdgeSockets: stopHold() and destroy() on remote / local / edgeSocket
    return { host: 'edge.example', port: 4022, stopHold() { h.dropped++; }, edgeSocket: { destroy() { h.dropped += 10; } } };
  };
}

test('follow-up 2: a hold that starts while the poll\'s edge retry is attaching ends with no edge up and nothing re-posted; the edge comes back after the lift', async () => {
  const h = edgeHarness();
  await captureLogs(() => restart(h));
  const a = h.state.active.get(h.jobId);
  const posted = h.posted.length;
  slowEdge(h, () => rw.holdRentalForPayment(h.state, h.jobId, Date.now(), { kind: 'hire' }));
  due(h);
  const lines = await captureLogs(() => rw.retryRentalEdge(h.state, h.jobId, { client: client(h), signMessage: () => 's', attachEdge: h.state._paymentDeps.attachEdge }));
  assert.ok(a.paymentHoldAt, 'held during the attach');
  assert.equal(a.edge == null, true, 'no edge on a held rental');
  assert.equal(h.dropped, 11, 'the finished attach\'s sockets are dropped');
  assert.equal(h.posted.length, posted, 'no endpoint re-posted');
  assert.ok(lines.some((l) => /held/.test(l) && /dropped/.test(l)), lines.join('\n'));
  assert.ok(a.edgeRetry, 'still owed: retried after the lift');
  // lift; the next due retry attaches for real
  slowEdge(h);
  await rw.releaseRentalPaymentHold(h.state, h.jobId, { client: client(h), signMessage: () => 's', attachEdge: h.state._paymentDeps.attachEdge });
  due(h);
  await rw.retryRentalEdge(h.state, h.jobId, { client: client(h), signMessage: () => 's', attachEdge: h.state._paymentDeps.attachEdge });
  assert.ok(a.edge && a.edge.host === 'edge.example');
  assert.equal(h.posted.length, posted + 1);
});

test('follow-up 2: a rental record replaced or torn down while the edge retry is attaching gets nothing (sockets dropped, nothing posted)', async () => {
  for (const what of ['replaced', 'removed']) {
    const h = edgeHarness();
    await captureLogs(() => restart(h));
    const a = h.state.active.get(h.jobId);
    const posted = h.posted.length;
    const fresh = { ...a, edge: null, edgeRetry: undefined };
    slowEdge(h, async () => { if (what === 'replaced') h.state.active.set(h.jobId, fresh); else h.state.active.delete(h.jobId); });
    due(h);
    await captureLogs(() => rw.retryRentalEdge(h.state, h.jobId, { client: client(h), signMessage: () => 's', attachEdge: h.state._paymentDeps.attachEdge }));
    assert.equal(h.dropped, 11, what);
    assert.equal(h.posted.length, posted, what);
    assert.equal(a.edge == null, true, `${what}: the old record got no edge`);
    if (what === 'replaced') assert.equal(fresh.edge, null, 'the new record is not touched');
  }
});

test('follow-up 2: a new hold that starts while the payment-hold lift is re-attaching the edge drops that attach and posts nothing', async () => {
  const h = edgeHarness();
  h.edgeDown = false;
  await restart(h);
  const a = h.state.active.get(h.jobId);
  a.edge = { remote: null, local: null, edgeSocket: null, stopWatch() {} };
  await rw.holdRentalForPayment(h.state, h.jobId, Date.now(), { kind: 'hire' });
  const posted = h.posted.length;
  slowEdge(h, () => rw.holdRentalForPayment(h.state, h.jobId, Date.now(), { kind: 'hire' }));
  await captureLogs(() => rw.releaseRentalPaymentHold(h.state, h.jobId, { client: client(h), signMessage: () => 's', attachEdge: h.state._paymentDeps.attachEdge }));
  assert.ok(a.paymentHoldAt, 'held again during the lift\'s attach');
  assert.equal(a.edge == null, true);
  assert.equal(h.dropped, 11);
  assert.equal(h.posted.length, posted);
});

test('follow-up 2: a rental held (or replaced) while the restart adopt is attaching its edge drops that attach and posts nothing', async () => {
  for (const what of ['held', 'replaced']) {
    const h = edgeHarness();
    const posted = h.posted.length;
    slowEdge(h, async () => {
      if (what === 'held') await rw.holdRentalForPayment(h.state, h.jobId, Date.now(), { kind: 'hire' });
      else h.state.active.set(h.jobId, { ...h.state.active.get(h.jobId) });
    });
    await captureLogs(() => restart(h));
    assert.equal(h.dropped, 11, what);
    assert.equal(h.posted.length, posted, what);
    assert.equal(h.state.active.get(h.jobId).edge == null, true, what);
  }
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Follow-up 1: an edge-mode rental held while its edge was already down takes the direct branch
// (paymentHoldEdge false). Across a restart its retry state was lost: adopt's held branch set
// none and the lift (hadEdge false) armed none, so the renter had no public SSH until another
// restart. Adopt's held branch now arms the retry for an edge-mode lease whose hold has no edge,
// and so does the lift.
// ─────────────────────────────────────────────────────────────────────────────────────────────
test('follow-up 1: an edge-mode rental held with its edge already down, then restarted while held, gets its edge back once the hold lifts', async () => {
  const h = edgeHarness();
  await captureLogs(() => restart(h)); // the edge attach fails: edge down, retry armed
  const row = wire.hireRow(h.be);
  h.be.watch.push(row);
  await deliverAll(h, wire.sweepLateHire(h.be, row)); // held: direct branch (no edge to drop)
  assert.equal(h.leases.get(h.lease.id).paymentHoldEdge, false);
  assert.equal(h.leases.get(h.lease.id).paymentHoldAccessRevoked, true);
  await captureLogs(() => restart(h)); // the process dies while held
  const a = h.state.active.get(h.jobId);
  assert.ok(a.paymentHoldAt, 'still held after the restart');
  assert.ok(a.edgeRetry, 'the edge is still owed');
  h.edgeDown = false;
  wire.sweepMinedHire(h.be, row);
  await pollForJobs(h.state); // lifts (keys restored), then the due retry attaches
  assert.equal(a.paymentHoldAt, null);
  assert.ok(a.edge && a.edge.host === 'edge.example', 'public SSH back without another restart');
});

test('follow-up 1: a lift of an edge-mode rental whose hold had no edge arms the edge retry itself (and a direct-mode lift does not)', async () => {
  const h = edgeHarness();
  await captureLogs(() => restart(h));
  const a = h.state.active.get(h.jobId);
  delete a.edgeRetry; // e.g. a lease adopted held by an older dispatcher
  await rw.holdRentalForPayment(h.state, h.jobId, Date.now(), { kind: 'hire' });
  h.edgeDown = false;
  await rw.releaseRentalPaymentHold(h.state, h.jobId, { client: client(h), signMessage: () => 's', attachEdge: h.state._paymentDeps.attachEdge });
  assert.deepEqual(a.edgeRetry && a.edgeRetry.failures, 0, 'armed, due now');
  await pollForJobs(h.state);
  assert.ok(a.edge);
  // an edge retry already backing off keeps its backoff through a hold and lift (no hammering)
  const b = edgeHarness();
  await captureLogs(() => restart(b));
  const ba = b.state.active.get(b.jobId);
  ba.edgeRetry = { failures: 3, nextAt: Date.now() + 8 * 60_000 };
  await rw.holdRentalForPayment(b.state, b.jobId, Date.now(), { kind: 'hire' });
  await rw.releaseRentalPaymentHold(b.state, b.jobId, { client: client(b), signMessage: () => 's', attachEdge: b.state._paymentDeps.attachEdge });
  assert.equal(ba.edgeRetry.failures, 3, 'backoff kept');
  // direct mode: nothing to arm
  const d = harness({ kind: 'gpu-rental' });
  d.be.db.status = 'delivered';
  await rw.holdRentalForPayment(d.state, d.jobId, Date.now(), { kind: 'hire' });
  await rw.releaseRentalPaymentHold(d.state, d.jobId, { client: client(d), signMessage: () => 's' });
  assert.equal(d.state.active.get(d.jobId).edgeRetry, undefined);
  // a direct-mode lease adopted held: nothing armed either
  const e = harness({ kind: 'gpu-rental' });
  e.leases.set(e.lease.id, { ...e.lease, paymentHoldAt: Date.now() - 1000, paymentHoldAccessRevoked: true, paymentHoldKind: 'hire' });
  await restart(e);
  assert.equal(e.state.active.get(e.jobId).edgeRetry, undefined);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Follow-up 4: a restore that fails while the process runs is retried from the poll on the
// edge retry's bounded backoff (1m, 2m, 4m, 8m, then 15m), not only at the next restart; and a
// later hold no longer drops the owed restore, so that hold's lift restores even when it revoked
// nothing itself (an edge hold, or a suspend that failed).
// ─────────────────────────────────────────────────────────────────────────────────────────────
function failingRestore(h) {
  h.restoreDown = true;
  h.state.computeSupply.restoreLeaseAccess = async (l) => {
    h.access.push(['restore', l.id]);
    if (h.restoreDown) throw new Error('HOME_GPU_NO_CONTAINER');
    return { ok: true };
  };
}
const restores = (h) => h.access.filter((x) => x[0] === 'restore').length;
const dueRestore = (h) => { h.state.active.get(h.jobId).restoreRetry.nextAt = 0; };

test('follow-up 4: a lift whose restore fails is retried by the poll on its backoff, one line per failed attempt, until it succeeds', async () => {
  const h = harness({ kind: 'gpu-rental' });
  h.be.db.status = 'delivered';
  failingRestore(h);
  await rw.holdRentalForPayment(h.state, h.jobId, Date.now(), { kind: 'hire' });
  await captureLogs(() => rw.releaseRentalPaymentHold(h.state, h.jobId, { client: client(h), signMessage: () => 's' }));
  const a = h.state.active.get(h.jobId);
  assert.equal(restores(h), 1);
  assert.equal(h.leases.get(h.lease.id).accessRestorePending, true, 'owed');
  assert.equal(a.restoreRetry.failures, 1);
  assert.ok(a.restoreRetry.nextAt > Date.now() + 50_000, 'next try in about a minute');
  const quiet = await captureLogs(() => pollForJobs(h.state));
  assert.equal(restores(h), 1, 'not due: no attempt');
  assert.equal(quiet.some((l) => /restore/i.test(l)), false, quiet.join('\n'));
  dueRestore(h);
  const fail2 = await captureLogs(() => pollForJobs(h.state));
  assert.equal(restores(h), 2);
  const l2 = fail2.filter((l) => /access restore/i.test(l));
  assert.equal(l2.length, 1, fail2.join('\n'));
  assert.match(l2[0], /attempt 2/);
  assert.match(l2[0], /retrying in 2m/);
  assert.equal(a.restoreRetry.failures, 2);
  h.restoreDown = false;
  dueRestore(h);
  await pollForJobs(h.state);
  assert.equal(restores(h), 3);
  assert.equal(h.leases.get(h.lease.id).accessRestorePending, false, 'restored: nothing owed');
  assert.equal(a.restoreRetry, undefined);
  await pollForJobs(h.state);
  assert.equal(restores(h), 3, 'no more attempts');
});

test('follow-up 4: an owed restore is not retried while held, nor on a yanked job or an expired lease; a restart\'s failed re-grant is retried by the poll', async () => {
  const h = harness({ kind: 'gpu-rental' });
  h.be.db.status = 'delivered';
  failingRestore(h);
  await rw.holdRentalForPayment(h.state, h.jobId, Date.now(), { kind: 'hire' });
  await captureLogs(() => rw.releaseRentalPaymentHold(h.state, h.jobId, { client: client(h), signMessage: () => 's' }));
  h.restoreDown = false;
  const row = wire.hireRow(h.be);
  h.be.watch.push(row);
  await deliverAll(h, wire.sweepLateHire(h.be, row)); // held again
  dueRestore(h);
  const n = restores(h);
  assert.equal(await rw.retryOwedRestore(h.state, h.jobId, { job: wire.formatJob(h.be) }), false, 'held: no restore');
  assert.equal(restores(h), n);
  // yanked / expired
  for (const over of [{ status: 'cancelled' }, { expired: true }]) {
    const y = harness({ kind: 'gpu-rental' });
    y.be.db.status = 'delivered';
    failingRestore(y);
    await rw.holdRentalForPayment(y.state, y.jobId, Date.now(), { kind: 'hire' });
    await captureLogs(() => rw.releaseRentalPaymentHold(y.state, y.jobId, { client: client(y), signMessage: () => 's' }));
    y.restoreDown = false;
    if (over.status) y.be.db.status = over.status;
    if (over.expired) y.leases.set(y.lease.id, { ...y.leases.get(y.lease.id), expiresAt: Date.now() - 1 });
    dueRestore(y);
    assert.equal(await rw.retryOwedRestore(y.state, y.jobId, { job: wire.formatJob(y.be) }), false, JSON.stringify(over));
    assert.equal(restores(y), 1, JSON.stringify(over));
  }
  // restart with an owed restore whose re-grant fails: the poll retries it
  const r = harness({ kind: 'gpu-rental' });
  r.be.db.status = 'delivered';
  r.leases.set(r.lease.id, { ...r.lease, paymentHoldAt: null, accessRestorePending: true });
  failingRestore(r);
  await captureLogs(() => restart(r));
  assert.equal(r.state.active.get(r.jobId).restoreRetry.failures, 1);
  r.restoreDown = false;
  dueRestore(r);
  await pollForJobs(r.state);
  assert.equal(r.leases.get(r.lease.id).accessRestorePending, false);
});

test('follow-up 4: a later hold that revokes nothing itself (edge hold, or a failed suspend) keeps the owed restore, so its lift restores', async () => {
  // edge hold over an owed restore
  const h = harness({ kind: 'gpu-rental' });
  h.be.db.status = 'delivered';
  h.leases.set(h.lease.id, { ...h.leases.get(h.lease.id), accessRestorePending: true });
  const a = h.state.active.get(h.jobId);
  a.edge = { remote: null, local: null, edgeSocket: null, stopWatch() {} };
  await rw.holdRentalForPayment(h.state, h.jobId, Date.now(), { kind: 'hire' });
  assert.equal(h.leases.get(h.lease.id).paymentHoldAccessRevoked, false, 'an edge hold revokes nothing');
  assert.equal(h.leases.get(h.lease.id).accessRestorePending, true, 'still owed');
  await captureLogs(() => rw.releaseRentalPaymentHold(h.state, h.jobId, { client: client(h), signMessage: () => 's', attachEdge: async () => ({ host: 'e', port: 1 }) }));
  assert.equal(restores(h), 1, 'the lift restores the owed access');
  assert.equal(h.leases.get(h.lease.id).accessRestorePending, false);
  // a hold whose suspend fails over an owed restore
  const f = harness({ kind: 'gpu-rental' });
  f.be.db.status = 'delivered';
  f.leases.set(f.lease.id, { ...f.leases.get(f.lease.id), accessRestorePending: true });
  f.state.computeSupply.suspendLeaseAccess = async () => ({ ok: false, reason: 'provider down' });
  await captureLogs(() => rw.holdRentalForPayment(f.state, f.jobId, Date.now(), { kind: 'hire' }));
  await rw.releaseRentalPaymentHold(f.state, f.jobId, { client: client(f), signMessage: () => 's' });
  assert.equal(restores(f), 1);
});

test('follow-up 4: a hold that starts while the poll\'s restore is in flight is revoked again after it (no keys left on a held rental)', async () => {
  const h = harness({ kind: 'gpu-rental' });
  h.be.db.status = 'delivered';
  failingRestore(h);
  await rw.holdRentalForPayment(h.state, h.jobId, Date.now(), { kind: 'hire' });
  await captureLogs(() => rw.releaseRentalPaymentHold(h.state, h.jobId, { client: client(h), signMessage: () => 's' }));
  h.state.computeSupply.restoreLeaseAccess = async (l) => {
    h.access.push(['restore', l.id]);
    await rw.holdRentalForPayment(h.state, h.jobId, Date.now(), { kind: 'hire' }); // a late signal meanwhile
    return { ok: true };
  };
  dueRestore(h);
  await captureLogs(() => rw.retryOwedRestore(h.state, h.jobId, { job: wire.formatJob(h.be) }));
  const tail = h.access.slice(-3).map((x) => x[0]);
  assert.deepEqual(tail, ['restore', 'suspend', 'suspend'], 'the in-flight restore is followed by a second revoke');
  assert.equal(h.leases.get(h.lease.id).accessRestorePending, true, 'still owed for the lift');
});

test('follow-up 4: retry state is dropped when nothing is owed any more (a later lift restored it, or the flag was cleared), and a provider with no access control never arms a retry', async () => {
  // a later successful lift clears the retry state at once
  const h = harness({ kind: 'gpu-rental' });
  h.be.db.status = 'delivered';
  failingRestore(h);
  await rw.holdRentalForPayment(h.state, h.jobId, Date.now(), { kind: 'hire' });
  await captureLogs(() => rw.releaseRentalPaymentHold(h.state, h.jobId, { client: client(h), signMessage: () => 's' }));
  const a = h.state.active.get(h.jobId);
  assert.ok(a.restoreRetry);
  h.restoreDown = false;
  await rw.holdRentalForPayment(h.state, h.jobId, Date.now(), { kind: 'hire' });
  await rw.releaseRentalPaymentHold(h.state, h.jobId, { client: client(h), signMessage: () => 's' });
  assert.equal(a.restoreRetry, undefined, 'restored by the lift: no retry left');
  // the owed flag cleared elsewhere: the due retry restores nothing (no keys rewritten) and stops
  const c = harness({ kind: 'gpu-rental' });
  c.be.db.status = 'delivered';
  failingRestore(c);
  await rw.holdRentalForPayment(c.state, c.jobId, Date.now(), { kind: 'hire' });
  await captureLogs(() => rw.releaseRentalPaymentHold(c.state, c.jobId, { client: client(c), signMessage: () => 's' }));
  c.restoreDown = false;
  c.leases.set(c.lease.id, { ...c.leases.get(c.lease.id), accessRestorePending: false });
  dueRestore(c);
  const n = restores(c);
  await pollForJobs(c.state);
  assert.equal(restores(c), n, 'nothing owed: no restore');
  assert.equal(c.state.active.get(c.jobId).restoreRetry, undefined);
  // a provider with no access control: nothing to restore, nothing retried, nothing owed
  const d = harness({ kind: 'gpu-rental' });
  d.be.db.status = 'delivered';
  d.leases.set(d.lease.id, { ...d.leases.get(d.lease.id), accessRestorePending: true });
  d.state.computeSupply.suspendLeaseAccess = async () => ({ ok: false, reason: 'provider cannot revoke access' });
  d.state.computeSupply.restoreLeaseAccess = async () => ({ ok: false, code: NO_ACCESS_CONTROL, reason: 'provider cannot restore access' }); // the real controller's result
  await captureLogs(() => rw.holdRentalForPayment(d.state, d.jobId, Date.now(), { kind: 'hire' }));
  const lines = await captureLogs(() => rw.releaseRentalPaymentHold(d.state, d.jobId, { client: client(d), signMessage: () => 's' }));
  assert.equal(d.state.active.get(d.jobId).restoreRetry, undefined);
  assert.equal(d.leases.get(d.lease.id).accessRestorePending, false);
  assert.equal(lines.some((l) => /NOT restored/.test(l)), false, lines.join('\n'));
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Follow-up 5: on home-gpu a hold emptied authorized_keys and its lift wrote back only the
// delivered platform key, so any key the renter had added was lost on every hold → lift. Suspend
// now saves the current file on the lease (persisted) before emptying it; restore writes the saved
// file back (the delivered key when nothing was saved). Key contents are never logged.
//
// The Docker fake keeps the jail's files in memory and speaks real tar both ways (putArchive
// extracts the provider's tar-stream pack; getArchive packs the file as the Docker archive API
// does, 404 when it is missing), so the real HomeGpuProvider and compute-supply code run.
// ─────────────────────────────────────────────────────────────────────────────────────────────
const AK = '/home/renter/.ssh/authorized_keys';
const PLATFORM_KEY = 'ssh-ed25519 AAAAC3NzaPLATFORMKEY j41-platform';
const RENTER_KEY = 'ssh-ed25519 AAAAC3NzaRENTEROWNKEY renter@laptop';
function fakeJailDocker() {
  const tar = require('tar-stream');
  const files = new Map();
  const container = {
    id: 'ctr-jail',
    files,
    async putArchive(stream, opts) {
      const extract = tar.extract();
      await new Promise((resolve, reject) => {
        extract.on('entry', (hdr, body, next) => {
          const chunks = [];
          body.on('data', (c) => chunks.push(c));
          body.on('end', () => {
            files.set(path.posix.join(opts.path, hdr.name), { type: hdr.type, body: Buffer.concat(chunks).toString('utf8'), mode: hdr.mode, uid: hdr.uid, linkname: hdr.linkname });
            next();
          });
        });
        extract.on('finish', resolve);
        extract.on('error', reject);
        stream.pipe(extract);
      });
    },
    async getArchive(opts) {
      const f = files.get(opts.path);
      if (!f) {
        const e = new Error(`(HTTP code 404) no such container - Could not find the file ${opts.path} in container ctr-jail`);
        e.statusCode = 404;
        throw e;
      }
      const pack = tar.pack();
      if (f.type === 'symlink') pack.entry({ name: path.posix.basename(opts.path), type: 'symlink', linkname: f.linkname });
      else pack.entry({ name: path.posix.basename(opts.path), type: 'file', mode: f.mode || 0o600, uid: 1000, gid: 1000 }, f.body);
      pack.finalize();
      return pack;
    },
    async exec() { return { async start() {} }; },
    // Task 4c: a hold pauses the jail and its lift unpauses it (dockerode pause / unpause / inspect).
    paused: false,
    async pause() { container.paused = true; },
    async unpause() { container.paused = false; },
    async inspect() { return { State: { Running: true, Paused: container.paused } }; },
  };
  return { container, files, getContainer: () => container };
}
function jailCfg(docker) {
  return { ssh_hostname: 'gpu.example.com', ssh_tunnel_port: 2222, device_index: 0, memory_mb: 8192, disk_gb: 40, docker, __probeSsh: async () => true, __nvidiaFiles: [], __nvidiaDevices: [], __apparmorParser: () => {} };
}
// A harness whose rental runs on the real compute-supply controller and the real HomeGpuProvider.
function realJailHarness() {
  const { createSupplyController } = require('../src/compute-supply.js');
  const { HomeGpuProvider } = require('../src/providers/home-gpu');
  const h = harness({ kind: 'gpu-rental' });
  h.be.db.status = 'delivered';
  const docker = fakeJailDocker();
  const cfg = { compute: { providers: { home: jailCfg(docker) } } };
  const ctrl = createSupplyController({ cfg, agentConfigs: new Map() });
  const leaseId = `home:f5-${h.jobId}`;
  ctrl._injectBoundLease({ id: leaseId, provider: 'home-gpu', providerName: 'home', state: 'ready', jobId: h.jobId, boundAgentId: h.agentInfo.id, expiresAt: Date.now() + 3_600_000, usdPerHour: 0, meta: { containerId: 'ctr-jail', publicKey: PLATFORM_KEY } }, new HomeGpuProvider(cfg.compute.providers.home), h.agentInfo.id);
  h.state.computeSupply = ctrl;
  h.state.active.get(h.jobId).leaseId = leaseId;
  // delivered: the platform key is in the jail, and the renter added their own
  docker.files.set(AK, { type: 'file', body: `${PLATFORM_KEY}\n${RENTER_KEY}\n`, mode: 0o600, uid: 1000 });
  return { h, docker, ctrl, cfg, leaseId };
}
const keysIn = (docker) => (docker.files.get(AK) || { body: '' }).body;

test('follow-up 5: a key the renter added survives hold → lift on home-gpu (and the hold really empties the file)', async () => {
  const { h, docker, leaseId } = realJailHarness();
  const row = wire.hireRow(h.be);
  h.be.watch.push(row);
  const lines = await captureLogs(async () => {
    await deliverAll(h, wire.sweepLateHire(h.be, row));
    assert.equal(keysIn(docker).trim(), '', 'held: no key works');
    assert.ok(require('../src/config.js').loadLeases()[leaseId].savedAuthorizedKeys, 'saved on the lease, on disk');
    await deliverAll(h, wire.sweepMinedHire(h.be, row));
    await pollForJobs(h.state);
  });
  assert.equal(h.state.active.get(h.jobId).paymentHoldAt, null, 'lifted');
  assert.equal(keysIn(docker), `${PLATFORM_KEY}\n${RENTER_KEY}\n`, 'both keys back, exactly');
  assert.equal(docker.files.get(AK).mode, 0o600);
  assert.equal(require('../src/config.js').loadLeases()[leaseId].savedAuthorizedKeys, undefined, 'the copy is dropped once restored');
  assert.equal(lines.some((l) => l.includes('RENTEROWNKEY') || l.includes('PLATFORMKEY')), false, 'key contents never logged');
});

test('follow-up 5: a key the renter added survives hold → dispatcher restart (re-suspend) → lift', async () => {
  const { h, docker, cfg, leaseId } = realJailHarness();
  const row = wire.hireRow(h.be);
  h.be.watch.push(row);
  await deliverAll(h, wire.sweepLateHire(h.be, row));
  // the process restarts: a new controller from leases.json; adopt re-suspends the held lease
  const { createSupplyController } = require('../src/compute-supply.js');
  const ctrl2 = createSupplyController({ cfg, agentConfigs: new Map() });
  await ctrl2.releaseOrphansOnBoot(() => true);
  h.state.computeSupply = ctrl2;
  await captureLogs(() => restart(h));
  assert.ok(h.state.active.get(h.jobId).paymentHoldAt, 'still held');
  assert.equal(keysIn(docker).trim(), '');
  assert.ok(ctrl2.getLeases().find((l) => l.id === leaseId).savedAuthorizedKeys, 're-suspending an empty file keeps the saved copy');
  await deliverAll(h, wire.sweepMinedHire(h.be, row));
  await pollForJobs(h.state);
  assert.equal(keysIn(docker), `${PLATFORM_KEY}\n${RENTER_KEY}\n`);
});

test('follow-up 5: with nothing saved (no file, a symlink, an oversized file), the lift writes the delivered key; the hold still empties the file; nothing is logged in clear', async () => {
  const { HomeGpuProvider } = require('../src/providers/home-gpu');
  for (const kind of ['missing', 'symlink', 'huge']) {
    const docker = fakeJailDocker();
    const p = new HomeGpuProvider(jailCfg(docker));
    const lease = { id: 'l', meta: { containerId: 'ctr-jail', publicKey: PLATFORM_KEY } };
    if (kind === 'symlink') docker.files.set(AK, { type: 'symlink', linkname: '/etc/shadow' });
    if (kind === 'huge') docker.files.set(AK, { type: 'file', body: `${RENTER_KEY}\n`.repeat(3000), mode: 0o600 });
    const lines = await captureLogs(async () => {
      const out = await p.suspendAccess(lease);
      assert.equal(out && out.savedAuthorizedKeys, null, kind);
    });
    assert.equal(keysIn(docker).trim(), '', `${kind}: emptied`);
    assert.equal(lines.some((l) => l.includes('RENTEROWNKEY')), false);
    await p.restoreAccess(lease);
    assert.equal(keysIn(docker), `${PLATFORM_KEY}\n`, `${kind}: the delivered key`);
  }
  // saved content is written back as it was
  const docker = fakeJailDocker();
  const p = new HomeGpuProvider(jailCfg(docker));
  docker.files.set(AK, { type: 'file', body: `${RENTER_KEY}\n`, mode: 0o600 });
  const out = await p.suspendAccess({ id: 'l', meta: { containerId: 'ctr-jail', publicKey: PLATFORM_KEY } });
  assert.equal(out.savedAuthorizedKeys, `${RENTER_KEY}\n`, 'a renter who rotated off the platform key');
  await p.restoreAccess({ id: 'l', meta: { containerId: 'ctr-jail', publicKey: PLATFORM_KEY }, savedAuthorizedKeys: out.savedAuthorizedKeys });
  assert.equal(keysIn(docker), `${RENTER_KEY}\n`, 'is not handed the platform key back');
  assert.equal(docker.files.get(AK).uid, 1000);
  // a blank saved copy never writes an empty file. Task 4c fix round 1 (I1): with nothing saved, a
  // file that still holds keys is left as it is; an emptied one gets the delivered key.
  await p.restoreAccess({ id: 'l', meta: { containerId: 'ctr-jail', publicKey: PLATFORM_KEY }, savedAuthorizedKeys: ' \n' });
  assert.equal(keysIn(docker), `${RENTER_KEY}\n`);
  docker.files.set(AK, { type: 'file', body: '\n', mode: 0o600, uid: 1000 });
  await p.restoreAccess({ id: 'l', meta: { containerId: 'ctr-jail', publicKey: PLATFORM_KEY }, savedAuthorizedKeys: ' \n' });
  assert.equal(keysIn(docker), `${PLATFORM_KEY}\n`);
});

test('follow-up 5: the lease store keeps the saved copy until a restore succeeds; a fresh non-empty read replaces it, an empty one keeps it', async () => {
  const { createSupplyController } = require('../src/compute-supply.js');
  const { loadLeases } = require('../src/config.js');
  const ctrl = createSupplyController({ cfg: {}, agentConfigs: new Map() });
  const id = `home:f5s-${Date.now()}`;
  let next = `${RENTER_KEY}\n`;
  let failRestore = false;
  const restored = [];
  const provider = {
    async suspendAccess() { return { savedAuthorizedKeys: next }; },
    async restoreAccess(l) { if (failRestore) throw new Error('HOME_GPU_NO_CONTAINER'); restored.push(l.savedAuthorizedKeys); },
  };
  ctrl._injectBoundLease({ id, provider: 'home-gpu', state: 'ready', jobId: 'j-f5s', boundAgentId: 'a', expiresAt: Date.now() + 3_600_000, usdPerHour: 0, meta: {} }, provider, 'a');
  const lease = () => ctrl.getLeases().find((l) => l.id === id);
  await ctrl.suspendLeaseAccess(lease());
  assert.equal(loadLeases()[id].savedAuthorizedKeys, `${RENTER_KEY}\n`);
  next = '\n';
  await ctrl.suspendLeaseAccess(lease()); // re-suspend of an emptied file
  assert.equal(loadLeases()[id].savedAuthorizedKeys, `${RENTER_KEY}\n`, 'kept');
  failRestore = true;
  await assert.rejects(ctrl.restoreLeaseAccess(lease()));
  assert.equal(loadLeases()[id].savedAuthorizedKeys, `${RENTER_KEY}\n`, 'a failed restore keeps it');
  failRestore = false;
  await ctrl.restoreLeaseAccess({ id }); // a stale lease object: the store's copy is used
  assert.deepEqual(restored, [`${RENTER_KEY}\n`]);
  assert.equal(loadLeases()[id].savedAuthorizedKeys, undefined, 'dropped once restored');
  next = `${PLATFORM_KEY}\n${RENTER_KEY}\n`;
  await ctrl.suspendLeaseAccess(lease());
  next = `${RENTER_KEY}\n`;
  await ctrl.suspendLeaseAccess(lease());
  assert.equal(loadLeases()[id].savedAuthorizedKeys, `${RENTER_KEY}\n`, 'a fresh non-empty read wins');
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Fix round 3, C1: the authorized_keys read runs BEFORE the revoke and the file is the renter's.
// Saving is best-effort; revoking is mandatory and bounded. The read is dropped at a tar header
// over the cap (or not a regular file), cut off by a hard timeout, and ends as "nothing saved"
// on a stream error or an early close (never an uncaught exception). In every outcome the file is
// emptied and the renter's sessions ended. Fakes are the reviewer's probe shapes
// (/tmp/t4b-rev/probe-{slow,srcclose,srcerr}.js): raw tar blocks from tar-stream's own encoder.
// ─────────────────────────────────────────────────────────────────────────────────────────────
const tarHeaders = require('tar-stream/headers.js');
const { Readable } = require('stream');
const tarBlock = (o) => tarHeaders.encode({ mode: 0o600, uid: 1000, gid: 1000, mtime: new Date(), uname: '', gname: '', ...o });
const pad512 = (b) => Buffer.concat([b, Buffer.alloc((512 - (b.length % 512)) % 512)]);
// A size over the ustar field's 8 GiB, as Docker's Go tar writer sends it: a PAX record.
function paxSized(size) {
  const body = tarHeaders.encodePax({ pax: { size: String(size) } });
  return Buffer.concat([tarBlock({ name: 'PaxHeaders.0/authorized_keys', type: 'pax-header', size: body.length }), pad512(body), tarBlock({ name: 'authorized_keys', type: 'file', size: 0 })]);
}
function hostileJail(archive, { timeoutMs } = {}) {
  const ev = [];
  const t0 = Date.now();
  let last = null;
  const container = {
    async getArchive() { ev.push(['getArchive', Date.now() - t0]); last = archive(); return last; },
    async putArchive(stream) {
      const chunks = [];
      for await (const c of stream) chunks.push(c);
      ev.push(['putArchive', Date.now() - t0, Buffer.concat(chunks).length]);
    },
    async exec() { return { async start() { ev.push(['pkill', Date.now() - t0]); } }; },
  };
  const { HomeGpuProvider } = require('../src/providers/home-gpu');
  const cfg = { docker: { getContainer: () => container } };
  if (timeoutMs != null) cfg.authorized_keys_read_timeout_ms = timeoutMs;
  return { p: new HomeGpuProvider(cfg), ev, stream: () => last, names: () => ev.map((e) => e[0]) };
}
const slowBody = (head, chunkMs = 50) => {
  let sent = false;
  return new Readable({ read() { if (!sent) { sent = true; this.push(head); return; } setTimeout(() => { try { this.push(Buffer.alloc(1 << 20)); } catch { /* destroyed */ } }, chunkMs); } });
};
const LEASE = { id: 'l', meta: { containerId: 'c1', publicKey: PLATFORM_KEY } };

test('C1: an oversized authorized_keys (200 MiB header, or a sparse 1 PiB file in a PAX header) with a slow body is dropped at its header: emptied and sessions ended at once', async () => {
  for (const [label, head] of [['200 MiB', tarBlock({ name: 'authorized_keys', type: 'file', size: 200 * 1024 * 1024 })], ['1 PiB (PAX)', paxSized(2 ** 50)]]) {
    const j = hostileJail(() => slowBody(head, 1500)); // only the header can make this fast
    const t = Date.now();
    const out = await captureLogs(async () => { assert.equal((await j.p.suspendAccess(LEASE)).savedAuthorizedKeys, null, label); });
    assert.ok(Date.now() - t < 1000, `${label}: revoked in ${Date.now() - t} ms`);
    assert.deepEqual(j.names(), ['getArchive', 'putArchive', 'pkill'], label);
    assert.equal(j.ev[1][2] > 0, true, 'the emptied file was written');
    assert.equal(j.stream().destroyed, true, `${label}: the archive stream is dropped`);
    assert.ok(out.some((l) => /over the/.test(l)), out.join('\n'));
  }
});

test('C1: an archive stream that closes mid-body, or errors mid-body, ends as "nothing saved" — no uncaught exception — and the file is still emptied', async () => {
  const uncaught = [];
  const onUncaught = (e) => uncaught.push(e);
  process.on('uncaughtException', onUncaught);
  try {
    for (const how of ['close', 'error']) {
      const head = tarBlock({ name: 'authorized_keys', type: 'file', size: 4096 });
      const j = hostileJail(() => {
        let n = 0;
        return new Readable({ read() { if (n++ === 0) { this.push(head); this.push(Buffer.alloc(100)); return; } setTimeout(() => (how === 'error' ? this.destroy(new Error('aborted')) : this.destroy()), 20); } });
      });
      const r = await Promise.race([captureLogs(() => j.p.suspendAccess(LEASE)).then(() => 'resolved'), new Promise((res) => setTimeout(() => res('pending'), 2000))]);
      assert.equal(r, 'resolved', how);
      assert.deepEqual(j.names(), ['getArchive', 'putArchive', 'pkill'], how);
    }
    await new Promise((res) => setTimeout(res, 50));
  } finally {
    process.removeListener('uncaughtException', onUncaught);
  }
  assert.deepEqual(uncaught.map((e) => e.message), []);
});

test('C1: a stalled archive (a small header and then nothing), or a getArchive that never answers, is cut off by the hard timeout; the file is emptied and the stream destroyed', async () => {
  const head = tarBlock({ name: 'authorized_keys', type: 'file', size: 100 });
  const stall = hostileJail(() => { let sent = false; return new Readable({ read() { if (!sent) { sent = true; this.push(head); } } }); }, { timeoutMs: 150 });
  const t = Date.now();
  const lines = await captureLogs(() => stall.p.suspendAccess(LEASE));
  assert.ok(Date.now() - t < 1000, `${Date.now() - t} ms`);
  assert.deepEqual(stall.names(), ['getArchive', 'putArchive', 'pkill']);
  assert.equal(stall.stream().destroyed, true);
  assert.ok(lines.some((l) => /timed out/.test(l)), lines.join('\n'));
  const never = hostileJail(() => null, { timeoutMs: 150 });
  never.p.docker.getContainer().getArchive = () => new Promise(() => {});
  const t2 = Date.now();
  await captureLogs(() => never.p.suspendAccess(LEASE));
  assert.ok(Date.now() - t2 < 1000);
  assert.deepEqual(never.ev.map((e) => e[0]), ['putArchive', 'pkill']);
  // the default bound is a few seconds, not unbounded
  const { AUTHORIZED_KEYS_READ_TIMEOUT_MS } = require('../src/providers/home-gpu');
  assert.ok(AUTHORIZED_KEYS_READ_TIMEOUT_MS > 0 && AUTHORIZED_KEYS_READ_TIMEOUT_MS <= 5000, String(AUTHORIZED_KEYS_READ_TIMEOUT_MS));
});

test('C1: a hold, a dispatcher restart (adopt re-suspends) and the lift all complete with a hostile authorized_keys in the jail; the lift gives the delivered key', async () => {
  const { h, docker, cfg } = realJailHarness();
  for (const c of [cfg.compute.providers.home]) c.authorized_keys_read_timeout_ms = 150;
  const bound = h.state.computeSupply.getLeases()[0];
  // the injected provider instance too
  const hostile = () => { let sent = false; const head = tarBlock({ name: 'authorized_keys', type: 'file', size: 100 }); return new Readable({ read() { if (!sent) { sent = true; this.push(head); } } }); };
  docker.container.getArchive = async () => hostile();
  void bound;
  const row = wire.hireRow(h.be);
  h.be.watch.push(row);
  const t = Date.now();
  await captureLogs(async () => {
    await deliverAll(h, wire.sweepLateHire(h.be, row));
    assert.equal(keysIn(docker).trim(), '', 'held: emptied despite the stalled read');
    const { createSupplyController } = require('../src/compute-supply.js');
    const ctrl2 = createSupplyController({ cfg, agentConfigs: new Map() });
    await ctrl2.releaseOrphansOnBoot(() => true);
    h.state.computeSupply = ctrl2;
    await restart(h);
    assert.ok(h.state.active.get(h.jobId).paymentHoldAt);
    await deliverAll(h, wire.sweepMinedHire(h.be, row));
    await pollForJobs(h.state);
  });
  assert.ok(Date.now() - t < 5000, `${Date.now() - t} ms`);
  assert.equal(h.state.active.get(h.jobId).paymentHoldAt, null);
  assert.equal(keysIn(docker), `${PLATFORM_KEY}\n`);
});

// Fix round 3, M1 (probe-race.js shape): a hold that starts while a restore is in flight saves
// the restored file; the restore returning afterwards must not delete that copy.
test('M1 (round 3): a restore that returns after a new hold started keeps the copy that hold saved', async () => {
  const { createSupplyController } = require('../src/compute-supply.js');
  let file = '';
  let releaseRestore;
  const provider = {
    async suspendAccess() { const c = file; file = ''; return { savedAuthorizedKeys: c }; },
    async restoreAccess(l) { file = l.savedAuthorizedKeys || 'PLATFORM\n'; await new Promise((r) => { releaseRestore = r; }); },
  };
  const ctrl = createSupplyController({ cfg: { compute: {} }, agentConfigs: new Map() });
  const id = `L-r3m1-${Date.now()}`;
  ctrl._injectBoundLease({ id, jobId: 'J-r3m1', state: 'ready', expiresAt: Date.now() + 3600e3, accessRestorePending: true, savedAuthorizedKeys: `${RENTER_KEY}\n${PLATFORM_KEY}\n` }, provider, 'a1');
  const lease = () => ctrl.getLeases().find((l) => l.id === id);
  const restoring = ctrl.restoreLeaseAccess(lease());
  await new Promise((r) => setImmediate(r));
  ctrl.setLeasePaymentHold(id, Date.now(), { paymentHoldAccessRevoked: true }); // a late webhook: held
  await ctrl.suspendLeaseAccess(lease()); // reads the restored file, saves it
  releaseRestore();
  await restoring;
  assert.equal(lease().savedAuthorizedKeys, `${RENTER_KEY}\n${PLATFORM_KEY}\n`, 'kept for this hold\'s lift');
  assert.equal(require('../src/config.js').loadLeases()[id].savedAuthorizedKeys, `${RENTER_KEY}\n${PLATFORM_KEY}\n`);
  // not held: dropped as before
  ctrl.setLeasePaymentHold(id, null);
  const again = ctrl.restoreLeaseAccess(lease());
  await new Promise((r) => setImmediate(r));
  releaseRestore();
  await again;
  assert.equal(lease().savedAuthorizedKeys, undefined);
});

// Fix round 3, M2: the saved authorized_keys copy is only for a lift. A released lease (or one
// whose release failed and is pending) drops it — in memory and in leases.json — and the control
// API's /v1/leases never returns it.
test('M2 (round 3): releasing a lease drops the saved authorized_keys copy (released and release-pending); /v1/leases never returns it', async () => {
  const supply = require('../src/compute-supply.js');
  const { loadLeases } = require('../src/config.js');
  for (const outcome of ['released', 'release-pending']) {
    const ctrl = supply.createSupplyController({ cfg: {}, agentConfigs: new Map() });
    const id = `home:r3m2-${outcome}-${Date.now()}`;
    const provider = { async release() { if (outcome === 'release-pending') throw new Error('docker down'); } };
    ctrl._injectBoundLease({ id, provider: 'home-gpu', state: 'ready', jobId: `j-${outcome}`, boundAgentId: 'a', expiresAt: Date.now() + 3600e3, usdPerHour: 0, meta: {}, savedAuthorizedKeys: `${RENTER_KEY}\n` }, provider, 'a');
    await ctrl.releaseLease(ctrl.getLeases().find((l) => l.id === id));
    const l = ctrl.getLeases().find((x) => x.id === id);
    assert.equal(l.state, outcome);
    assert.equal('savedAuthorizedKeys' in l, false, `${outcome}: dropped in memory`);
    assert.equal('savedAuthorizedKeys' in (loadLeases()[id] || {}), false, `${outcome}: dropped on disk`);
  }
  // the control API strips it from a live lease too
  const ctrl = supply.createSupplyController({ cfg: {}, agentConfigs: new Map() });
  ctrl._injectBoundLease({ id: 'home:r3m2-live', provider: 'home-gpu', state: 'ready', jobId: 'j-live', boundAgentId: 'a', expiresAt: Date.now() + 3600e3, usdPerHour: 0, meta: {}, paymentHoldAt: Date.now(), savedAuthorizedKeys: `${RENTER_KEY}\n` }, {}, 'a');
  const orig = supply.getCurrentController;
  supply.getCurrentController = () => ctrl;
  const { startControlApi } = require('../src/control-api');
  const handle = startControlApi({}, {}, { port: 0 });
  await new Promise((res) => handle.server.on('listening', res));
  try {
    const r = await fetch(`http://127.0.0.1:${handle.server.address().port}/v1/leases`, { headers: { authorization: `Bearer ${handle.token}` } });
    const text = await r.text();
    assert.equal(r.status, 200);
    assert.equal(text.includes('RENTEROWNKEY'), false, text);
    assert.equal(text.includes('savedAuthorizedKeys'), false);
    assert.equal(JSON.parse(text).leases[0].id, 'home:r3m2-live', 'the lease itself is still listed');
  } finally {
    handle.server.close();
    supply.getCurrentController = orig;
  }
});

test('M2 (round 3): a lease whose release fails at boot becomes release-pending without the saved authorized_keys copy', async () => {
  const supply = require('../src/compute-supply.js');
  const { loadLeases, persistLeases } = require('../src/config.js');
  const docker = fakeJailDocker();
  docker.container.remove = async () => { const e = new Error('daemon busy'); e.statusCode = 500; throw e; };
  const cfg = { compute: { providers: { home: jailCfg(docker) } } };
  const id = `home:r3m2-boot-${Date.now()}`;
  const all = loadLeases();
  all[id] = { id, provider: 'home-gpu', providerName: 'home', state: 'ready', jobId: 'j-r3m2-boot', boundAgentId: 'a', expiresAt: Date.now() - 1000, usdPerHour: 0, meta: { containerId: 'ctr-jail' }, paymentHoldAt: Date.now() - 5000, savedAuthorizedKeys: `${RENTER_KEY}\n` };
  persistLeases(new Map(Object.entries(all)));
  const ctrl = supply.createSupplyController({ cfg, agentConfigs: new Map() });
  await ctrl.releaseOrphansOnBoot(() => false);
  const l = ctrl.getLeases().find((x) => x.id === id);
  assert.equal(l.state, 'release-pending');
  assert.equal('savedAuthorizedKeys' in l, false, 'dropped in memory');
  assert.equal('savedAuthorizedKeys' in (loadLeases()[id] || {}), false, 'dropped on disk');
});

// Fix round 3, M3: "nothing to restore" is the controller's own code for a provider with no
// access control, not a substring of the reason. home-gpu's real failure text
// ("HOME_GPU_NO_CONTAINER: cannot restore access") is a failure: the restore stays owed.
test('M3 (round 3): home-gpu failing to restore (HOME_GPU_NO_CONTAINER: cannot restore access) is a failure, not "nothing to restore"; a provider with no access control still is', async () => {
  const { h, docker } = realJailHarness();
  const row = wire.hireRow(h.be);
  h.be.watch.push(row);
  await captureLogs(() => deliverAll(h, wire.sweepLateHire(h.be, row)));
  assert.equal(keysIn(docker).trim(), '', 'held');
  const lease = h.state.computeSupply.getLeases()[0];
  lease.meta = {}; // the box lost the container id and the delivered key
  const lines = await captureLogs(() => deliverAll(h, wire.sweepMinedHire(h.be, row)));
  const a = h.state.active.get(h.jobId);
  assert.ok(a.restoreRetry, 'the restore is retried');
  assert.match(a.restoreError, /HOME_GPU_NO_CONTAINER/);
  assert.equal(h.state.computeSupply.getLeases()[0].accessRestorePending, true, 'still owed');
  assert.ok(lines.some((l) => /NOT restored/.test(l)), lines.join('\n'));
  // the real controller with a provider that has no access control: the code, not the text
  const { createSupplyController, NO_ACCESS_CONTROL } = require('../src/compute-supply.js');
  const ctrl = createSupplyController({ cfg: { compute: {} }, agentConfigs: new Map() });
  ctrl._injectBoundLease({ id: 'L-r3m3', jobId: 'J-r3m3', state: 'ready', expiresAt: Date.now() + 3600e3 }, {}, 'a');
  const r = await ctrl.restoreLeaseAccess(ctrl.getLeases().find((l) => l.id === 'L-r3m3'));
  assert.equal(r.ok, false);
  assert.equal(typeof NO_ACCESS_CONTROL, 'string');
  assert.equal(r.code, NO_ACCESS_CONTROL);
});

// Fix round 3, N1: a hold that starts during the lift's restore ({held: true}) ends the lift
// there: no edge attach for a held rental. The edge comes back after that hold lifts.
test('N1 (round 3): a hold that starts during the lift\'s restore stops the lift: no edge attach, the lift reports nothing resumed; the edge returns after the next lift', async () => {
  const h = edgeHarness();
  h.edgeDown = false;
  await captureLogs(() => restart(h));
  const a = h.state.active.get(h.jobId);
  assert.ok(a.edge, 'edge up');
  await captureLogs(() => rw.holdRentalForPayment(h.state, h.jobId, Date.now(), { kind: 'hire' }));
  assert.equal(a.paymentHoldEdge, true);
  h.leases.set(h.lease.id, { ...h.leases.get(h.lease.id), accessRestorePending: true }); // a restore owed from earlier
  h.state.computeSupply.restoreLeaseAccess = async (l) => {
    h.access.push(['restore', l.id]);
    await rw.holdRentalForPayment(h.state, h.jobId, Date.now(), { kind: 'hire' }); // a late signal meanwhile
    return { ok: true };
  };
  const attaches = h.attaches.length;
  let ok;
  await captureLogs(async () => { ok = await rw.releaseRentalPaymentHold(h.state, h.jobId, { client: client(h), signMessage: () => 's', attachEdge: h.state._paymentDeps.attachEdge }); });
  assert.equal(h.attaches.length, attaches, 'no attach for a held rental');
  assert.ok(a.paymentHoldAt);
  assert.equal(a.edge == null, true);
  assert.equal(ok, false, 'not reported as resumed');
  // the next lift brings the edge back
  h.state.computeSupply.restoreLeaseAccess = async (l) => { h.access.push(['restore', l.id]); return { ok: true }; };
  await captureLogs(() => rw.releaseRentalPaymentHold(h.state, h.jobId, { client: client(h), signMessage: () => 's', attachEdge: h.state._paymentDeps.attachEdge }));
  if (!a.edge) { due(h); await captureLogs(() => rw.retryRentalEdge(h.state, h.jobId, { client: client(h), signMessage: () => 's', attachEdge: h.state._paymentDeps.attachEdge })); }
  assert.ok(a.edge && a.edge.host === 'edge.example');
});

// Fix round 3, P1: webhooks are live before adopt. A hold that a webhook starts while the boot
// re-grant (an interrupted lift's owed restore) is in flight is kept: the restore is revoked
// again, the hold is never cleared, the restore stays owed, and no edge is attached.
test('P1 (round 3): a webhook hold during the boot re-grant is kept (not cleared), its access revoked again after the restore, the restore still owed, no edge attached', async () => {
  const h = edgeHarness();
  h.edgeDown = false;
  const row = wire.hireRow(h.be);
  h.be.watch.push(row);
  h.leases.set(h.lease.id, { ...h.leases.get(h.lease.id), paymentHoldAt: null, accessRestorePending: true }); // a lift died before its restore
  h.state.computeSupply.restoreLeaseAccess = async (l) => {
    h.access.push(['restore', l.id]);
    await deliverAll(h, wire.sweepLateHire(h.be, row)); // the late webhook, while the restore is in flight
    return { ok: true };
  };
  const attaches = h.attaches.length;
  const lines = await captureLogs(() => restart(h));
  const lease = h.leases.get(h.lease.id);
  assert.ok(lease.paymentHoldAt, `the hold is kept on the lease: ${lines.join('\n')}`);
  assert.ok(h.state.active.get(h.jobId).paymentHoldAt, 'and on the rental');
  assert.equal(lease.accessRestorePending, true, 'the restore is still owed for the lift');
  assert.equal(h.access.at(-1)[0], 'suspend', 'revoked again after the restore landed');
  assert.ok(h.access.findIndex((x) => x[0] === 'restore') < h.access.length - 1);
  assert.equal(h.attaches.length, attaches, 'no edge attached for a held rental');
  assert.equal(lines.some((l) => /re-granted after restart/.test(l)), false, lines.join('\n'));
  // the lift restores and the edge comes back
  h.state.computeSupply.restoreLeaseAccess = async (l) => { h.access.push(['restore', l.id]); return { ok: true }; };
  await captureLogs(async () => { await deliverAll(h, wire.sweepMinedHire(h.be, row)); await pollForJobs(h.state); });
  assert.equal(h.leases.get(h.lease.id).paymentHoldAt, null);
  assert.equal(h.leases.get(h.lease.id).accessRestorePending, false);
  const a = h.state.active.get(h.jobId);
  if (!a.edge && a.edgeRetry) { due(h); await captureLogs(() => pollForJobs(h.state)); }
  assert.ok(a.edge, 'edge back after the lift');
});

