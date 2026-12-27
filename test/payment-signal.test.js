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
function stubClient(current, extensions = [], posted = []) {
  return new Proxy({
    async getJob(id) { if (current.fail) throw new Error('ECONNRESET'); return { id, ...current.job }; },
    async getExtensions() { return extensions; },
    async postRentalSecret(jobId, body) { posted.push({ jobId, body }); return { ok: true }; },
  }, {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (prop === 'then') return undefined;
      return async () => ({ data: [], jobs: [], pending: 0 });
    },
  });
}

function baseState({ job, kind = 'labour', extensions, edge = null } = {}) {
  const jobId = `job-pay-${++seq}-aaaaaaaa`;
  const agentInfo = { id: `agent-${seq}`, identity: `agent${seq}@`, iAddress: `iAgent${seq}`, address: 'Ragent' };
  const current = { job: job || { status: 'in_progress' } };
  const stopped = [];
  const released = [];
  const lease = { id: `lease-${seq}`, jobId, state: 'ready', expiresAt: Date.now() + 3_600_000, appliedExtensions: [] };
  const leases = new Map([[lease.id, lease]]);
  const posted = [];
  const access = [];
  const respawns = [];
  const starts = [];
  const attaches = [];
  const active = kind === 'gpu-rental'
    ? { kind: 'gpu-rental', leaseId: lease.id, agentId: agentInfo.id, agentInfo, edge }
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
    _paymentDeps: {
      respawnReadyResumes: async () => { respawns.push(jobId); return 0; },
      startJob: async (st, j) => { starts.push(j.id); st.active.set(j.id, { agentId: agentInfo.id, agentInfo }); },
      attachEdge: async (opts) => { attaches.push(opts.jobId); return { host: 'edge.example', port: 4022 }; },
      signMessage: () => 'sig',
      services: [],
    },
    computeSupply: {
      getLeases() { return [...leases.values()]; },
      setLeasePaymentHold(id, at, flags = {}) { const next = at == null ? { ...leases.get(id), paymentHoldAt: null, paymentHoldEdge: false, paymentHoldAccessRevoked: false, paymentHoldKind: null, paymentHoldExt: null } : { ...leases.get(id), paymentHoldAt: at, paymentHoldEdge: !!flags.paymentHoldEdge, paymentHoldAccessRevoked: !!flags.paymentHoldAccessRevoked, paymentHoldKind: flags.paymentHoldKind || null, paymentHoldExt: flags.paymentHoldExt || null }; leases.set(id, next); return next; },
      async suspendLeaseAccess(l) { access.push(['suspend', l.id]); return { ok: true }; },
      async restoreLeaseAccess(l) { access.push(['restore', l.id]); return { ok: true }; },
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
    _testAgentSession: { client: stubClient(current, extensions || [], posted) },
    paymentLook: require('./helpers/signed-hire').AS_PAID,
  };
  return { state, jobId, agentInfo, current, stopped, released, leases, lease, posted, access, respawns, starts, attaches };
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
  const { state, jobId, agentInfo, current, respawns } = baseState();
  current.job = held;
  await send(state, agentInfo, 'job.payment.late', { jobId });
  assert.equal(state.reactivationQueue[0].readyToRespawn, false);
  current.job = { status: 'in_progress' };
  await send(state, agentInfo, 'job.payment.mined', { jobId });
  assert.deepEqual(respawns, [jobId], 'respawnReadyResumes called');
  assert.equal(state.reactivationQueue.find((x) => x.job.id === jobId).readyToRespawn, true);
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
  const { state, jobId, current, respawns } = baseState();
  current.job = held;
  await pollForJobs(state);
  assert.equal(state.reactivationQueue.find((x) => x.job.id === jobId).readyToRespawn, false);
  current.job = { status: 'in_progress' };
  await pollForJobs(state);
  assert.deepEqual(respawns, [jobId], 'respawnReadyResumes called');
  assert.equal(state.reactivationQueue.find((x) => x.job.id === jobId).readyToRespawn, true);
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
    assert.ok(fs.existsSync(path.join(path.dirname(file))), 'in the agent folder');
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
  const { state, jobId, agentInfo, current, starts } = baseState();
  current.job = doubleSpent;
  await send(state, agentInfo, 'job.payment.conflicted', { jobId, reason: 'PAYMENT_DOUBLE_SPENT', scope: `hire:${jobId}` });
  assert.ok(state.seen.has(jobId));
  assert.equal(starts.length, 0);
  current.job = { status: 'in_progress', payment: { verified: true }, amount: 1 };
  await send(state, agentInfo, 'job.started', { jobId });
  assert.deepEqual(starts, [jobId], 'a start was attempted');
  assert.equal(state.seen.has(jobId), false, 'seen cleared for the restart');
  assert.equal(state.active.get(jobId)?._paymentFailed, undefined, 'no stale worker entry');
  assert.equal(state.paymentQueue.has(jobId), false, 'left the queue once placed');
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
  const { state, jobId, agentInfo } = baseState({ extensions: [{ id: 'ext-1', status: 'paid', amount: 1 }] });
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

test('poll: a reversed extension the platform shows paid again is re-granted, naming its extension (the reapplied webhook was lost)', async () => {
  const extensions = [{ id: 'ext-1', status: 'unpaid', amount: 1 }];
  const { state, jobId, agentInfo, current } = baseState({ extensions });
  current.job = { status: 'in_progress', payment: { verified: true } };
  const info = state.active.get(jobId);
  const sent = [];
  info.process = { connected: true, send: (m) => sent.push(m), kill() {} };
  extensionGrantOnApproval(info, { extensionId: 'ext-1', amount: 1 }, 500);
  assert.equal(extensionGrantOnPaid(info, { extensionId: 'ext-1' }), 500);
  await send(state, agentInfo, 'job.payment.late', { jobId, extensionId: 'ext-1', reversed: true, grantedTokens: 500 });
  assert.ok(sent.some((m) => m.type === 'budget_decreased' && m.data.tokens === 500), JSON.stringify(sent));
  extensions[0].status = 'paid';
  await pollForJobs(state);
  assert.deepEqual(sent.filter((m) => m.type === 'budget_increased').map((m) => m.data), [{ additionalTokens: 500, extensionId: 'ext-1' }]);
  await pollForJobs(state);
  assert.equal(sent.filter((m) => m.type === 'budget_increased').length, 1, 'once');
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
      verifyMessage: () => true, identityAddresses: async () => ['R'], getJob: async () => ({ ...base, ...over, payment: { verified: true } }),
    });
    const r = await door.openGrant({ jobId: 'job-d', timestamp: Math.floor(Date.now() / 1000), signature: 'x', address: 'R', buyer: 'b@' });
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


// ── fix round 1 ──
function fakeEdge() {
  const destroyed = [];
  const mk = (n) => ({ destroy() { destroyed.push(n); } });
  let watching = true;
  return { edge: { remote: mk('remote'), local: mk('local'), edgeSocket: mk('edgeSocket'), stopWatch() { watching = false; } }, destroyed, watching: () => watching };
}

test('edge rental: the hold destroys the sockets and keeps the secret; mined re-attaches and re-posts it (webhook)', async () => {
  const fe = fakeEdge();
  const { state, jobId, agentInfo, posted, attaches, leases, lease } = baseState({ kind: 'gpu-rental', edge: fe.edge });
  const config = require('../src/config.js');
  config.persistRentalSshSecret(jobId, { host: 'h', port: 22, user: 'renter', privateKey: 'PRIVKEY' });
  await send(state, agentInfo, 'job.paused', { jobId, pauseReason: 'PAYMENT_NOT_MINED' });
  assert.deepEqual(fe.destroyed.sort(), ['edgeSocket', 'local', 'remote']);
  assert.equal(fe.watching(), false, 'auto-reattach stopped');
  assert.ok(config.loadRentalSshSecret(jobId), 'secret kept at hold');
  assert.ok(leases.get(lease.id).paymentHoldAt, 'hold persisted on the lease');
  await send(state, agentInfo, 'job.payment.mined', { jobId });
  assert.deepEqual(attaches, [jobId], 'edge re-attached');
  assert.ok(state.active.get(jobId).edge, 'the new edge is kept on the job');
  assert.equal(posted.length, 1, 'secret re-posted');
  assert.equal(posted[0].body.ssh.privateKey, 'PRIVKEY');
  assert.equal(posted[0].body.ssh.host, 'edge.example');
  assert.equal(leases.get(lease.id).paymentHoldAt, null);
});

test('edge rental: poll lift re-attaches and re-posts the secret', async () => {
  const fe = fakeEdge();
  const { state, jobId, current, posted, attaches } = baseState({ kind: 'gpu-rental', edge: fe.edge });
  require('../src/config.js').persistRentalSshSecret(jobId, { host: 'h', port: 22, user: 'renter', privateKey: 'K' });
  current.job = held;
  await pollForJobs(state);
  current.job = { status: 'in_progress', pauseReason: null };
  await pollForJobs(state);
  assert.deepEqual(attaches, [jobId]);
  assert.equal(posted.length, 1);
});

test('poll lift fires only on live or delivered-unheld, not on failed/other', async () => {
  const { state, jobId, current, access } = baseState({ kind: 'gpu-rental' });
  current.job = held;
  await pollForJobs(state);
  current.job = { status: 'delivered', pauseReason: 'OTHER' }; // not live, not delivered-unheld
  await pollForJobs(state);
  assert.ok(state.active.get(jobId).paymentHoldAt, 'not lifted on an unrelated pause');
  assert.equal(access.filter((a) => a[0] === 'restore').length, 0);
});

test('direct rental (no edge): the hold revokes access on the box and the lift restores it', async () => {
  const { state, jobId, agentInfo, access, lease } = baseState({ kind: 'gpu-rental' });
  await send(state, agentInfo, 'job.paused', { jobId, pauseReason: 'PAYMENT_NOT_MINED' });
  assert.deepEqual(access, [['suspend', lease.id]]);
  await send(state, agentInfo, 'job.payment.mined', { jobId });
  assert.deepEqual(access, [['suspend', lease.id], ['restore', lease.id]]);
});

test('direct rental whose provider cannot revoke access is logged loudly', async () => {
  const { state, jobId, agentInfo } = baseState({ kind: 'gpu-rental' });
  state.computeSupply.suspendLeaseAccess = async () => ({ ok: false, reason: 'provider cannot revoke access' });
  const errs = [];
  const orig = console.error;
  console.error = (...a) => errs.push(a.join(' '));
  try {
    await send(state, agentInfo, 'job.paused', { jobId, pauseReason: 'PAYMENT_NOT_MINED' });
  } finally { console.error = orig; }
  assert.ok(errs.some((e) => /could NOT be revoked/.test(e)), errs.join('\n'));
});

test('a restart mid-hold re-adopts the rental held, without re-issuing access, and credits the span on lift', async () => {
  const { adoptLiveRentals } = require('../src/rental-worker.js');
  const { state, jobId, agentInfo, leases, lease, posted, attaches } = baseState({ kind: 'gpu-rental' });
  const heldAt = Date.now() - 120_000;
  leases.set(lease.id, { ...lease, boundAgentId: agentInfo.id, paymentHoldAt: heldAt, paymentHoldEdge: true });
  state.active = new Map(); // restart
  state.outboundSshV1 = true;
  const n = await adoptLiveRentals({ state, getSession: async () => state._testAgentSession, persist() {}, attachEdge: state._paymentDeps.attachEdge, signMessage: () => 's' });
  assert.equal(n, 1);
  assert.equal(state.active.get(jobId).paymentHoldAt, heldAt, 'hold restored from the lease');
  assert.equal(attaches.length, 0, 'no access re-issued while held');
  const before = leases.get(lease.id).expiresAt;
  await send(state, agentInfo, 'job.payment.mined', { jobId });
  assert.ok(leases.get(lease.id).expiresAt >= before + 120_000, 'held span credited');
  assert.equal(attaches.length, 1);
  assert.equal(posted.length, 1);
});

test('a corrupt payment queue file is moved aside, not silently overwritten', () => {
  const agent = { id: 'agent-corrupt' };
  const file = paySig.paymentQueuePath(agent.id, AGENTS_DIR);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, '{not json');
  const errs = [];
  const orig = console.error;
  console.error = (...a) => errs.push(a.join(' '));
  let q;
  try { q = paySig.loadPaymentQueue([agent], AGENTS_DIR); } finally { console.error = orig; }
  assert.equal(q.size, 0);
  const aside = fs.readdirSync(path.dirname(file)).filter((f) => f.startsWith('payment-queue.json.corrupt-'));
  assert.equal(aside.length, 1);
  assert.equal(fs.readFileSync(path.join(path.dirname(file), aside[0]), 'utf8'), '{not json');
  assert.ok(errs.some((e) => /PAYMENT QUEUE CORRUPT/.test(e)));
  paySig.enqueuePaymentFailure(q, { jobId: 'j-new', agentId: agent.id }, AGENTS_DIR);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8'))[0].jobId, 'j-new');
});

