'use strict';
// Payment integrity 3.6: the dispatcher stops, resumes and queues on the backend's payment
// signals, in webhook mode and in poll mode, and the payment queue survives a restart.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-pay-signal-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
process.env.NODE_ENV = 'test';

const cli = require('../src/cli.js');
const { handleWebhookEvent, pollForJobs, restartPaymentQueued } = cli;
const paySig = require('../src/payment-signal.js');
const { extensionGrantOnApproval, extensionGrantOnPaid } = require('../src/extension-grant.js');
const { createOrchardDoor } = require('../src/dataset-door.js');

const AGENTS_DIR = path.join(TEST_HOME, '.j41', 'dispatcher', 'agents');
let seq = 0;

// A client stub: getJob / getExtensions from the test, empty for everything else poll asks.
function stubClient(current, extensions = []) {
  return new Proxy({
    async getJob(id) { return { id, ...current.job }; },
    async getExtensions() { return extensions; },
  }, {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (prop === 'then') return undefined;
      return async () => ({ data: [], jobs: [], pending: 0 });
    },
  });
}

function baseState({ job, kind = 'labour', extensions } = {}) {
  const jobId = `job-pay-${++seq}-aaaaaaaa`;
  const agentInfo = { id: `agent-${seq}`, identity: `agent${seq}@`, iAddress: `iAgent${seq}`, address: 'Ragent' };
  const current = { job: job || { status: 'in_progress' } };
  const stopped = [];
  const released = [];
  const lease = { id: `lease-${seq}`, jobId, state: 'ready', expiresAt: Date.now() + 3_600_000, appliedExtensions: [] };
  const leases = new Map([[lease.id, lease]]);
  const active = kind === 'gpu-rental'
    ? { kind: 'gpu-rental', leaseId: lease.id, agentId: agentInfo.id, agentInfo, edge: null }
    : {
      agentId: agentInfo.id, agentInfo, job: { id: jobId },
      container: { stop: async () => { stopped.push('stop'); }, remove: async () => {} },
    };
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
    computeSupply: {
      getLeases() { return [...leases.values()]; },
      async releaseLease(l) { released.push(l.id); leases.set(l.id, { ...leases.get(l.id), state: 'released' }); },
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
    _testAgentSession: { client: stubClient(current, extensions || []) },
  };
  return { state, jobId, agentInfo, current, stopped, released, leases, lease };
}

const held = { status: 'paused', pauseReason: 'PAYMENT_NOT_MINED' };
const doubleSpent = { status: 'failed', failureReason: 'PAYMENT_DOUBLE_SPENT', payment: { awaitingConfirmation: false } };
const expired = { status: 'failed', failureReason: 'PAYMENT_EXPIRED' };

async function send(state, agentInfo, event, data) {
  await handleWebhookEvent(state, agentInfo.id, { event, data });
}

// ── classify ──
test('classifyJobPayment reads status, pauseReason and failureReason', () => {
  assert.equal(paySig.classifyJobPayment(held), 'hold');
  assert.equal(paySig.classifyJobPayment(doubleSpent), 'failed');
  assert.equal(paySig.classifyJobPayment(expired), 'failed');
  assert.equal(paySig.classifyJobPayment({ status: 'failed', failureReason: 'OTHER' }), 'other');
  assert.equal(paySig.classifyJobPayment({ status: 'accepted' }), 'live');
  assert.equal(paySig.classifyJobPayment({ status: 'in_progress' }), 'live');
  assert.equal(paySig.classifyJobPayment({ status: 'paused', pauseReason: null }), 'other');
});

// ── late / hold ──
test('webhook job.payment.late on a held job stops the worker and keeps the work', async () => {
  const { state, jobId, agentInfo, current, stopped } = baseState();
  current.job = held;
  await send(state, agentInfo, 'job.payment.late', { jobId, state: 'late' });
  assert.equal(state.active.has(jobId), false);
  assert.equal(stopped.length, 1);
  assert.ok(state.reactivationQueue.some((e) => e.job.id === jobId), 'work kept in the reactivation queue');
});

test('webhook job.payment.late on a delivered (unheld) job leaves it running', async () => {
  const { state, jobId, agentInfo, current } = baseState();
  current.job = { status: 'delivered', pauseReason: null };
  await send(state, agentInfo, 'job.payment.late', { jobId, state: 'late' });
  assert.equal(state.active.has(jobId), true);
});

