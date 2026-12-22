'use strict';
// Final review, lane B:
//  - I1: the poll timer, the WS-triggered poll and the webhook receiver were live before crash
//    recovery ran. A job started in that window (a stranded revival, a paid start) was then taken
//    for an orphan by recovery: its container removed, a refund queued, its row dropped. Now the
//    poll and every job webhook wait for `state.bootRecovered`, and recovery skips any job this
//    dispatcher is running or starting.
//  - I2: crash orphans recovery KEEPS in active-jobs.json (no refund row could be written) were
//    erased by the next persistActiveJobs(state.active). They now survive every write.
//
// HOME is sandboxed before cli.js is required (same pattern as crash-recovery-ledger.test.js).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-boot-gate-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
process.env.NODE_ENV = 'test';

const dispDir = path.join(TEST_HOME, '.j41', 'dispatcher');
fs.mkdirSync(dispDir, { recursive: true });
const ACTIVE = path.join(dispDir, 'active-jobs.json');
const LEDGER = path.join(dispDir, 'pending-refunds.json');

const cli = require('../src/cli.js');
const config = require('../src/config.js');

const CLI_SRC = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8');

function orphanRow(id) {
  return {
    agentId: 'agent-bg', pid: null, startedAt: 1, jobAmount: 5, buyerPayAddress: `iBuyer-${id}`,
    buyerVerusId: 'buyer-bg@', currency: 'VRSCTEST', agentInfoId: 'agent-bg', reworkCount: 0,
  };
}

async function quietly(fn) {
  const lines = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  console.log = (...a) => lines.push(a.join(' '));
  console.warn = (...a) => lines.push(a.join(' '));
  console.error = (...a) => lines.push(a.join(' '));
  try { await fn(); } finally { Object.assign(console, orig); }
  return lines;
}

function resetFiles({ active, ledger }) {
  fs.writeFileSync(ACTIVE, JSON.stringify(active, null, 2));
  if (ledger === undefined) fs.rmSync(LEDGER, { force: true });
  else fs.writeFileSync(LEDGER, ledger);
  for (const f of fs.readdirSync(dispDir)) if (f.startsWith('pending-refunds.json.lock')) fs.rmSync(path.join(dispDir, f), { force: true, recursive: true });
  config.setKeptCrashOrphans(new Map());
}

function recoveryState({ calls, active = new Map(), starting = null }) {
  return {
    agents: [{ id: 'agent-bg', identity: 'seller-bg@', iAddress: 'iSellerBg', wif: 'wif-bg' }],
    agentSessions: new Map(),
    reactivationQueue: [],
    disputePolicy: new Map(),
    active,
    ...(starting ? { _startingJobs: starting } : {}),
    emitEvent: () => {},
    _testAgentSession: {
      client: {
        getJob: async (id) => { calls.push(id); return { id, serviceType: 'gpu-rental', status: 'in_progress', amount: 5, buyerPayAddress: `iBuyer-${id}`, buyerVerusId: 'buyer-bg@' }; },
        sendChatMessage: async () => {},
      },
    },
  };
}

// ── I1: crash recovery leaves this dispatcher's own jobs alone ──

test('I1: recovery never treats a job this dispatcher is running as an orphan (no refund, no fetch, row kept)', async () => {
  resetFiles({ active: { 'job-live-0001': orphanRow('job-live-0001'), 'job-dead-0002': orphanRow('job-dead-0002') }, ledger: undefined });
  const calls = [];
  const live = { agentId: 'agent-bg', startedAt: 2, jobAmount: 7, agentInfoId: 'agent-bg', buyerPayAddress: 'iBuyer-live' };
  const state = recoveryState({ calls, active: new Map([['job-live-0001', live]]) });
  await quietly(() => cli.handleCrashRecovery(state));
  const ledger = JSON.parse(fs.readFileSync(LEDGER, 'utf8'));
  assert.equal(ledger['job-live-0001'], undefined, 'no refund is queued for a running job');
  assert.equal(ledger['job-dead-0002'] && ledger['job-dead-0002'].status, 'pending_approval', 'a real orphan still is');
  assert.deepEqual(calls, ['job-dead-0002'], 'the running job is not even classified');
  const file = JSON.parse(fs.readFileSync(ACTIVE, 'utf8'));
  assert.ok(file['job-live-0001'], 'the running job keeps its row');
  assert.equal(file['job-live-0001'].jobAmount, 7, 'written from its live record');
  assert.equal(file['job-dead-0002'], undefined, 'the refunded orphan leaves active-jobs');
});