test('home-gpu provider suspendAccess empties authorized_keys and ends sessions; restoreAccess puts the key back', async () => {
  const { HomeGpuProvider } = require('../src/providers/home-gpu.js');
  const calls = [];
  const container = {
    async putArchive(stream, opts) {
      const chunks = []; for await (const c of stream) chunks.push(c);
      calls.push(['put', opts.path, Buffer.concat(chunks).toString('utf8').includes('ssh-ed25519 PUB')]);
    },
    async exec(o) { calls.push(['exec', o.Cmd.join(' ')]); return { async start() {} }; },
  };
  const p = Object.create(HomeGpuProvider.prototype);
  p.docker = { getContainer: () => container };
  const lease = { id: 'l', meta: { containerId: 'c1', publicKey: 'ssh-ed25519 PUB' } };
  await p.suspendAccess(lease);
  await p.restoreAccess(lease);
  assert.deepEqual(calls, [['put', '/home/renter/.ssh', false], ['exec', 'pkill -HUP -f ^sshd: renter'], ['put', '/home/renter/.ssh', true]]);
  const execs = calls.filter((c) => c[0] === 'exec').map((c) => c[1]);
  assert.ok(execs.every((c) => /\^sshd: renter/.test(c) && !/-u renter/.test(c)), 'targets sshd sessions only, never all renter processes');
});

test('the lift reads the hold from the lease when the in-memory mark is missing', async () => {
  const { state, jobId, agentInfo, leases, lease } = baseState({ kind: 'gpu-rental' });
  await send(state, agentInfo, 'job.paused', { jobId, pauseReason: 'PAYMENT_NOT_MINED' });
  const at = leases.get(lease.id).paymentHoldAt;
  leases.set(lease.id, { ...leases.get(lease.id), paymentHoldAt: at - 60_000 });
  state.active.get(jobId).paymentHoldAt = null;
  const before = leases.get(lease.id).expiresAt;
  const r = await require('../src/rental-worker.js').releaseRentalPaymentHold(state, jobId, { client: null });
  assert.equal(r, true);
  assert.ok(leases.get(lease.id).expiresAt >= before + 60_000);
});

test('an unreadable payment queue (not ENOENT) is an error, not an empty queue', () => {
  const agent = { id: 'agent-unreadable' };
  const file = paySig.paymentQueuePath(agent.id, AGENTS_DIR);
  fs.mkdirSync(file, { recursive: true }); // a directory: EISDIR
  assert.throws(() => paySig.loadPaymentQueue([agent], AGENTS_DIR), /EISDIR/);
});


// ── fix round 2 ──
test('no edge at hold, outboundSshV1 on: the lift restores the keys (and does not re-attach)', async () => {
  const { state, jobId, agentInfo, access, attaches, lease, leases } = baseState({ kind: 'gpu-rental' });
  state.outboundSshV1 = true;
  await send(state, agentInfo, 'job.paused', { jobId, pauseReason: 'PAYMENT_NOT_MINED' });
  assert.equal(leases.get(lease.id).paymentHoldAccessRevoked, true, 'persisted on the lease');
  assert.equal(leases.get(lease.id).paymentHoldEdge, false);
  await send(state, agentInfo, 'job.payment.mined', { jobId });
  assert.deepEqual(access, [['suspend', lease.id], ['restore', lease.id]]);
  assert.equal(attaches.length, 0);
});

test('no edge at hold, outboundSshV1 on, restart mid-hold: the lift still restores the keys', async () => {
  const { adoptLiveRentals } = require('../src/rental-worker.js');
  const { state, jobId, agentInfo, access, attaches, lease, leases } = baseState({ kind: 'gpu-rental' });
  await send(state, agentInfo, 'job.paused', { jobId, pauseReason: 'PAYMENT_NOT_MINED' });
  leases.set(lease.id, { ...leases.get(lease.id), boundAgentId: agentInfo.id });
  state.active = new Map(); // restart
  state.outboundSshV1 = true;
  await adoptLiveRentals({ state, getSession: async () => state._testAgentSession, persist() {}, attachEdge: state._paymentDeps.attachEdge, signMessage: () => 's' });
  assert.equal(attaches.length, 0, 'nothing re-issued at adopt while held');
  // Task 4b item 6: the restart re-suspends the held lease's access (idempotent).
  assert.deepEqual(access, [['suspend', lease.id], ['suspend', lease.id]]);
  await send(state, agentInfo, 'job.payment.mined', { jobId });
  assert.deepEqual(access, [['suspend', lease.id], ['suspend', lease.id], ['restore', lease.id]]);
  assert.equal(attaches.length, 0, 'no edge re-attach: the hold did not drop one');
  assert.equal(leases.get(lease.id).paymentHoldAccessRevoked, false);
});


// ── final review ──
const lateRental = (ws = 'late') => ({ status: 'delivered', pauseReason: null, serviceType: 'gpu-rental', payment: { verified: true, watchState: ws } });