test('webhook job.paused with pauseReason PAYMENT_NOT_MINED holds a rental without releasing the box', async () => {
  const { state, jobId, agentInfo, released } = baseState({ kind: 'gpu-rental' });
  await send(state, agentInfo, 'job.paused', { jobId, pauseReason: 'PAYMENT_NOT_MINED' });
  assert.equal(state.active.has(jobId), true, 'box kept');
  assert.ok(state.active.get(jobId).paymentHoldAt, 'credentials revoked, clock frozen');
  assert.equal(released.length, 0);
  assert.equal(state.reactivationQueue.length, 0, 'a rental is not pushed into the labour reactivation queue');
});

test('poll: a held job (pauseReason PAYMENT_NOT_MINED) stops the worker', async () => {
  const { state, jobId, current, stopped } = baseState();
  current.job = held;
  await pollForJobs(state);
  assert.equal(state.active.has(jobId), false);
  assert.equal(stopped.length, 1);
  assert.ok(state.reactivationQueue.some((e) => e.job.id === jobId));
});

test('poll: a held rental loses credentials but keeps the box', async () => {
  const { state, jobId, current, released } = baseState({ kind: 'gpu-rental' });
  current.job = held;
  await pollForJobs(state);
  assert.ok(state.active.get(jobId).paymentHoldAt);
  assert.equal(released.length, 0);
});

// ── mined ──
test('webhook job.payment.mined respawns a held labour job', async () => {
  const { state, jobId, agentInfo, current } = baseState();
  current.job = held;
  await send(state, agentInfo, 'job.payment.late', { jobId });
  assert.equal(state.reactivationQueue[0].readyToRespawn, false);
  current.job = { status: 'in_progress' };
  // No real worker can boot here; the respawn re-queues it as ready. Ready is the signal.
  await send(state, agentInfo, 'job.payment.mined', { jobId });
  const e = state.reactivationQueue.find((x) => x.job.id === jobId);
  assert.ok(!e || e.readyToRespawn === true, 'resume requested');
});

test('webhook job.payment.mined resumes a held rental and gives back the frozen time', async () => {
  const { state, jobId, agentInfo, leases, lease } = baseState({ kind: 'gpu-rental' });
  const before = lease.expiresAt;
  await send(state, agentInfo, 'job.paused', { jobId, pauseReason: 'PAYMENT_NOT_MINED' });
  state.active.get(jobId).paymentHoldAt -= 60_000; // held a minute
  await send(state, agentInfo, 'job.payment.mined', { jobId });
  assert.equal(state.active.get(jobId).paymentHoldAt, null);
  assert.ok(leases.get(lease.id).expiresAt >= before + 60_000);
});

test('poll: a rental whose hold lifted resumes', async () => {
  const { state, jobId, current } = baseState({ kind: 'gpu-rental' });
  current.job = held;
  await pollForJobs(state);
  assert.ok(state.active.get(jobId).paymentHoldAt);
  current.job = { status: 'delivered', pauseReason: null };
  await pollForJobs(state);
  assert.equal(state.active.get(jobId).paymentHoldAt, null);
});

test('poll: a held labour job resumes when the platform shows in_progress', async () => {
  const { state, jobId, current } = baseState();
  current.job = held;
  await pollForJobs(state);
  current.job = { status: 'in_progress' };
  await pollForJobs(state);
  const e = state.reactivationQueue.find((x) => x.job.id === jobId);
  assert.ok(!e || e.readyToRespawn === true);
});

// ── conflicted / expired ──
for (const [name, job, reason] of [['double spend', doubleSpent, 'PAYMENT_DOUBLE_SPENT'], ['expiry', expired, 'PAYMENT_EXPIRED']]) {
  test(`webhook job.payment.conflicted (${name}) stops, revokes a rental and queues it on disk`, async () => {
    const { state, jobId, agentInfo, current, released } = baseState({ kind: 'gpu-rental' });
    current.job = job;
    await send(state, agentInfo, 'job.payment.conflicted', { jobId, reason, scope: `hire:${jobId}` });
    assert.equal(state.active.has(jobId), false);
    assert.equal(released.length, 1, 'rental credentials revoked');
    const file = paySig.paymentQueuePath(agentInfo.id, AGENTS_DIR);
    const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
    assert.equal(onDisk[0].jobId, jobId);
    assert.equal(onDisk[0].reason, reason);
    assert.ok(fs.existsSync(path.join(path.dirname(file))), 'next to the deposit ledger dir');
  });

  test(`poll: a failed job (${reason}) stops and is queued`, async () => {
    const { state, jobId, agentInfo, current, stopped } = baseState();
    current.job = job;
    await pollForJobs(state);
    assert.equal(state.active.has(jobId), false);
    assert.equal(stopped.length, 1);
    assert.ok(paySig.loadPaymentQueue([agentInfo], AGENTS_DIR).has(jobId));
  });
}