test('I1: recovery never treats a job being started as an orphan; its row stays for the next boot', async () => {
  resetFiles({ active: { 'job-strt-0003': orphanRow('job-strt-0003') }, ledger: undefined });
  const calls = [];
  const state = recoveryState({ calls, starting: new Set(['job-strt-0003']) });
  await quietly(() => cli.handleCrashRecovery(state));
  assert.deepEqual(calls, []);
  const ledger = fs.existsSync(LEDGER) ? JSON.parse(fs.readFileSync(LEDGER, 'utf8')) : {};
  assert.equal(ledger['job-strt-0003'], undefined, 'no refund queued while it is being started');
  assert.ok(JSON.parse(fs.readFileSync(ACTIVE, 'utf8'))['job-strt-0003'], 'kept: if its start fails, the next boot decides it');
});

// ── I1: the poll and the webhooks wait for recovery ──

function pollState(bootRecovered) {
  const sessions = [];
  const agentInfo = { id: 'agent-poll', identity: 'agent-poll@', address: 'Rpoll', iAddress: 'iPoll', wif: 'x' };
  const state = {
    agents: [agentInfo],
    active: new Map(),
    seen: new Map(),
    queue: [],
    available: [agentInfo],
    pendingPayment: new Map(),
    retries: new Map(),
    capabilities: new Map(),
    emitEvent() {},
    _lastSentStatus: new Map(),
    _lastExtensionCheck: new Map(),
    _pendingWorkspace: new Map(),
    reactivationQueue: [],
    agentSessions: new Map(),
    get _testAgentSession() {
      sessions.push(Date.now());
      return {
        client: {
          async getMyJobs() { return { data: [] }; },
          async getJob(id) { return { id, status: 'in_progress', payment: { verified: true } }; },
          async getExtensions() { return []; },
        },
      };
    },
  };
  if (bootRecovered !== undefined) state.bootRecovered = bootRecovered;
  return { state, sessions };
}

test('I1: pollForJobs does nothing until crash recovery has finished', async () => {
  const { state, sessions } = pollState(false);
  await quietly(() => cli.pollForJobs(state));
  assert.equal(sessions.length, 0, 'no agent session, no job list, nothing started');
});

test('I1: pollForJobs runs once crash recovery has finished', async () => {
  const { state, sessions } = pollState(true);
  await quietly(() => cli.pollForJobs(state));
  assert.ok(sessions.length > 0, 'the poll reached the platform');
});

test('I1: a job webhook during boot is held, then replayed in order once recovery has finished', async () => {
  const { state } = pollState(false);
  const seen = [];
  state.agents[0].id = 'agent-wh';
  Object.defineProperty(state, '_testAgentSession', {
    get() {
      return { client: { async getJob(id) { seen.push(id); return { id, status: 'accepted', payment: {} }; } } };
    },
  });
  await quietly(async () => {
    await cli.handleWebhookEvent(state, 'agent-wh', { event: 'job.started', data: { jobId: 'job-wh-0001' } });
    await cli.handleWebhookEvent(state, 'agent-wh', { event: 'job.started', data: { jobId: 'job-wh-0002' } });
  });
  assert.deepEqual(seen, [], 'nothing is read or started during boot');
  assert.equal(state._bootDeferred.length, 2);
  await quietly(() => cli.finishBootRecovery(state));
  assert.equal(state.bootRecovered, true);
  assert.deepEqual(seen, ['job-wh-0001', 'job-wh-0002'], 'replayed in arrival order');
  assert.deepEqual(state._bootDeferred, []);
});

test('I1: proxy.access_revoked is never held (it starts nothing, and a revoked buyer must not keep access through a boot)', async () => {
  const { state } = pollState(false);
  state.agents[0].id = 'agent-px';
  let revoked = 0;
  state.proxyContext = { onApiAccessRevoke: () => { revoked++; } };
  await quietly(() => cli.handleWebhookEvent(state, 'agent-px', { event: 'proxy.access_revoked', data: { buyerVerusId: 'b@', sessionId: 's' } }));
  assert.equal((state._bootDeferred || []).length, 0, 'not held');
});