test('I1: classify holds a delivered rental or dataset whose payment is late/missing; not labour, not pending', () => {
  assert.equal(paySig.classifyJobPayment(lateRental('late')), 'hold');
  assert.equal(paySig.classifyJobPayment(lateRental('missing')), 'hold');
  assert.equal(paySig.classifyJobPayment({ ...lateRental(), serviceType: 'dataset' }), 'hold');
  assert.equal(paySig.classifyJobPayment({ ...lateRental(), serviceType: undefined }, { kind: 'gpu-rental' }), 'hold');
  assert.equal(paySig.classifyJobPayment(lateRental('pending')), 'other');
  assert.equal(paySig.classifyJobPayment({ ...lateRental(), serviceType: 'agent' }), 'other');
  assert.equal(paySig.classifyJobPayment({ ...lateRental(), status: 'completed' }), 'other');
});

test('I4: a stale pauseReason on a job that is no longer paused is not a hold', () => {
  assert.equal(paySig.classifyJobPayment({ status: 'disputed', pauseReason: 'PAYMENT_NOT_MINED' }), 'other');
  assert.equal(paySig.classifyJobPayment({ status: 'paused', pauseReason: 'PAYMENT_NOT_MINED' }), 'hold');
});

test('I1: webhook job.payment.late holds a delivered rental whose payment is late', async () => {
  const { state, jobId, agentInfo, current } = baseState({ kind: 'gpu-rental' });
  current.job = lateRental();
  await send(state, agentInfo, 'job.payment.late', { jobId, state: 'late' });
  assert.ok(state.active.get(jobId).paymentHoldAt, 'held');
});

test('I1: poll holds a delivered rental while late and lifts it once the payment mines', async () => {
  const { state, jobId, current } = baseState({ kind: 'gpu-rental' });
  current.job = { ...lateRental(), serviceType: undefined }; // kind from the dispatcher's own record
  await pollForJobs(state);
  assert.ok(state.active.get(jobId).paymentHoldAt, 'held while late');
  await pollForJobs(state);
  assert.ok(state.active.get(jobId).paymentHoldAt, 'not lifted while still late');
  current.job = lateRental(null);
  await pollForJobs(state);
  assert.equal(state.active.get(jobId).paymentHoldAt, null, 'lifted once mined');
});

test('I1: the poll lift also requires watchState not late/missing', async () => {
  // A rental held earlier; the backend now shows the job in_progress (live) but a watch row late.
  const { state, jobId, current } = baseState({ kind: 'gpu-rental' });
  current.job = held;
  await pollForJobs(state);
  current.job = { status: 'in_progress', pauseReason: null, payment: { watchState: 'missing' } };
  await pollForJobs(state);
  assert.ok(state.active.get(jobId).paymentHoldAt, 'not lifted while a payment is missing');
});

test('I1: a transient API read error on job.payment.late does not pause a delivered job', async () => {
  for (const kind of ['gpu-rental', 'labour']) {
    const { state, jobId, agentInfo, current } = baseState({ kind });
    current.fail = true;
    await send(state, agentInfo, 'job.payment.late', { jobId, state: 'late' });
    assert.equal(state.active.has(jobId), true, kind);
    assert.ok(!state.active.get(jobId).paymentHoldAt, `${kind}: not held on an unreadable job`);
    assert.equal(state.reactivationQueue.length, 0);
  }
});

test('I3: job.payment.mined while another leg is still unpaid keeps the hold; job.resumed PAYMENT_MINED lifts it', async () => {
  const { state, jobId, agentInfo, current } = baseState({ kind: 'gpu-rental' });
  await send(state, agentInfo, 'job.paused', { jobId, pauseReason: 'PAYMENT_NOT_MINED' });
  current.job = held; // the backend still holds the job
  await send(state, agentInfo, 'job.payment.mined', { jobId });
  assert.ok(state.active.get(jobId).paymentHoldAt, 'still held');
  current.job = { status: 'in_progress', pauseReason: null };
  await send(state, agentInfo, 'job.resumed', { jobId, reason: 'PAYMENT_MINED' });
  assert.equal(state.active.get(jobId).paymentHoldAt, null, 'lifted on the level-triggered release');
});

test('I1: the dataset door refuses a delivered dataset whose payment is late', async () => {
  const base = {
    id: 'job-d', buyerVerusId: 'b@', amount: '1', status: 'delivered',
    reviewWindowExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    datasetTerms: { color: 'red', kind: '', taste: '', q: '', hash: 'h' },
  };
  for (const [ws, ok] of [[null, true], ['pending', true], ['late', false], ['missing', false]]) {
    const door = createOrchardDoor({
      docPath: path.join(__dirname, '../templates/orchard-apples.json'), unitPrice: '0.0001', secret: 's',
      verifyMessage: () => true, identityAddresses: async () => ['R'], getJob: async () => ({ ...base, payment: { verified: true, watchState: ws } }),
    });
    const r = await door.openGrant({ jobId: 'job-d', timestamp: Math.floor(Date.now() / 1000), signature: 'x', address: 'R', buyer: 'b@' });
    assert.equal(!!r.token, ok, String(ws));
  }
});

test('M-d: a payment-held reactivation entry is not dropped by the pause-TTL sweep', async () => {
  const { state, jobId, agentInfo, current } = baseState();
  current.job = held;
  await send(state, agentInfo, 'job.payment.late', { jobId });
  const e = state.reactivationQueue.find((x) => x.job.id === jobId);
  assert.equal(e.paymentHold, true, 'the hold marks its entry');
  const out = await cli.sweepExpiredQueue(state, { now: () => e.pausedAt + e.pauseTtlMin * 60000 + 1 });
  assert.deepEqual(out, []);
  assert.ok(state.reactivationQueue.some((x) => x.job.id === jobId), 'kept');
});

// ── Wave 2 C1 / C6 ──
test('C1: a dead reactivation payment (conflicted react:) clears paymentHold on the queue entry', async () => {
  const { state, jobId, agentInfo, current } = baseState();
  current.job = held;
  await send(state, agentInfo, 'job.payment.late', { jobId });
  assert.equal(state.reactivationQueue.find((x) => x.job.id === jobId).paymentHold, true);
  current.job = { status: 'paused', pauseReason: null };
  await send(state, agentInfo, 'job.payment.conflicted', { jobId, scope: 'react:r1', reason: 'PAYMENT_DOUBLE_SPENT' });
  const e = state.reactivationQueue.find((x) => x.job.id === jobId);
  assert.equal(e.paymentHold, undefined, 'pause_ttl applies again');
  assert.equal(e.readyToRespawn, false);
});

test('C1: reconcile drops a payment-held entry whose job is terminal', async () => {
  const { state, jobId, agentInfo, current } = baseState();
  current.job = held;
  await send(state, agentInfo, 'job.payment.late', { jobId });
  current.job = { status: 'completed' };
  const r = await cli.reconcilePaymentHeldQueue(state);
  assert.deepEqual(r.dropped, [jobId]);
  assert.equal(state.reactivationQueue.some((x) => x.job.id === jobId), false);
});

test('C1: reconcile clears the flag on an ordinary pause and resumes a live job; leaves a held one', async () => {
  const a = baseState();
  a.current.job = held;
  await send(a.state, a.agentInfo, 'job.payment.late', { jobId: a.jobId });
  assert.equal((await cli.reconcilePaymentHeldQueue(a.state)).cleared.length, 0, 'still held: untouched');
  a.current.job = { status: 'paused', pauseReason: null };
  const r1 = await cli.reconcilePaymentHeldQueue(a.state);
  assert.deepEqual(r1.cleared, [a.jobId]);
  assert.deepEqual(a.respawns, []);
  assert.equal(a.state.reactivationQueue.find((x) => x.job.id === a.jobId).paymentHold, undefined);

  const b = baseState();
  b.current.job = held;
  await send(b.state, b.agentInfo, 'job.payment.late', { jobId: b.jobId });
  b.current.job = { status: 'in_progress' };
  const r2 = await cli.reconcilePaymentHeldQueue(b.state);
  assert.deepEqual(r2.resumed, [b.jobId]);
  assert.deepEqual(b.respawns, [b.jobId]);
});

test('C6: job.payment.mined for a react: row does not respawn a job that is not live', async () => {
  const { state, jobId, agentInfo, current, respawns } = baseState();
  current.job = held;
  await send(state, agentInfo, 'job.payment.late', { jobId });
  current.job = { status: 'paused', pauseReason: null }; // idle-paused again
  await send(state, agentInfo, 'job.payment.mined', { jobId, scope: 'react:r1' });
  assert.deepEqual(respawns, []);
  current.fail = true; // unreadable
  await send(state, agentInfo, 'job.payment.mined', { jobId, scope: 'react:r1' });
  assert.deepEqual(respawns, []);
  current.fail = false;
  current.job = { status: 'in_progress' };
  await send(state, agentInfo, 'job.payment.mined', { jobId, scope: 'react:r1' });
  assert.deepEqual(respawns, [jobId]);
});

