'use strict';
const test = require('node:test');
const assert = require('node:assert');
process.env.NODE_ENV = 'test';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// A home of its own, before cli.js is loaded: it writes the queue to ~/.j41/dispatcher, over the one that is there.
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-reactivation-schedule-'));
test.after(() => fs.rmSync(process.env.HOME, { recursive: true, force: true }));

const { respawnReadyResumes } = require('../src/cli.js');
const setAside = require('../src/set-aside.js');

test('respawns ready resumes oldest-first, respects capacity, dequeues on success', async () => {
  const started = [];
  const state = {
    active: new Map([['busy', {}]]),   // 1 slot used
    reactivationQueue: [
      { job: { id: 'r2' }, agentId: 'a', pausedAt: 2000, pauseTtlMin: 60, readyToRespawn: true },
      { job: { id: 'r1' }, agentId: 'a', pausedAt: 1000, pauseTtlMin: 60, readyToRespawn: true },
      { job: { id: 'notready' }, agentId: 'a', pausedAt: 500, pauseTtlMin: 60, readyToRespawn: false },
    ],
  };
  const deps = {
    startJob: async (st, job) => { started.push(job.id); st.active.set(job.id, {}); },
    findAgentById: () => ({ id: 'a' }),
    maxAgents: 3, // 3 slots total, 1 used → room for 2
  };

  const n = await respawnReadyResumes(state, deps);

  assert.strictEqual(n, 2);
  assert.deepStrictEqual(started, ['r1', 'r2']);              // oldest-first
  assert.ok(!state.reactivationQueue.find(e => e.job.id === 'r1')); // dequeued
  assert.ok(!state.reactivationQueue.find(e => e.job.id === 'r2'));
  assert.ok(state.reactivationQueue.find(e => e.job.id === 'notready')); // untouched
});

test('one that has a worker already leaves the list, one whose worker is still being ended stays, and neither holds up the others', async () => {
  const entry = (id, pausedAt) => ({ job: { id }, agentId: 'a', pausedAt, pauseTtlMin: 60, readyToRespawn: true });
  const state = { active: new Map([['works', {}], ['leaves', { _setAside: true }]]), reactivationQueue: [entry('works', 1), entry('leaves', 2), entry('waits', 3)] };
  const started = [];
  await respawnReadyResumes(state, { startJob: async (st, job) => { started.push(job.id); st.active.set(job.id, {}); }, findAgentById: () => ({ id: 'a' }), maxAgents: 5 });
  assert.deepStrictEqual([started, state.reactivationQueue.map((e) => e.job.id)], [['waits'], ['leaves']]);
});

test('two passes at once, and a start that takes its time: no more go on than there are places', async () => {
  const entry = (id, pausedAt) => ({ job: { id }, agentId: 'a', pausedAt, pauseTtlMin: 60, readyToRespawn: true });
  const state = { active: new Map(), reactivationQueue: [entry('r1', 1), entry('r2', 2)] };
  const started = [];
  let runs;
  const isUp = new Promise((go) => { runs = go; });
  const deps = { startJob: async (st, job) => { started.push(job.id); await isUp; st.active.set(job.id, {}); }, findAgentById: () => ({ id: 'a' }), maxAgents: 1 };
  const passes = [respawnReadyResumes(state, deps), respawnReadyResumes(state, deps)];
  assert.deepStrictEqual([started, setAside.fullForNewHires(state, 1), setAside.fullForNewHires(state, 2)], [['r1'], true, false], 'the one that is being started has its place already');
  runs();
  assert.deepStrictEqual(await Promise.all(passes), [1, 0]);
  assert.deepStrictEqual([started, state.reactivationQueue.map((e) => e.job.id)], [['r1'], ['r2']]);
});

test('does nothing when at capacity', async () => {
  const state = {
    active: new Map([['a', {}], ['b', {}]]),
    reactivationQueue: [{ job: { id: 'r1' }, agentId: 'a', pausedAt: 1, pauseTtlMin: 60, readyToRespawn: true }],
  };
  const n = await respawnReadyResumes(state, { startJob: async () => { throw new Error('should not start'); }, findAgentById: () => ({}), maxAgents: 2 });
  assert.strictEqual(n, 0);
});

// C2 money-safety: startJobContainer swallows its own boot errors (returns without
// adding the job to state.active). The placement check must detect this and re-queue
// the entry so the paid job is not silently dropped.
test('re-queues entry when startJob returns without placing the job in state.active', async () => {
  const state = {
    active: new Map(),
    reactivationQueue: [
      { job: { id: 'r1' }, agentId: 'a', pausedAt: 1000, pauseTtlMin: 60, readyToRespawn: true },
    ],
  };
  const deps = {
    // Simulates startJobContainer swallowing a boot failure: returns normally but
    // never inserts into state.active.
    startJob: async () => { /* no-op — job NOT placed */ },
    findAgentById: () => ({ id: 'a' }),
    maxAgents: 3,
  };

  const n = await respawnReadyResumes(state, deps);

  assert.strictEqual(n, 0, 'count must be 0 — no successful placement');
  assert.strictEqual(state.reactivationQueue.length, 1, 'entry must be re-queued');
  assert.strictEqual(state.reactivationQueue[0].job.id, 'r1');
});