test('I1: a held webhook queue is bounded', async () => {
  const { state } = pollState(false);
  state.agents[0].id = 'agent-cap';
  const lines = await quietly(async () => {
    for (let i = 0; i < cli.BOOT_DEFER_MAX + 5; i++) {
      await cli.handleWebhookEvent(state, 'agent-cap', { event: 'job.started', data: { jobId: `job-cap-${i}` } });
    }
  });
  assert.equal(state._bootDeferred.length, cli.BOOT_DEFER_MAX);
  assert.ok(lines.some((l) => /held-event queue is full/.test(l)), 'the overflow is said');
});

test('I1 wiring: start begins with bootRecovered false and opens the gate after recovery and re-adoption, before the first poll', () => {
  const start = CLI_SRC.slice(CLI_SRC.indexOf(".command('start')"), CLI_SRC.indexOf(".command('encrypt-keys')"));
  assert.match(start, /bootRecovered:\s*false/, 'the state literal starts closed');
  const recovery = start.indexOf('await handleCrashRecovery(state);');
  const adopt = start.indexOf('await readoptLiveRentals(state)', recovery);
  const open = start.indexOf('await finishBootRecovery(state);');
  const firstPoll = start.indexOf('await pollForJobs(state);');
  assert.ok(recovery > 0 && adopt > recovery, 'recovery, then re-adoption');
  assert.ok(open > adopt, 'the gate opens after both');
  assert.ok(firstPoll > open, 'and before the initial poll');
});

// ── I2: kept crash orphans survive every later write ──

test('I2: an orphan kept for the next boot survives the next job start (persistActiveJobs of a new map)', async () => {
  resetFiles({ active: { 'job-kept-0001': orphanRow('job-kept-0001') }, ledger: '{ torn' });
  const calls = [];
  await quietly(() => cli.handleCrashRecovery(recoveryState({ calls })));
  assert.ok(JSON.parse(fs.readFileSync(ACTIVE, 'utf8'))['job-kept-0001'], 'kept by recovery (ledger unwritable)');
  config.persistActiveJobs(new Map([['job-new-0002', { agentId: 'agent-bg', startedAt: 3, jobAmount: 1, agentInfoId: 'agent-bg' }]]));
  const file = JSON.parse(fs.readFileSync(ACTIVE, 'utf8'));
  assert.ok(file['job-new-0002'], 'the new job is written');
  assert.ok(file['job-kept-0001'], 'the kept orphan is still there');
  assert.equal(file['job-kept-0001'].jobAmount, 5, 'with what its refund needs');
  assert.equal(file['job-kept-0001'].buyerPayAddress, 'iBuyer-job-kept-0001');
  config.persistActiveJobs(new Map());
  assert.ok(JSON.parse(fs.readFileSync(ACTIVE, 'utf8'))['job-kept-0001'], 'and after the job stops');
});

test('I2: a kept orphan that becomes active again is owned by its live row, and leaves with it', () => {
  config.setKeptCrashOrphans(new Map([['job-rev-0001', orphanRow('job-rev-0001')]]));
  config.persistActiveJobs(new Map([['job-rev-0001', { agentId: 'agent-bg', startedAt: 9, jobAmount: 8, agentInfoId: 'agent-bg' }]]));
  assert.equal(JSON.parse(fs.readFileSync(ACTIVE, 'utf8'))['job-rev-0001'].jobAmount, 8, 'the live row wins');
  config.persistActiveJobs(new Map());
  assert.equal(JSON.parse(fs.readFileSync(ACTIVE, 'utf8'))['job-rev-0001'], undefined, 'gone once the revived job ends');
});

test('I2: the next boot decides the kept rows again; refunded ones are no longer kept', async () => {
  resetFiles({ active: { 'job-k2-0001': orphanRow('job-k2-0001') }, ledger: '{ torn' });
  const calls = [];
  await quietly(() => cli.handleCrashRecovery(recoveryState({ calls })));
  assert.deepEqual(config.keptCrashOrphanIds(), ['job-k2-0001']);
  fs.writeFileSync(LEDGER, '{}'); // repaired
  await quietly(() => cli.handleCrashRecovery(recoveryState({ calls })));
  assert.equal(JSON.parse(fs.readFileSync(LEDGER, 'utf8'))['job-k2-0001'].status, 'pending_approval');
  assert.deepEqual(config.keptCrashOrphanIds(), []);
  config.persistActiveJobs(new Map());
  assert.deepEqual(JSON.parse(fs.readFileSync(ACTIVE, 'utf8')), {});
});