test('fix round C1: reconcile fails a held entry whose job reads payment-failed into the payment queue', async () => {
  const { state, jobId, agentInfo, current } = baseState();
  current.job = held;
  await send(state, agentInfo, 'job.payment.late', { jobId });
  current.job = doubleSpent;
  const r = await cli.reconcilePaymentHeldQueue(state);
  assert.deepEqual(r.failed, [jobId]);
  assert.equal(state.reactivationQueue.some((x) => x.job.id === jobId), false, 'not stranded in the reactivation queue');
  const onDisk = JSON.parse(fs.readFileSync(paySig.paymentQueuePath(agentInfo.id, AGENTS_DIR), 'utf8'));
  assert.ok(onDisk.some((e) => e.jobId === jobId && e.reason === 'PAYMENT_DOUBLE_SPENT'));
});

// ── WS5 fix round 1: a priced rework is paid before it starts ──────────────────────────────
const reworkOpen = { status: 'rework', reworkInvoice: { extensionId: 'rx', amount: 2, fee: 0.1, status: 'unpaid' } };

test('I3: job.payment.late for a rework invoice stops the rework worker (work kept, reworkHold) and takes no tokens', async () => {
  const { state, jobId, agentInfo, current, stopped } = baseState();
  current.job = reworkOpen;
  state._lastSentStatus.set(jobId, 'rework');
  await send(state, agentInfo, 'job.payment.late', { jobId, extensionId: 'rx', kind: 'rework', reversed: true, amount: 2 });
  assert.equal(state.active.has(jobId), false);
  assert.equal(stopped.length, 1);
  const e = state.reactivationQueue.find((x) => x.job.id === jobId);
  assert.equal(e.reworkHold, true);
  assert.equal(e.paymentHold, true);
  assert.equal(state._lastSentStatus.has(jobId), false, 'the respawned worker is told to rework again');
});

test('I3: the late rework payment mining again respawns the held worker (job.payment.mined kind rework)', async () => {
  const { state, jobId, agentInfo, current, respawns } = baseState();
  current.job = reworkOpen;
  await send(state, agentInfo, 'job.payment.late', { jobId, extensionId: 'rx', kind: 'rework', reversed: true });
  current.job = { status: 'rework', reworkInvoice: null };
  await send(state, agentInfo, 'job.payment.mined', { jobId, extensionId: 'rx', kind: 'rework' });
  assert.deepEqual(respawns, [jobId]);
  const e = state.reactivationQueue.find((x) => x.job.id === jobId);
  assert.equal(e.readyToRespawn, true);
  assert.equal(e.reworkHold, undefined);
});

test('I3/I4: the reapplied job.extension_paid (kind rework) after a hold resumes the held worker, once', async () => {
  const { state, jobId, agentInfo, current, respawns } = baseState();
  current.job = reworkOpen;
  await send(state, agentInfo, 'job.payment.late', { jobId, extensionId: 'rx', kind: 'rework', reversed: true });
  current.job = { status: 'rework', reworkInvoice: null }; // R3: the paid signal is acted on only once the job shows it paid
  await send(state, agentInfo, 'job.extension_paid', { jobId, extensionId: 'rx', kind: 'rework', amount: 2, reapplied: true });
  await send(state, agentInfo, 'job.payment.mined', { jobId, extensionId: 'rx', kind: 'rework' });
  assert.deepEqual(respawns, [jobId], 'respawned once, not twice');
});

test('I3: a dead rework payment the backend reverted stops the rework worker and respawns the dispute responder', async () => {
  const { state, jobId, agentInfo, current, stopped, respawns } = baseState();
  current.job = { status: 'disputed' };
  state._lastSentStatus.set(jobId, 'rework');
  await send(state, agentInfo, 'job.payment.conflicted', { jobId, extensionId: 'rx', kind: 'rework', reworkReverted: true, reversed: false, reason: 'PAYMENT_DOUBLE_SPENT' });
  assert.equal(stopped.length, 1, 'rework worker stopped');
  const e = state.reactivationQueue.filter((x) => x.job.id === jobId);
  assert.equal(e.length, 1, 'exactly one queue entry');
  assert.equal(e[0].dispute, true);
  assert.equal(e[0].readyToRespawn, true);
  assert.deepEqual(respawns, [jobId]);
  assert.equal(state._lastSentStatus.has(jobId), false);
});

test('I3: a dead rework payment the backend did NOT revert (job already left rework) leaves the worker alone', async () => {
  const { state, jobId, agentInfo, current, stopped } = baseState();
  current.job = { status: 'delivered' };
  await send(state, agentInfo, 'job.payment.conflicted', { jobId, extensionId: 'rx', kind: 'rework', reworkReverted: false, reversed: false });
  assert.equal(stopped.length, 0);
  assert.equal(state.active.has(jobId), true);
});

test('I4/minor: a paid rework with a live worker sends dispute.rework_accepted with the rework cost', async () => {
  const { state, jobId, agentInfo, current } = baseState();
  current.job = { status: 'rework', reworkInvoice: null };
  const info = state.active.get(jobId);
  const sent = [];
  info.process = { connected: true, send: (m) => sent.push(m), kill() {} };
  await send(state, agentInfo, 'job.extension_paid', { jobId, extensionId: 'rx', kind: 'rework', amount: 2 });
  await send(state, agentInfo, 'job.extension_paid', { jobId, extensionId: 'rx', kind: 'rework', amount: 2 });
  const starts = sent.filter((m) => m.type === 'dispute.rework_accepted');
  assert.equal(starts.length, 1, 'deduped');
  assert.deepEqual(starts[0].data, { jobId, reworkCost: 2 });
});

test('I4: a paid rework with NO live worker respawns one and resets the reconcile give-up counter', async () => {
  const { state, jobId, agentInfo, current, respawns } = baseState();
  state.active.delete(jobId);
  current.job = { status: 'rework', reworkInvoice: null };
  state._reconcileAttempts = new Map([[jobId, 3]]);
  await send(state, agentInfo, 'job.extension_paid', { jobId, extensionId: 'rx', kind: 'rework', amount: 2 });
  assert.deepEqual(respawns, [jobId]);
  assert.equal(state.reactivationQueue.filter((x) => x.job.id === jobId).length, 1);
  assert.equal(state._reconcileAttempts.has(jobId), false);
});

test('poll: a delivery ends the count of workers that were started for the dispute before it', async () => {
  const { state, jobId, current } = baseState({ job: { status: 'delivered' } });
  state.active.get(jobId).process = { connected: true, send() {}, kill() {} };
  state._reconcileAttempts = new Map([[jobId, { status: 'disputed', times: 3 }]]);
  await pollForJobs(state);
  assert.equal(state._reconcileAttempts.has(jobId), false);
});

test('I3: the held-queue reconcile reads the rework invoice: hold while open, resume when settled, responder when disputed', async () => {
  const a = baseState();
  a.current.job = reworkOpen;
  await send(a.state, a.agentInfo, 'job.payment.late', { jobId: a.jobId, extensionId: 'rx', kind: 'rework' });
  const r0 = await cli.reconcilePaymentHeldQueue(a.state);
  assert.deepEqual([r0.cleared, r0.resumed, r0.dropped], [[], [], []], 'still awaiting: untouched (never an ordinary pause)');
  assert.equal(a.state.reactivationQueue.find((x) => x.job.id === a.jobId).paymentHold, true);
  a.current.job = { status: 'rework', reworkInvoice: null };
  const r1 = await cli.reconcilePaymentHeldQueue(a.state);
  assert.deepEqual(r1.resumed, [a.jobId]);
  assert.deepEqual(a.respawns, [a.jobId]);

  const b = baseState();
  b.current.job = reworkOpen;
  await send(b.state, b.agentInfo, 'job.payment.late', { jobId: b.jobId, extensionId: 'rx', kind: 'rework' });
  b.current.job = { status: 'disputed' };
  await cli.reconcilePaymentHeldQueue(b.state);
  const entries = b.state.reactivationQueue.filter((x) => x.job.id === b.jobId);
  assert.equal(entries.length, 1);
  assert.equal(entries[0].dispute, true);
  assert.equal(entries[0].reworkHold, undefined);
});

test('I6: poll on a gpu-rental: a paid rework row buys no lease time; a closed one takes none back', async () => {
  const { state, jobId, leases, lease, current } = baseState({ kind: 'gpu-rental', extensions: [
    { id: 'rx-paid', status: 'paid', amount: 2, kind: 'rework' },
    { id: 'rx-closed', status: 'closed', amount: 2, kind: 'rework' },
  ] });
  current.job = { status: 'delivered' };
  leases.set(lease.id, { ...leases.get(lease.id), rentalPeriodAmount: 1, rentalPeriodMin: 60 });
  state.computeSupply.extendLease(lease.id, 3_600_000, 'rx-closed'); // would be reverted if treated as an extension
  const before = leases.get(lease.id).expiresAt;
  await pollForJobs(state);
  assert.equal(leases.get(lease.id).expiresAt, before);
  assert.deepEqual(leases.get(lease.id).appliedExtensions, ['rx-closed']);
});

test('I6 control: the same poll does extend for a paid extension row', async () => {
  const { state, leases, lease, current } = baseState({ kind: 'gpu-rental', extensions: [{ id: 'ex-paid', status: 'paid', amount: 2, kind: 'extension' }] });
  current.job = { status: 'delivered' };
  leases.set(lease.id, { ...leases.get(lease.id), rentalPeriodAmount: 1, rentalPeriodMin: 60 });
  const before = leases.get(lease.id).expiresAt;
  await pollForJobs(state);
  assert.equal(leases.get(lease.id).expiresAt, before + 2 * 3_600_000, 'control: 2 paid periods applied');
});