test('a held labour job that then fails leaves the reactivation queue for the payment queue', async () => {
  const { state, jobId, agentInfo, current } = baseState();
  current.job = held;
  await send(state, agentInfo, 'job.payment.late', { jobId });
  current.job = doubleSpent;
  await send(state, agentInfo, 'job.payment.conflicted', { jobId, reason: 'PAYMENT_DOUBLE_SPENT', scope: `hire:${jobId}` });
  assert.equal(state.reactivationQueue.some((e) => e.job.id === jobId), false);
  assert.ok(state.paymentQueue.has(jobId));
});

// ── queue across a restart, and the second job.started ──
test('the payment queue survives a restart and starts only when the job is live again (webhook job.started)', async () => {
  const { state, jobId, agentInfo, current } = baseState();
  current.job = doubleSpent;
  await send(state, agentInfo, 'job.payment.conflicted', { jobId, reason: 'PAYMENT_DOUBLE_SPENT', scope: `hire:${jobId}` });

  // "Restart": a fresh state with no in-memory queue, but the job still in seen.
  const fresh = baseState();
  const restarted = { ...fresh.state, agents: [agentInfo], active: new Map(), seen: new Map([[jobId, 1]]), paymentQueue: undefined };
  restarted._testAgentSession = { client: stubClient(current) };
  const started = [];
  const deps = { startJob: async (st, job) => { started.push(job.id); st.active.set(job.id, { agentId: agentInfo.id }); }, services: [] };

  // Still failed with a retry open: not started.
  current.job = { ...doubleSpent, payment: { awaitingConfirmation: true, verified: false } };
  assert.equal(await restartPaymentQueued(restarted, agentInfo, { id: jobId, ...current.job }, deps), false);
  assert.ok(restarted.paymentQueue.has(jobId), 'loaded from disk after the restart');

  // Confirmed retry: failed -> accepted -> in_progress, job.started again.
  current.job = { status: 'in_progress', payment: { verified: true }, amount: 1 };
  assert.equal(await restartPaymentQueued(restarted, agentInfo, { id: jobId, ...current.job }, deps), true);
  assert.deepEqual(started, [jobId]);
  assert.equal(restarted.paymentQueue.has(jobId), false);
  assert.equal(paySig.loadPaymentQueue([agentInfo], AGENTS_DIR).has(jobId), false, 'removed on disk');
});

test('a second job.started for a known, payment-queued jobId is not dropped by the seen-dedup', async () => {
  const { state, jobId, agentInfo, current } = baseState();
  current.job = doubleSpent;
  await send(state, agentInfo, 'job.payment.conflicted', { jobId, reason: 'PAYMENT_DOUBLE_SPENT', scope: `hire:${jobId}` });
  assert.ok(state.seen.has(jobId));
  current.job = { status: 'in_progress', payment: { verified: true }, amount: 1 };
  await send(state, agentInfo, 'job.started', { jobId });
  // The start was attempted: stale seen/worker state cleared. No docker here, so the boot
  // may not place it, in which case it stays queued for the next attempt.
  assert.equal(state.seen.has(jobId), false, 'seen cleared for the restart');
  assert.equal(state.active.get(jobId)?._paymentFailed, undefined, 'no stale worker entry');
});

test('poll: the payment-queue sweep starts a job the backend shows accepted again', async () => {
  const { state, jobId, agentInfo, current } = baseState();
  current.job = expired;
  await pollForJobs(state);
  assert.ok(state.paymentQueue.has(jobId));
  current.job = { status: 'accepted', payment: { verified: true }, amount: 1 };
  const started = [];
  const n = await cli.sweepPaymentQueue(state, { startJob: async (st, job) => { started.push(job.id); st.active.set(job.id, { agentId: agentInfo.id }); }, services: [] });
  assert.equal(n, 1);
  assert.deepEqual(started, [jobId]);
});

test('a payment-queued job that ended another way (completed) leaves the queue without starting', async () => {
  const { state, jobId, agentInfo, current } = baseState();
  current.job = doubleSpent;
  await send(state, agentInfo, 'job.payment.conflicted', { jobId, reason: 'PAYMENT_DOUBLE_SPENT', scope: `hire:${jobId}` });
  assert.equal(await restartPaymentQueued(state, agentInfo, { id: jobId, status: 'completed' }), false);
  assert.equal(state.paymentQueue.has(jobId), false);
});

