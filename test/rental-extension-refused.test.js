'use strict';
// Final review B-I4 (ruling R3-2): a rental extension is decided by the JOB, not by state.active.
//
// With the compute supply refused (its boot pass stopped) nothing is adopted, and a failed boot
// re-adoption leaves a rental unadopted too. handleExtensionRequest chose the rental branch only on
// state.active's kind === 'gpu-rental', so such a rental's extension went to the labour gate, which
// approves on host capacity alone: an approval creates the invoice, and a sub-period amount is then
// paid and credits nothing. Now: a lease for this job on the controller (the refused state loads
// them), an adopted rental, or a rental job → decideRentalExtension on that lease; no controller or
// no lease for a rental job → reject. Never the labour gate.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-rental-ext-refused-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
process.env.NODE_ENV = 'test';
const config = require('../src/config');
const supply = require('../src/compute-supply');
const { saidPaid } = require('./helpers/said-paid');

// A stand-in home-gpu provider (this test process only): no Docker.
require('../src/providers').registerProvider('home-gpu', () => ({
  get capabilities() { return { canProvision: true, canSsh: true, isElastic: false }; },
  async probe() { return { healthy: true, paused: false }; },
  async release(l) { return { ...l, state: 'released' }; },
  async freeze() {}, async unfreeze() {},
  async sweepOrphanJails() { return { removed: [], failed: [] }; },
}));

const cli = require('../src/cli.js');
const { handleExtensionRequest } = cli;

const HOUR = 3600_000;
const AGENT = { id: 'gpu-1' };
const rentalLease = (id, jobId, extra = {}) => ({
  id, provider: 'home-gpu', state: 'ready', jobId, boundAgentId: 'gpu-1',
  expiresAt: Date.now() + HOUR, usdPerHour: 0, meta: {},
  rentalPeriodAmount: 2, rentalPeriodMin: 60, ...extra,
});

async function refusedController(leases) {
  fs.mkdirSync(path.dirname(config.LEASES_PATH), { recursive: true });
  // the bad lease comes first, so the pass stops before it reaches the rental
  fs.writeFileSync(config.LEASES_PATH, JSON.stringify({ 'old:bad': rentalLease('old:bad', 'job-bad', { provider: 'bogus' }), ...leases }));
  fs.writeFileSync(config.ACTIVE_JOBS_PATH, '{}');
  const ctrl = supply.createSupplyController({ cfg: { compute: { enabled: true, max_usd_per_hour: 5, providers: {} } }, agentConfigs: new Map(), lookAtEnd: saidPaid(async () => []) });
  await quietly(() => assert.rejects(() => ctrl.releaseOrphansOnBoot()));
  assert.ok(ctrl.bootInputProblem(), 'the controller is refused');
  return ctrl;
}

async function quietly(fn) {
  const lines = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = (...a) => lines.push(a.join(' '));
  try { return { value: await fn(), lines }; } finally { Object.assign(console, orig); }
}

function stateFor({ ctrl = null, job = { id: 'job-r' }, kind } = {}) {
  const answers = { approve: [], reject: [] };
  const state = {
    agents: [AGENT],
    active: new Map([[job.id, { agentId: AGENT.id, agentInfo: AGENT, job, ...(kind ? { kind } : {}) }]]),
    // another job waits, so the labour gate would only queue the extension (no answer at all)
    queue: [{ id: 'waiting-job' }],
    ...(ctrl ? { computeSupply: ctrl } : {}),
    _testAgentSession: {
      client: {
        rejectExtension: async (_j, x) => { answers.reject.push(x); },
        getExtensions: async () => [],
      },
      approveMore: async (_j, { id, maxAmount }) => { answers.approve.push(id); answers.most = maxAmount; },
    },
  };
  return { state, answers };
}

test('B-I4: refused controller, rental not adopted (no kind on the active entry) — a sub-period amount is rejected by the rental rules', async () => {
  const ctrl = await refusedController({ 'home:r': rentalLease('home:r', 'job-r') });
  assert.ok(ctrl.getLeases().some((l) => l.jobId === 'job-r'), 'the refused state loaded the lease');
  const { state, answers } = stateFor({ ctrl });
  const { value } = await quietly(() => handleExtensionRequest(state, 'job-r', 'ext-sub-period', AGENT, 1));
  assert.deepEqual(answers.reject, ['ext-sub-period'], 'one period costs 2: 1 buys nothing');
  assert.deepEqual(answers.approve, []);
  assert.notEqual(value && value.deferred, true, 'not queued by the labour gate');
});

test('B-I4: refused controller, rental not adopted — a whole-period amount is approved on the lease\'s price', async () => {
  const ctrl = await refusedController({ 'home:r2': rentalLease('home:r2', 'job-r2') });
  const { state, answers } = stateFor({ ctrl, job: { id: 'job-r2' } });
  await quietly(() => handleExtensionRequest(state, 'job-r2', 'ext-two-periods', AGENT, 4));
  assert.deepEqual([answers.approve, answers.most], [['ext-two-periods'], 4], 'and for no more than it was decided on');
  assert.deepEqual(answers.reject, []);
});

test('B-I4: a rental job with no controller, or no lease for it, is rejected — never the labour gate', async () => {
  // job-g1: the job says it is a rental (isGpuRentalJob); job-g2: its agent is a rental slot (the
  // same rule startJobOrRental starts a job as a rental by)
  for (const [job, services] of [[{ id: 'job-g1', serviceType: 'gpu-rental' }, []], [{ id: 'job-g2', serviceId: 'svc-unknown' }, [{ id: 'svc-gpu', serviceType: 'gpu-rental' }]]]) {
    const { state, answers } = stateFor({ job });
    state.capabilities = new Map([[AGENT.id, { services }]]);
    await quietly(() => handleExtensionRequest(state, job.id, `ext-${job.id}`, AGENT, 4));
    assert.deepEqual(answers.reject, [`ext-${job.id}`], `${job.id}: no controller → reject`);
    assert.deepEqual(answers.approve, []);
  }
  const ctrl = await refusedController({ 'home:other': rentalLease('home:other', 'job-other') });
  const { state, answers } = stateFor({ ctrl, job: { id: 'job-g3', serviceType: 'gpu-rental' } });
  await quietly(() => handleExtensionRequest(state, 'job-g3', 'ext-g3', AGENT, 4));
  assert.deepEqual(answers.reject, ['ext-g3'], 'a controller with no lease for this job → reject');
});

test('B-I4: an adopted rental (kind gpu-rental) still decides on its lease', async () => {
  const ctrl = await refusedController({ 'home:r3': rentalLease('home:r3', 'job-r3') });
  const { state, answers } = stateFor({ ctrl, job: { id: 'job-r3' }, kind: 'gpu-rental' });
  state.active.get('job-r3').leaseId = 'home:r3';
  await quietly(() => handleExtensionRequest(state, 'job-r3', 'ext-r3', AGENT, 1));
  assert.deepEqual(answers.reject, ['ext-r3']);
});

test('B-I4 control: a labour job (no lease, not a rental) still goes to the labour gate', async () => {
  const ctrl = await refusedController({ 'home:r4': rentalLease('home:r4', 'job-r4') });
  const { state, answers } = stateFor({ ctrl, job: { id: 'job-labour', serviceType: 'agent' } });
  const { value } = await quietly(() => handleExtensionRequest(state, 'job-labour', 'ext-labour', AGENT, 1));
  assert.deepEqual(value, { deferred: true }, 'queued behind the waiting job, as before');
  assert.deepEqual(answers.approve, []);
  assert.deepEqual(answers.reject, []);
});