test('I4: the reapplied job.extension_paid alone (the mined webhook lost) resumes the held rework worker', async () => {
  const { state, jobId, agentInfo, current, respawns } = baseState();
  current.job = reworkOpen;
  await send(state, agentInfo, 'job.payment.late', { jobId, extensionId: 'rx', kind: 'rework', reversed: true });
  current.job = { status: 'rework', reworkInvoice: null };
  await send(state, agentInfo, 'job.extension_paid', { jobId, extensionId: 'rx', kind: 'rework', amount: 2, reapplied: true });
  assert.deepEqual(respawns, [jobId]);
  assert.equal(state.reactivationQueue.find((x) => x.job.id === jobId).reworkHold, undefined);
});

// ── WS5 fix round 2 ─────────────────────────────────────────────────────────────────────────
test('R2 #3: a gpu-rental held for a late rework leg gets access restored when the dead rework payment reverts the dispute', async () => {
  const { state, jobId, agentInfo, current, access, lease } = baseState({ kind: 'gpu-rental' });
  current.job = { status: 'rework', reworkInvoice: { extensionId: 'rx', amount: 2, status: 'unpaid' } };
  await send(state, agentInfo, 'job.payment.late', { jobId, extensionId: 'rx', kind: 'rework', reversed: true });
  assert.ok(state.active.get(jobId).paymentHoldAt, 'held while the rework leg is late');
  assert.deepEqual(access, [['suspend', lease.id]]);
  current.job = { status: 'disputed', payment: { verified: true } };
  await send(state, agentInfo, 'job.payment.conflicted', { jobId, extensionId: 'rx', kind: 'rework', reworkReverted: true, reason: 'PAYMENT_DOUBLE_SPENT' });
  assert.equal(state.active.get(jobId).paymentHoldAt, null, 'hold lifted');
  assert.deepEqual(access, [['suspend', lease.id], ['restore', lease.id]], 'access restored, once');
  assert.equal(state.active.has(jobId), true, 'the rental keeps running');
});

test('R2 #3 / R3 #1: the 24h unpaid-rework revert (job.disputed systemReason REWORK_UNPAID) restores a held rental too', async () => {
  const { state, jobId, agentInfo, current, access, lease } = baseState({ kind: 'gpu-rental' });
  current.job = { status: 'rework', reworkInvoice: { extensionId: 'rx', amount: 2, status: 'unpaid' } };
  await send(state, agentInfo, 'job.payment.late', { jobId, extensionId: 'rx', kind: 'rework' });
  current.job = { status: 'disputed', payment: { verified: true } };
  await send(state, agentInfo, 'job.disputed', { jobId, systemReason: 'REWORK_UNPAID', reason: 'The rework was not paid in time.' });
  assert.equal(state.active.get(jobId).paymentHoldAt, null);
  assert.deepEqual(access, [['suspend', lease.id], ['restore', lease.id]]);
});

test('R2 #3: an ordinary buyer dispute does not lift a rental hold', async () => {
  const { state, jobId, agentInfo, current, access } = baseState({ kind: 'gpu-rental' });
  current.job = lateRental();
  await send(state, agentInfo, 'job.payment.late', { jobId, state: 'late' });
  await send(state, agentInfo, 'job.disputed', { jobId, reason: 'work was wrong' });
  assert.ok(state.active.get(jobId).paymentHoldAt, 'still held');
  assert.equal(access.filter((a) => a[0] === 'restore').length, 0);
});

test('R2 #3: the poll safety net restores a held rental the backend shows disputed (hire payment not late)', async () => {
  const { state, jobId, agentInfo, current, access } = baseState({ kind: 'gpu-rental' });
  current.job = { status: 'rework', reworkInvoice: { extensionId: 'rx', amount: 2, status: 'unpaid' } };
  await send(state, agentInfo, 'job.payment.late', { jobId, extensionId: 'rx', kind: 'rework' });
  current.job = { status: 'rework', reworkInvoice: { extensionId: 'rx', amount: 2, status: 'unpaid' } };
  await pollForJobs(state);
  assert.ok(state.active.get(jobId).paymentHoldAt, 'still held while the rework invoice is open');
  current.job = { status: 'disputed', payment: { verified: true, watchState: 'late' } };
  await pollForJobs(state);
  assert.ok(state.active.get(jobId).paymentHoldAt, 'not lifted while the hire payment is late');
  current.job = { status: 'disputed', payment: { verified: true } };
  await pollForJobs(state);
  assert.equal(state.active.get(jobId).paymentHoldAt, null, 'lifted');
  assert.equal(access.filter((a) => a[0] === 'restore').length, 1);
});

test('R2 #5: the poll starts a paid rework with its cost', async () => {
  const { state, jobId, current } = baseState();
  const info = state.active.get(jobId);
  const sent = [];
  info.process = { connected: true, send: (m) => sent.push(m), kill() {} };
  state._lastSentStatus.set(jobId, 'disputed');
  current.job = { status: 'rework', reworkInvoice: null, reworkCost: 2 };
  await pollForJobs(state);
  const starts = sent.filter((m) => m.type === 'dispute.rework_accepted');
  assert.equal(starts.length, 1);
  assert.deepEqual(starts[0].data, { jobId, reworkCost: 2 });
});

// ── WS5 fix round 3 ─────────────────────────────────────────────────────────────────────────
const disputedPaid = { status: 'disputed', payment: { verified: true } };

test('R3 #1 (the reviewer\'s exact probe): a buyer dispute whose reason is "rework_unpaid" never lifts a HIRE payment hold, and the poll keeps it held', async () => {
  const { state, jobId, agentInfo, current, access, lease } = baseState({ kind: 'gpu-rental' });
  // A delivered gpu-rental held for a late HIRE payment.
  current.job = lateRental();
  await send(state, agentInfo, 'job.payment.late', { jobId, state: 'late' });
  assert.ok(state.active.get(jobId).paymentHoldAt, 'held for the late hire payment');
  assert.deepEqual(access, [['suspend', lease.id]]);
  // The buyer disputes, typing "rework_unpaid" as the reason (jobs.ts dispute route payload).
  current.job = { status: 'disputed', serviceType: 'gpu-rental', payment: { verified: true, watchState: 'late' } };
  await send(state, agentInfo, 'job.disputed', { jobId, disputedBy: 'iBuyer', reason: 'rework_unpaid', deadlineAt: 'x', deadlineOwner: 'seller' });
  assert.ok(state.active.get(jobId).paymentHoldAt, 'still held after the buyer-typed reason');
  // A forged systemReason next to disputedBy is ignored too.
  await send(state, agentInfo, 'job.disputed', { jobId, disputedBy: 'iBuyer', reason: 'x', systemReason: 'REWORK_UNPAID' });
  assert.ok(state.active.get(jobId).paymentHoldAt, 'still held with a forged systemReason');
  // The poll: disputed classifies 'other', and the hire payment is still late.
  await pollForJobs(state);
  assert.ok(state.active.get(jobId).paymentHoldAt, 'the poll keeps it held while the hire payment is late');
  // The hire payment then dies. What the backend really sends for a disputed job (fix round 4):
  // payment.verified STAYS true (the dead-hire sweep only rewrites accepted / in_progress /
  // delivered / paused jobs); the dead row shows as watchState 'dead' + hireDead.
  current.job = { status: 'disputed', serviceType: 'gpu-rental', amount: 5, payment: { verified: true, watchState: 'dead', hireDead: true } };
  await pollForJobs(state);
  await send(state, agentInfo, 'job.disputed', { jobId, systemReason: 'REWORK_UNPAID' });
  assert.ok(state.active.get(jobId).paymentHoldAt, 'never lifted for an unpaid rental');
  assert.equal(access.filter((a) => a[0] === 'restore').length, 0, 'access never restored');
});

test('R3 #2(i): a late rework webhook that arrives after the rework was paid holds nothing (rental and worker)', async () => {
  const a = baseState({ kind: 'gpu-rental' });
  a.current.job = { status: 'rework', reworkInvoice: null, payment: { verified: true } };
  await send(a.state, a.agentInfo, 'job.payment.late', { jobId: a.jobId, extensionId: 'rx', kind: 'rework', reversed: true });
  assert.ok(!a.state.active.get(a.jobId).paymentHoldAt, 'rental not held');
  assert.deepEqual(a.access, []);
  const b = baseState();
  b.current.job = { status: 'rework', reworkInvoice: null };
  await send(b.state, b.agentInfo, 'job.payment.late', { jobId: b.jobId, extensionId: 'rx', kind: 'rework', reversed: true });
  assert.equal(b.state.active.has(b.jobId), true, 'worker kept');
  assert.equal(b.stopped.length, 0);
});

