'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-rental-td-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
process.env.NODE_ENV = 'test';

const {
  handleWebhookEvent,
  stopJobContainer,
  stopJobLocal,
  _cleanupCompletedJobs,
  reconcileOrphanedDisputes,
  queueDisputedJobForRespawn,
} = require('../src/cli.js');

function rentalState({ status = 'in_progress', leaseState = 'ready', expiresAt = 9e15 } = {}) {
  const released = [];
  const stopped = [];
  const startedContainers = [];
  const agentInfo = { id: 'gpu-1', identity: 'gpu-1@', address: 'Rgpu' };
  const container = { stop: async () => { stopped.push('container.stop'); } };
  const lease = { id: 'home:1', jobId: 'job-1', state: leaseState, expiresAt };
  const state = {
    agents: [agentInfo],
    active: new Map([['job-1', {
      kind: 'gpu-rental',
      leaseId: 'home:1',
      agentId: 'gpu-1',
      agentInfo,
      container,
    }]]),
    available: [],
    queue: [],
    seen: new Map(),
    retries: new Map(),
    pendingPayment: new Map(),
    _lastSentStatus: new Map(),
    _lastExtensionCheck: new Map(),
    _pendingWorkspace: new Map(),
    emitEvent() {},
    computeSupply: {
      getLeases() { return [lease]; },
      async releaseLease(l) { released.push(l.id); l.state = 'released'; },
    },
    _testAgentSession: {
      client: {
        async getJob() { return { id: 'job-1', status }; },
      },
    },
  };
  return { state, released, stopped, startedContainers, lease, container };
}

test('stopJobContainer on a gpu-rental releases the lease and does not call container.stop', async () => {
  const { state, released, stopped } = rentalState();
  await stopJobContainer(state, 'job-1');
  assert.deepEqual(released, ['home:1']);
  assert.equal(stopped.length, 0);
  assert.equal(state.active.has('job-1'), false);
  assert.equal(state.available[0] && state.available[0].id, 'gpu-1');
});

test('stopJobLocal on a gpu-rental is the same kind-aware stop (no process.kill)', async () => {
  const { state, released, stopped } = rentalState();
  await stopJobLocal(state, 'job-1');
  assert.deepEqual(released, ['home:1']);
  assert.equal(stopped.length, 0);
  assert.equal(state.active.has('job-1'), false);
});

test('handleWebhookEvent job.cancelled on gpu-rental releases the lease, not container.stop', async () => {
  const { state, released, stopped } = rentalState();
  await handleWebhookEvent(state, 'gpu-1', {
    event: 'job.cancelled',
    data: { jobId: 'job-1' },
  });
  assert.deepEqual(released, ['home:1']);
  assert.equal(stopped.length, 0);
  assert.equal(state.active.has('job-1'), false);
  assert.equal(state.available[0] && state.available[0].id, 'gpu-1');
});

test('cleanup of a delivered gpu-rental with future expiresAt keeps the box (buyer still owns it)', async () => {
  const { state, released, stopped } = rentalState({ status: 'delivered', expiresAt: Date.now() + 60_000 });
  await _cleanupCompletedJobs(state);
  assert.equal(state.active.has('job-1'), true);
  assert.equal(released.length, 0);
  assert.equal(stopped.length, 0);
});

test('cleanup of a cancelled gpu-rental yanks the box without startJobContainer', async () => {
  const { state, released, stopped } = rentalState({ status: 'cancelled', expiresAt: Date.now() + 60_000 });
  await _cleanupCompletedJobs(state);
  assert.equal(state.active.has('job-1'), false);
  assert.deepEqual(released, ['home:1']);
  assert.equal(stopped.length, 0);
});

test('cleanup of a live gpu-rental with an unexpired lease leaves the slot in place', async () => {
  const { state, released } = rentalState({ status: 'in_progress', expiresAt: Date.now() + 60_000 });
  await _cleanupCompletedJobs(state);
  assert.equal(state.active.has('job-1'), true);
  assert.equal(released.length, 0);
});

test('cleanup of a gpu-rental with an expired lease frees the slot', async () => {
  const { state, released } = rentalState({ status: 'in_progress', expiresAt: 1 });
  await _cleanupCompletedJobs(state);
  assert.equal(state.active.has('job-1'), false);
  assert.deepEqual(released, ['home:1']);
});