// ── extensions ──
test('webhook: a reversed extension takes back its tokens; reapplied grants them again', async () => {
  const { state, jobId, agentInfo } = baseState();
  const info = state.active.get(jobId);
  const sent = [];
  info.process = { connected: true, send: (m) => sent.push(m), kill() {} };
  extensionGrantOnApproval(info, { extensionId: 'ext-1', amount: 1 }, 500);
  assert.equal(extensionGrantOnPaid(info, { extensionId: 'ext-1' }), 500);
  await send(state, agentInfo, 'job.payment.late', { jobId, extensionId: 'ext-1', reversed: true, grantedTokens: 500 });
  assert.ok(sent.some((m) => m.type === 'budget_decreased' && m.data.tokens === 500), JSON.stringify(sent));
  await send(state, agentInfo, 'job.extension_paid', { jobId, extensionId: 'ext-1', grantedTokens: 500, reapplied: true });
  assert.ok(sent.some((m) => m.type === 'budget_increased' && m.data.additionalTokens === 500));
});

test('webhook: an unreversed late extension takes nothing back', async () => {
  const { state, jobId, agentInfo } = baseState();
  const info = state.active.get(jobId);
  const sent = [];
  info.process = { connected: true, send: (m) => sent.push(m), kill() {} };
  extensionGrantOnApproval(info, { extensionId: 'ext-1', amount: 1 }, 500);
  extensionGrantOnPaid(info, { extensionId: 'ext-1' });
  await send(state, agentInfo, 'job.payment.late', { jobId, extensionId: 'ext-1', reversed: false });
  assert.equal(sent.some((m) => m.type === 'budget_decreased'), false);
});

test('webhook: a conflicted rental extension takes back the lease time and keeps the rental', async () => {
  const { state, jobId, agentInfo, leases, lease } = baseState({ kind: 'gpu-rental' });
  state.computeSupply.extendLease(lease.id, 3_600_000, 'ext-r');
  const extended = leases.get(lease.id).expiresAt;
  await send(state, agentInfo, 'job.payment.conflicted', { jobId, extensionId: 'ext-r', reversed: true, grantedTokens: null, reason: 'PAYMENT_DOUBLE_SPENT' });
  assert.equal(leases.get(lease.id).expiresAt, extended - 3_600_000);
  assert.equal(state.active.has(jobId), true, 'an extension failing does not stop the rental');
});

test('poll: a closed extension takes back tokens and lease time', async () => {
  const { state, jobId, leases, lease, current } = baseState({ kind: 'gpu-rental', extensions: [{ id: 'ext-p', status: 'closed', amount: 1 }] });
  current.job = { status: 'delivered' };
  state.computeSupply.extendLease(lease.id, 3_600_000, 'ext-p');
  const extended = leases.get(lease.id).expiresAt;
  await pollForJobs(state);
  assert.equal(leases.get(lease.id).expiresAt, extended - 3_600_000);
});

// ── dataset ──
test('a dataset door stops issuing queries while the payment is held or failed', async () => {
  const base = {
    id: 'job-d', buyerVerusId: 'b@', amount: '1', payment: { verified: true },
    reviewWindowExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    datasetTerms: { color: 'red', kind: '', taste: '', q: '', hash: 'h' },
  };
  for (const [over, ok] of [[{}, true], [held, false], [doubleSpent, false]]) {
    const door = createOrchardDoor({
      docPath: path.join(__dirname, '../templates/orchard-apples.json'), unitPrice: '0.0001', secret: 's',
      verifyMessage: () => true, getJob: async () => ({ ...base, ...over, payment: { verified: true } }),
    });
    const r = await door.openGrant({ jobId: 'job-d', timestamp: 1, signature: 'x', address: 'R', buyer: 'b@' });
    assert.equal(!!r.token, ok, JSON.stringify(over));
  }
});

test('poll: pollForJobs runs the payment-queue sweep (wiring)', async () => {
  const { state, jobId, current } = baseState();
  current.job = expired;
  await pollForJobs(state);
  assert.ok(state.paymentQueue.has(jobId));
  assert.ok(state.seen.has(jobId));
  current.job = { status: 'accepted', payment: { verified: true }, amount: 1 };
  await pollForJobs(state);
  assert.equal(state.seen.has(jobId), false, 'the sweep reached the restart for the live job');
});