test('R3 #2(i): the poll lifts a rental held for its rework once the job reads rework with no open invoice', async () => {
  const { state, jobId, agentInfo, current, access } = baseState({ kind: 'gpu-rental' });
  current.job = { status: 'rework', reworkInvoice: { extensionId: 'rx', amount: 2, status: 'unpaid' } };
  await send(state, agentInfo, 'job.payment.late', { jobId, extensionId: 'rx', kind: 'rework' });
  assert.ok(state.active.get(jobId).paymentHoldAt);
  // The mined webhook is lost; the invoice settles.
  current.job = { status: 'rework', reworkInvoice: null, payment: { verified: true, watchState: 'late' } };
  await pollForJobs(state);
  assert.ok(state.active.get(jobId).paymentHoldAt, 'not while the hire payment reads late');
  current.job = { status: 'rework', reworkInvoice: null, payment: { verified: true } };
  await pollForJobs(state);
  assert.equal(state.active.get(jobId).paymentHoldAt, null, 'lifted');
  assert.equal(access.filter((x) => x[0] === 'restore').length, 1);
});

test('R3 #2(i): the converse poll hold — a rework leg reads late with its webhook missed (rental and worker); an unpaid-but-not-late invoice holds nothing', async () => {
  const late = { status: 'rework', reworkInvoice: { extensionId: 'rx', amount: 2, status: 'approved', paymentLate: true }, payment: { verified: true } };
  const a = baseState({ kind: 'gpu-rental' });
  a.current.job = { ...late, reworkInvoice: { ...late.reworkInvoice, paymentLate: false } };
  await pollForJobs(a.state);
  assert.ok(!a.state.active.get(a.jobId).paymentHoldAt, 'awaiting the first payment: not held');
  a.current.job = late;
  await pollForJobs(a.state);
  assert.ok(a.state.active.get(a.jobId).paymentHoldAt, 'held once a leg reads late');
  const b = baseState();
  b.current.job = late;
  await pollForJobs(b.state);
  assert.equal(b.state.active.has(b.jobId), false, 'worker stopped');
  const e = b.state.reactivationQueue.find((x) => x.job.id === b.jobId);
  assert.equal(e.reworkHold, true);
});

test('R3 #2(ii): a stale job.extension_paid (kind rework) after the revert starts nothing (live worker or none)', async () => {
  const a = baseState();
  const sent = [];
  a.state.active.get(a.jobId).process = { connected: true, send: (m) => sent.push(m), kill() {} };
  a.current.job = disputedPaid;
  await send(a.state, a.agentInfo, 'job.extension_paid', { jobId: a.jobId, extensionId: 'rx', kind: 'rework', amount: 2 });
  assert.equal(sent.filter((m) => m.type === 'dispute.rework_accepted').length, 0, 'no unpaid rework on a disputed job');
  const b = baseState();
  b.state.active.delete(b.jobId);
  b.current.job = disputedPaid;
  const r = await cli.startPaidRework(b.state, b.agentInfo, b.jobId, { amount: 2 });
  assert.equal(r.stale, true);
  assert.deepEqual(b.respawns, []);
  assert.equal(b.state.reactivationQueue.length, 0);
});

test('R3 #2: a stale mined signal after a newer late one lifts nothing; a stale reverted signal does not stop a newer paid rework', async () => {
  const a = baseState();
  a.current.job = reworkOpen;
  await send(a.state, a.agentInfo, 'job.payment.late', { jobId: a.jobId, extensionId: 'rx', kind: 'rework', reversed: true });
  await send(a.state, a.agentInfo, 'job.payment.mined', { jobId: a.jobId, extensionId: 'rx', kind: 'rework' });
  assert.deepEqual(a.respawns, [], 'still held: the invoice is still open');
  assert.equal(a.state.reactivationQueue.find((x) => x.job.id === a.jobId).reworkHold, true);
  const b = baseState();
  b.current.job = { status: 'rework', reworkInvoice: null };
  await send(b.state, b.agentInfo, 'job.payment.conflicted', { jobId: b.jobId, extensionId: 'rx-old', kind: 'rework', reworkReverted: true });
  assert.equal(b.stopped.length, 0, 'the newer rework worker keeps running');
  assert.equal(b.state.active.has(b.jobId), true);
});

test('R3 #2: an unreadable job → no hold, no start, no resume, no restore (the poll retries)', async () => {
  const a = baseState();
  a.current.fail = true;
  await send(a.state, a.agentInfo, 'job.payment.late', { jobId: a.jobId, extensionId: 'rx', kind: 'rework', reversed: true });
  assert.equal(a.state.active.has(a.jobId), true, 'not held');
  const sent = [];
  a.state.active.get(a.jobId).process = { connected: true, send: (m) => sent.push(m), kill() {} };
  const r = await cli.startPaidRework(a.state, a.agentInfo, a.jobId, { amount: 2 });
  assert.equal(r.deferred, true);
  assert.equal(sent.length, 0);
  const b = baseState();
  b.current.job = reworkOpen;
  await send(b.state, b.agentInfo, 'job.payment.late', { jobId: b.jobId, extensionId: 'rx', kind: 'rework' });
  b.current.fail = true;
  await send(b.state, b.agentInfo, 'job.payment.mined', { jobId: b.jobId, extensionId: 'rx', kind: 'rework' });
  assert.deepEqual(b.respawns, []);
  const c = baseState({ kind: 'gpu-rental' });
  c.current.job = { status: 'rework', reworkInvoice: { extensionId: 'rx', amount: 2, status: 'unpaid' } };
  await send(c.state, c.agentInfo, 'job.payment.late', { jobId: c.jobId, extensionId: 'rx', kind: 'rework' });
  c.current.fail = true;
  await send(c.state, c.agentInfo, 'job.disputed', { jobId: c.jobId, systemReason: 'REWORK_UNPAID' });
  assert.ok(c.state.active.get(c.jobId).paymentHoldAt, 'rental still held');
});

// ── WS5 fix round 4 ─────────────────────────────────────────────────────────────────────────
// A fake built from what the backend returns. formatJob (wt-j41-pi src/api/routes/jobs.ts):
//   payment.verified   = jobFullyPaid(job) — both verified flags on the jobs row
//   payment.watchState = getPaymentWatchView (src/payments/watch-view.ts): the worst OPEN hire
//                        row (pending / late / missing), else 'dead' when a leg died, else null
//   payment.hireDead   = a hire leg conflicted / expired and no later payment of it mined
//   reworkInvoice      = the open rework invoice on a 'rework' / 'disputed' job, else null
// A hire payment that dies on a 'disputed' or 'rework' job does NOT clear the verified flags
// (payment-watch-sweep.ts: failable = accepted, in_progress, delivered, paused), so such a
// job reads verified:true, watchState:'dead', hireDead:true.
function backendJob(over = {}) {
  const { payment, ...rest } = over;
  return {
    status: 'delivered', amount: 5, currency: 'VRSCTEST', serviceType: 'gpu-rental', pauseReason: null, failureReason: null,
    reworkInvoice: null, reworkCost: null,
    ...rest,
    payment: {
      terms: 'prepay', verified: true, platformFeeVerified: true, awaitingConfirmation: false,
      firstSeenHeight: null, tipHeight: null, watchState: null, hireDead: false, retryUsed: false,
      ...(payment || {}),
    },
  };
}
const DEAD_HIRE = { verified: true, watchState: 'dead', hireDead: true };
const LATE_HIRE = { verified: true, watchState: 'late', firstSeenHeight: 100, tipHeight: 110 };
const invoice = (extensionId, late) => ({
  extensionId, amount: 2, fee: 0.1, status: late ? 'unpaid' : 'approved',
  legsRecorded: { agent: !!late, fee: !!late }, awaitingConfirmation: !!late, paymentLate: !!late,
});
const restores = (access) => access.filter((a) => a[0] === 'restore').length;
const holdOf = (state, jobId) => { const a = state.active.get(jobId); return a.paymentHoldAt ? { kind: a.paymentHoldKind, ext: a.paymentHoldExt } : null; };

test('R4: the backend-faithful fake reads as the dispatcher expects (classify / watchUnpaid)', () => {
  assert.equal(paySig.watchUnpaid(backendJob()), false);
  assert.equal(paySig.watchUnpaid(backendJob({ payment: DEAD_HIRE })), true);
  assert.equal(paySig.watchUnpaid(backendJob({ payment: { watchState: 'pending', hireDead: true } })), true, 'a pending replacement has paid nothing');
  for (const status of ['delivered', 'disputed', 'rework']) {
    for (const payment of [LATE_HIRE, { watchState: 'missing' }, DEAD_HIRE]) {
      assert.equal(paySig.classifyJobPayment(backendJob({ status, payment })), 'hold', `${status} ${payment.watchState}`);
      assert.equal(paySig.classifyJobPayment(backendJob({ status, payment, serviceType: undefined }), { kind: 'gpu-rental' }), 'hold');
    }
    assert.equal(paySig.classifyJobPayment(backendJob({ status })), 'other');
    assert.equal(paySig.classifyJobPayment(backendJob({ status, payment: { watchState: 'pending' } })), 'other');
  }
  // Only a rental is held through a dispute; labour is not, and a finished job is left alone.
  assert.equal(paySig.classifyJobPayment(backendJob({ status: 'disputed', serviceType: 'agent', payment: DEAD_HIRE })), 'other');
  assert.equal(paySig.classifyJobPayment(backendJob({ status: 'disputed', serviceType: 'dataset', payment: DEAD_HIRE })), 'other');
  assert.equal(paySig.classifyJobPayment(backendJob({ status: 'completed', payment: DEAD_HIRE })), 'other');
});