// A complaint can stay open for as long as the seller doesn't answer it. The machine goes with its lease all the same.
test('a disputed gpu-rental keeps its box until the lease is over, and then it is released, its place is free and nothing starts for it', async () => {
  const running = rentalState({ status: 'disputed', expiresAt: Date.now() + 60_000 });
  await _cleanupCompletedJobs(running.state);
  assert.deepEqual([running.state.active.has('job-1'), running.released], [true, []], 'its buyer has paid for that time');

  const { state, released } = rentalState({ status: 'disputed', expiresAt: 1 });
  await _cleanupCompletedJobs(state);
  assert.deepEqual([state.active.size, released, state.available.map((a) => a.id)], [0, ['home:1'], ['gpu-1']]);
  for (const job of [{ id: 'job-1', status: 'disputed', serviceType: 'gpu-rental' }, { id: 'job-1', status: 'disputed', serviceType: 'api-endpoint' }]) {
    Object.assign(state._testAgentSession.client, { getMyJobs: async ({ status }) => ({ data: status === job.status ? [job] : [] }), getJob: async () => job, getDispute: async () => ({ action: 'pending', deadline_at: new Date(Date.now() + 86_400_000).toISOString() }) });
    const started = [];
    state.reactivationQueue = [];
    const { checked, respawned } = await reconcileOrphanedDisputes(state, { refundLedger: {}, queueDisputedJobForRespawn: async (_, id) => { started.push(id); return { respawned: true }; } });
    assert.deepEqual([checked, respawned, started], [1, 0, []], `${job.serviceType}: a worker for work in words has nothing to do there`);
    await queueDisputedJobForRespawn(state, 'job-1', { agentId: 'gpu-1', respawnReadyResumes: async () => { started.push('webhook'); }, persistReactivationQueue: () => {} });
    assert.deepEqual([started, state.reactivationQueue], [[], []], `${job.serviceType}: nor by the webhook`);
  }
});

// WS4 fix round 1: an early complete ends access immediately (owner 12-05: no refund).
test('handleWebhookEvent job.completed: owned + re-fetched completed → releases the box now', async () => {
  const { state, released, stopped } = rentalState({ status: 'completed', expiresAt: Date.now() + 3 * 3600_000 });
  await handleWebhookEvent(state, 'gpu-1', { event: 'job.completed', data: { jobId: 'job-1' } });
  assert.deepEqual(released, ['home:1']);
  assert.equal(stopped.length, 0);
  assert.equal(state.active.has('job-1'), false);
});

// Fix round 2: ownership bind + re-fetch.
test('job.completed from a foreign agent → no teardown', async () => {
  const { state, released } = rentalState({ status: 'completed', expiresAt: Date.now() + 3 * 3600_000 });
  state.agents.push({ id: 'gpu-2', identity: 'gpu-2@', address: 'Rgpu2' });
  await handleWebhookEvent(state, 'gpu-2', { event: 'job.completed', data: { jobId: 'job-1' } });
  assert.deepEqual(released, []);
  assert.equal(state.active.has('job-1'), true);
});

test('job.completed but J41 says delivered → no teardown', async () => {
  const { state, released } = rentalState({ status: 'delivered', expiresAt: Date.now() + 3 * 3600_000 });
  await handleWebhookEvent(state, 'gpu-1', { event: 'job.completed', data: { jobId: 'job-1' } });
  assert.deepEqual(released, []);
  assert.equal(state.active.has('job-1'), true);
});

test('job.completed with a failed re-fetch → no teardown', async () => {
  const { state, released } = rentalState({ status: 'completed', expiresAt: Date.now() + 3 * 3600_000 });
  state._testAgentSession.client.getJob = async () => { throw new Error('J41 down'); };
  await handleWebhookEvent(state, 'gpu-1', { event: 'job.completed', data: { jobId: 'job-1' } });
  assert.deepEqual(released, []);
  assert.equal(state.active.has('job-1'), true);
});

test('the poll path tears a completed gpu-rental down too (released now, not at expiresAt)', async () => {
  const { pollForJobs } = require('../src/cli.js');
  const { state, released, stopped } = rentalState({ status: 'completed', expiresAt: Date.now() + 3 * 3600_000 });
  state._testAgentSession.client.getMyJobs = async () => ({ data: [] });
  state.reactivationQueue = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  const lines = [];
  console.log = console.warn = console.error = (...a) => lines.push(a.join(' '));
  try { await pollForJobs(state); } finally { Object.assign(console, orig); }
  assert.deepEqual(released, ['home:1'], lines.join('\n'));
  assert.equal(stopped.length, 0);
  assert.equal(state.active.has('job-1'), false);
  assert.ok(!lines.some((l) => /jail runs until expiresAt/.test(l)));
});

test('the poll path leaves a delivered gpu-rental with time left running', async () => {
  const { pollForJobs } = require('../src/cli.js');
  const { state, released } = rentalState({ status: 'delivered', expiresAt: Date.now() + 3 * 3600_000 });
  state._testAgentSession.client.getMyJobs = async () => ({ data: [] });
  state.reactivationQueue = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = () => {};
  try { await pollForJobs(state); } finally { Object.assign(console, orig); }
  assert.deepEqual(released, []);
  assert.equal(state.active.has('job-1'), true);
});
