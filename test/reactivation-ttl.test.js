'use strict';
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// A home of its own, before cli.js is loaded: it writes the queue to ~/.j41/dispatcher, over the one that is there.
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-reactivation-ttl-'));
test.after(() => fs.rmSync(process.env.HOME, { recursive: true, force: true }));

const { sweepExpiredQueue, hasMemoryHeadroom } = require('../src/cli.js');

test('sweep removes only expired queued jobs (no dispatcher refund)', async () => {
  const now = 100 * 60000;
  const state = {
    reactivationQueue: [
      { job: { id: 'fresh' }, agentId: 'a', pausedAt: 90 * 60000, pauseTtlMin: 60, readyToRespawn: false },
      { job: { id: 'stale' }, agentId: 'a', pausedAt: 20 * 60000, pauseTtlMin: 60, readyToRespawn: false },
    ],
  };
  const deps = { now: () => now };
  const out = await sweepExpiredQueue(state, deps);
  assert.deepStrictEqual(out, ['stale']);
  assert.ok(!state.reactivationQueue.find(e => e.job.id === 'stale'));
  assert.ok(state.reactivationQueue.find(e => e.job.id === 'fresh'));
});

// B2: expired dispute entries emit dispute.surfacing_expired and do NOT log the
// false "platform auto-cancels/refunds" message.
test('B2: expired dispute entry emits dispute.surfacing_expired event', async () => {
  const now = 100 * 60000;
  const emitted = [];
  const state = {
    reactivationQueue: [
      { job: { id: 'dispute-job-abc123' }, agentId: 'a', pausedAt: 10 * 60000, pauseTtlMin: 60, readyToRespawn: true, dispute: true },
    ],
    emitEvent(type, data) { emitted.push({ type, data }); },
  };
  const deps = { now: () => now };
  const out = await sweepExpiredQueue(state, deps);
  assert.deepStrictEqual(out, ['dispute-job-abc123']);
  assert.ok(!state.reactivationQueue.find(e => e.job.id === 'dispute-job-abc123'), 'entry removed');
  assert.ok(emitted.find(e => e.type === 'dispute.surfacing_expired' && e.data.jobId === 'dispute-job-abc123'), 'dispute.surfacing_expired emitted');
});

test('the line about a hire that waited too long names its sovagent in the command, also of an entry that has only its id', async () => {
  const said = [];
  const { log } = console;
  console.log = (line) => said.push(line);
  const old = (id, more) => ({ job: { id }, pausedAt: 0, pauseTtlMin: 60, readyToRespawn: false, ...more });
  try { await sweepExpiredQueue({ reactivationQueue: [old('job-one', { agentId: 'maple' }), old('job-two', { agentInfo: { id: 'birch' } })] }, { now: () => 100 * 60000 }); } finally { console.log = log; }
  assert.match(said[0], /respond-dispute job-one --agent maple --action /);
  assert.match(said[1], /respond-dispute job-two --agent birch --action /);
});

test('B2: expired non-dispute entry does NOT emit dispute.surfacing_expired', async () => {
  const now = 100 * 60000;
  const emitted = [];
  const state = {
    reactivationQueue: [
      { job: { id: 'normal-job-xyz' }, agentId: 'a', pausedAt: 10 * 60000, pauseTtlMin: 60, readyToRespawn: false },
    ],
    emitEvent(type, data) { emitted.push({ type, data }); },
  };
  const deps = { now: () => now };
  const out = await sweepExpiredQueue(state, deps);
  assert.deepStrictEqual(out, ['normal-job-xyz']);
  assert.ok(!emitted.find(e => e.type === 'dispute.surfacing_expired'), 'no dispute event for normal entry');
});

test('hasMemoryHeadroom gates spawns when free RAM is tight', () => {
  const GB = 1024 * 1024 * 1024;
  assert.strictEqual(hasMemoryHeadroom(5 * GB, 2 * GB), true);   // 5 > 2 + 0.5 margin
  assert.strictEqual(hasMemoryHeadroom(2 * GB, 2 * GB), false);  // 2 < 2.5
});