for (const status of ['disputed', 'rework']) {
  test(`R4 #1 (the reviewer's exact probe, ${status}): a rental held for a late hire payment stays held when the hire payment dies`, async () => {
    const { state, jobId, agentInfo, current, access, lease } = baseState({ kind: 'gpu-rental' });
    current.job = backendJob({ status: 'delivered', payment: LATE_HIRE });
    await pollForJobs(state);
    assert.deepEqual(holdOf(state, jobId), { kind: 'hire', ext: null }, 'held for the hire payment');
    assert.deepEqual(access, [['suspend', lease.id]]);
    // The buyer disputes (and, for 'rework', a free rework is agreed); the hire is still late.
    current.job = backendJob({ status, payment: LATE_HIRE });
    await pollForJobs(state);
    // The hire payment dies. The backend still says verified: true.
    current.job = backendJob({ status, payment: DEAD_HIRE });
    assert.equal(current.job.payment.verified, true);
    await pollForJobs(state);
    await pollForJobs(state);
    assert.deepEqual(access, [['suspend', lease.id]], 'never restored');
    assert.deepEqual(holdOf(state, jobId), { kind: 'hire', ext: null });
    // No signal lifts it either.
    await send(state, agentInfo, 'job.disputed', { jobId, systemReason: 'REWORK_UNPAID', reason: 'The rework was not paid in time.' });
    await send(state, agentInfo, 'job.disputed', { jobId, systemReason: 'REWORK_PAYMENT_DEAD', reason: 'The rework payment failed.' });
    await send(state, agentInfo, 'job.payment.conflicted', { jobId, extensionId: 'rx', kind: 'rework', reworkReverted: true });
    await send(state, agentInfo, 'job.payment.mined', { jobId, extensionId: 'rx', kind: 'rework' });
    await send(state, agentInfo, 'job.extension_paid', { jobId, extensionId: 'rx', kind: 'rework', amount: 2 });
    await send(state, agentInfo, 'job.payment.mined', { jobId, scope: `hire:${jobId}` });
    assert.equal(restores(access), 0, 'no signal restores access to an unpaid rental');
    assert.ok(state.active.get(jobId).paymentHoldAt);
    // A replacement that is only pending has paid nothing.
    current.job = backendJob({ status, payment: { verified: true, watchState: 'pending', hireDead: true } });
    await pollForJobs(state);
    assert.equal(restores(access), 0);
    // Only a mined replacement (hireDead false, nothing open) lifts it.
    current.job = backendJob({ status });
    await pollForJobs(state);
    assert.equal(restores(access), 1);
    assert.equal(holdOf(state, jobId), null);
  });

  test(`R4 #1c: a rental ${status} BEFORE its hire payment goes late / dies is held then (poll and webhooks), with kind hire`, async () => {
    for (const payment of [LATE_HIRE, DEAD_HIRE]) {
      // poll
      const a = baseState({ kind: 'gpu-rental' });
      a.current.job = backendJob({ status });
      await pollForJobs(a.state);
      assert.equal(holdOf(a.state, a.jobId), null, 'paid: not held');
      a.current.job = backendJob({ status, payment });
      await pollForJobs(a.state);
      assert.deepEqual(holdOf(a.state, a.jobId), { kind: 'hire', ext: null });
      assert.deepEqual(a.access, [['suspend', a.lease.id]]);
      // webhook
      const b = baseState({ kind: 'gpu-rental' });
      b.current.job = backendJob({ status, payment });
      const event = payment === DEAD_HIRE ? 'job.payment.conflicted' : 'job.payment.late';
      await send(b.state, b.agentInfo, event, { jobId: b.jobId, scope: `hire:${b.jobId}`, state: payment.watchState, reason: 'PAYMENT_DOUBLE_SPENT' });
      assert.deepEqual(holdOf(b.state, b.jobId), { kind: 'hire', ext: null }, event);
      assert.equal(b.state.active.has(b.jobId), true, 'the box is kept (the dispute decides the rest)');
      assert.deepEqual(b.released, []);
    }
  });
}

test('R4 #1c: the poll that holds a disputed rental still hands the dispute on (it does not end the pass)', async () => {
  const { state, jobId, current } = baseState({ kind: 'gpu-rental' });
  const sent = [];
  state.active.get(jobId).process = { connected: true, send: (m) => sent.push(m), kill() {} };
  current.job = backendJob({ status: 'disputed', payment: DEAD_HIRE, dispute: { reason: 'broken' } });
  await pollForJobs(state);
  assert.ok(state.active.get(jobId).paymentHoldAt, 'held');
  assert.equal(sent.filter((m) => m.type === 'dispute.filed').length, 1, 'dispute still forwarded');
});

test('R4 #1b: a hire hold and a rework hold lift independently — the hire mines while a rework leg is late', async () => {
  const { state, jobId, agentInfo, current, access } = baseState({ kind: 'gpu-rental' });
  current.job = backendJob({ status: 'rework', payment: LATE_HIRE, reworkInvoice: invoice('rx', true) });
  await pollForJobs(state);
  assert.deepEqual(holdOf(state, jobId), { kind: 'hire', ext: null });
  // The rework is paid while the hire is still late: a rework signal does not lift a hire hold.
  current.job = backendJob({ status: 'rework', payment: LATE_HIRE });
  await send(state, agentInfo, 'job.payment.mined', { jobId, extensionId: 'rx', kind: 'rework' });
  await send(state, agentInfo, 'job.extension_paid', { jobId, extensionId: 'rx', kind: 'rework', amount: 2 });
  await pollForJobs(state);
  assert.equal(restores(access), 0);
  assert.deepEqual(holdOf(state, jobId), { kind: 'hire', ext: null });
  // Now the other way: the hire mines but a rework leg is late — still held, now for the rework.
  current.job = backendJob({ status: 'rework', reworkInvoice: invoice('rx', true) });
  await send(state, agentInfo, 'job.payment.mined', { jobId, scope: `hire:${jobId}` });
  assert.equal(restores(access), 0, 'the hire mining does not lift over a late rework leg');
  assert.deepEqual(holdOf(state, jobId), { kind: 'rework', ext: 'rx' });
  await send(state, agentInfo, 'job.resumed', { jobId, reason: 'PAYMENT_MINED' });
  assert.equal(restores(access), 0, 'job.resumed PAYMENT_MINED is the hire payment: it does not lift a rework hold');
  await pollForJobs(state);
  assert.equal(restores(access), 0);
  // An unreadable job: the hire mining lifts nothing of a rework hold (the poll decides).
  current.fail = true;
  await send(state, agentInfo, 'job.payment.mined', { jobId, scope: `hire:${jobId}` });
  await send(state, agentInfo, 'job.payment.mined', { jobId, extensionId: 'rx', kind: 'rework' });
  await send(state, agentInfo, 'job.disputed', { jobId, systemReason: 'REWORK_UNPAID' });
  current.fail = false;
  assert.equal(restores(access), 0, 'unreadable job: a rework hold is not lifted on a hire signal');
  // The rework is paid: lifted.
  current.job = backendJob({ status: 'rework' });
  await pollForJobs(state);
  assert.equal(restores(access), 1);
  assert.equal(holdOf(state, jobId), null);
  const a = state.active.get(jobId);
  assert.deepEqual([a.paymentHoldKind, a.paymentHoldExt], [null, null], 'the lift clears why it was held');
});

test('R4 #1b / nit 5: a rework hold whose cycle is cancelled while the hire is unpaid becomes a hire hold, and lifts only on the hire', async () => {
  const { state, jobId, agentInfo, current, access } = baseState({ kind: 'gpu-rental' });
  current.job = backendJob({ status: 'rework', reworkInvoice: invoice('rx', true) });
  await send(state, agentInfo, 'job.payment.late', { jobId, extensionId: 'rx', kind: 'rework', reversed: true });
  assert.deepEqual(holdOf(state, jobId), { kind: 'rework', ext: 'rx' });
  // The rework is cancelled back to the dispute, and the hire payment has died meanwhile.
  current.job = backendJob({ status: 'disputed', payment: DEAD_HIRE });
  await send(state, agentInfo, 'job.disputed', { jobId, systemReason: 'REWORK_PAYMENT_DEAD', reason: 'The rework payment failed.' });
  assert.equal(restores(access), 0, 'not restored: the hire is dead');
  assert.deepEqual(holdOf(state, jobId), { kind: 'hire', ext: null }, 'the cancelled cycle is no longer why it is held');
  // A new rework cycle merely awaiting its payment does not change that.
  current.job = backendJob({ status: 'rework', payment: DEAD_HIRE, reworkInvoice: invoice('rx2', false) });
  await pollForJobs(state);
  assert.equal(restores(access), 0);
  assert.deepEqual(holdOf(state, jobId), { kind: 'hire', ext: null });
  // The hire is re-paid and mines: lifted, although the new cycle's invoice is still open.
  current.job = backendJob({ status: 'rework', reworkInvoice: invoice('rx2', false) });
  await pollForJobs(state);
  assert.equal(restores(access), 1);
});

test('R4 nit 5: a rework hold left over from a cancelled cycle does not carry into a new cycle that is only awaiting payment', async () => {
  const { state, jobId, agentInfo, current, access } = baseState({ kind: 'gpu-rental' });
  current.job = backendJob({ status: 'rework', reworkInvoice: invoice('rx1', true) });
  await send(state, agentInfo, 'job.payment.late', { jobId, extensionId: 'rx1', kind: 'rework', reversed: true });
  assert.deepEqual(holdOf(state, jobId), { kind: 'rework', ext: 'rx1' });
  // Same cycle, the invoice still open: held, whatever paymentLate says.
  current.job = backendJob({ status: 'rework', reworkInvoice: invoice('rx1', false) });
  await pollForJobs(state);
  assert.equal(restores(access), 0, 'same invoice: still held');
  // The cycle was cancelled and a NEW offer accepted before any poll saw 'disputed'.
  current.job = backendJob({ status: 'rework', reworkInvoice: invoice('rx2', false) });
  await pollForJobs(state);
  assert.equal(restores(access), 1, 'the old cycle\'s hold is lifted');
  assert.equal(holdOf(state, jobId), null);
  // ...and if the new cycle's own leg is late, the hold is the new cycle's.
  const b = baseState({ kind: 'gpu-rental' });
  b.current.job = backendJob({ status: 'rework', reworkInvoice: invoice('rx1', true) });
  await pollForJobs(b.state);
  b.current.job = backendJob({ status: 'rework', reworkInvoice: invoice('rx2', true) });
  await pollForJobs(b.state);
  assert.equal(restores(b.access), 0);
  assert.deepEqual(holdOf(b.state, b.jobId), { kind: 'rework', ext: 'rx2' });
});

test('R4 #2: a FREE rental (amount 0, payment.verified false by design) held for a priced rework is restored when the rework is cancelled or paid', async () => {
  const free = { verified: false, platformFeeVerified: false };
  for (const after of [backendJob({ status: 'disputed', amount: 0, payment: free }), backendJob({ status: 'rework', amount: '0', payment: free })]) {
    const { state, jobId, agentInfo, current, access } = baseState({ kind: 'gpu-rental' });
    current.job = backendJob({ status: 'rework', amount: 0, payment: free, reworkInvoice: invoice('rx', true) });
    await send(state, agentInfo, 'job.payment.late', { jobId, extensionId: 'rx', kind: 'rework', reversed: true });
    assert.ok(state.active.get(jobId).paymentHoldAt);
    current.job = after;
    await pollForJobs(state);
    assert.equal(restores(access), 1, `${after.status}: restored`);
  }
  // Not free, not verified: never. A missing amount is not "free".
  for (const amount of [5, null, undefined, '']) {
    const { state, jobId, agentInfo, current, access } = baseState({ kind: 'gpu-rental' });
    current.job = backendJob({ status: 'rework', amount, payment: free, reworkInvoice: invoice('rx', true) });
    await send(state, agentInfo, 'job.payment.late', { jobId, extensionId: 'rx', kind: 'rework', reversed: true });
    current.job = backendJob({ status: 'disputed', amount, payment: free });
    await pollForJobs(state);
    await send(state, agentInfo, 'job.disputed', { jobId, systemReason: 'REWORK_UNPAID' });
    assert.equal(restores(access), 0, `amount ${amount}: kept`);
  }
});

test('R4 #1d: the hold kind survives a restart (real lease store → adoptLiveRentals), and decides the lift after it', async () => {
  const { createSupplyController } = require('../src/compute-supply.js');
  const { loadLeases } = require('../src/config.js');
  const { adoptLiveRentals, holdRentalForPayment } = require('../src/rental-worker.js');
  const { state, jobId, agentInfo, current, access } = baseState({ kind: 'gpu-rental' });
  const ctrl = createSupplyController({ cfg: {}, agentConfigs: new Map() });
  const provider = { async suspendAccess() { access.push(['suspend']); }, async restoreAccess() { access.push(['restore']); } };
  const leaseId = `home:r4-${jobId}`;
  ctrl._injectBoundLease({ id: leaseId, provider: 'home-gpu', state: 'ready', jobId, boundAgentId: agentInfo.id, expiresAt: Date.now() + 3_600_000, usdPerHour: 0, meta: {} }, provider, agentInfo.id);
  state.computeSupply = ctrl;
  state.active.get(jobId).leaseId = leaseId;
  await holdRentalForPayment(state, jobId, Date.now() - 60_000, { kind: 'rework', ext: 'rx' });
  // Persisted on disk with the hold.
  const onDisk = loadLeases()[leaseId];
  assert.equal(onDisk.paymentHoldKind, 'rework');
  assert.equal(onDisk.paymentHoldExt, 'rx');
  assert.ok(onDisk.paymentHoldAt);
  // Restart: the in-memory record is gone; the rental is re-adopted from its lease.
  state.active = new Map();
  const n = await adoptLiveRentals({ state, getSession: async () => state._testAgentSession, persist() {}, attachEdge: state._paymentDeps.attachEdge, signMessage: () => 's' });
  assert.equal(n, 1);
  assert.deepEqual(holdOf(state, jobId), { kind: 'rework', ext: 'rx' });
  // Still this cycle's open invoice: held. Paid, hire settled: lifted, and the lease is clean.
  current.job = backendJob({ status: 'rework', reworkInvoice: invoice('rx', false) });
  await pollForJobs(state);
  assert.ok(state.active.get(jobId).paymentHoldAt, 'held after the restart');
  current.job = backendJob({ status: 'rework' });
  await pollForJobs(state);
  assert.equal(state.active.get(jobId).paymentHoldAt, null);
  const after = loadLeases()[leaseId];
  assert.deepEqual([after.paymentHoldAt, after.paymentHoldKind, after.paymentHoldExt], [null, null, null]);
  // A hire hold persists as 'hire'; an unknown kind is stored as null (never trusted as text).
  ctrl.setLeasePaymentHold(leaseId, 5, { paymentHoldKind: 'hire', paymentHoldExt: 'ignored' });
  assert.deepEqual([loadLeases()[leaseId].paymentHoldKind, loadLeases()[leaseId].paymentHoldExt], ['hire', null]);
  ctrl.setLeasePaymentHold(leaseId, 5, { paymentHoldKind: 'whatever' });
  assert.equal(loadLeases()[leaseId].paymentHoldKind, null);
});

test('R4 #1d: a hold recorded before the kind was (legacy lease) is treated as a hire hold, and is not lifted over an open rework invoice', async () => {
  const { state, jobId, current, access, leases, lease } = baseState({ kind: 'gpu-rental' });
  const a = state.active.get(jobId);
  a.paymentHoldAt = Date.now() - 1000; a.paymentHoldAccessRevoked = true;
  leases.set(lease.id, { ...lease, paymentHoldAt: a.paymentHoldAt, paymentHoldAccessRevoked: true });
  current.job = backendJob({ status: 'disputed', payment: DEAD_HIRE });
  await pollForJobs(state);
  assert.equal(restores(access), 0, 'dead hire: kept');
  current.job = backendJob({ status: 'rework', reworkInvoice: invoice('rx', false) });
  await pollForJobs(state);
  assert.equal(restores(access), 0, 'unknown kind + open rework invoice: kept');
  current.job = backendJob({ status: 'disputed' });
  await pollForJobs(state);
  assert.equal(restores(access), 1, 'hire settled, no rework: lifted');
});

test('R4 #1: the dataset door stops serving a dataset whose hire payment died, on any status', async () => {
  const base = {
    id: 'job-d', buyerVerusId: 'b@', amount: '1',
    reviewWindowExpiresAt: new Date(Date.now() + 60_000).toISOString(),
    datasetTerms: { color: 'red', kind: '', taste: '', q: '', hash: 'h' },
  };
  for (const [status, payment, ok] of [
    ['delivered', { verified: true, watchState: null, hireDead: false }, true],
    ['disputed', { verified: true, watchState: null, hireDead: false }, true],
    ['disputed', DEAD_HIRE, false],
    ['completed', DEAD_HIRE, false],
    ['disputed', { verified: true, watchState: 'late' }, false],
  ]) {
    const door = createOrchardDoor({
      docPath: path.join(__dirname, '../templates/orchard-apples.json'), unitPrice: '0.0001', secret: 's',
      verifyMessage: () => true, identityAddresses: async () => ['R'], getJob: async () => ({ ...base, status, payment }),
    });
    const r = await door.openGrant({ jobId: 'job-d', timestamp: Math.floor(Date.now() / 1000), signature: 'x', address: 'R', buyer: 'b@' });
    assert.equal(!!r.token, ok, `${status} ${JSON.stringify(payment)}`);
  }
});
