'use strict';
// Final review (ledger 169/173): the expired rentals of one pass are asked about paid time one
// after another. Each ask had its own 30 s bound, so a hung platform held a pass for N x 30 s
// (twice at boot). One deadline now covers a pass: boot (shared by every controller of the boot),
// the reconcile tick, and the cleanup. A lease reached after it ran out is not asked on that pass:
// it is 'wait' (kept), asked on the next pass, on the same grace clock.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-expiry-budget-'));
process.env.HOME = HOME; os.homedir = () => HOME;
process.env.NODE_ENV = 'test'; // N3: the cleanup test requires cli.js
const { registerProvider } = require('../src/providers');
const supply = require('../src/compute-supply');
const { NO_ANSWER_WAIT_MS } = require('../src/rental-end');
const { saidPaid } = require('./helpers/said-paid');
const config = require('../src/config');
const { rentalExpiryVerdict } = require('../src/rental-worker');

const released = [];
registerProvider('fake-budget', () => ({
  release: async (l) => { released.push(l.id); },
  probe: async () => ({ healthy: true }),
}));

const T0 = 1_900_000_000_000;
function writeExpired(n) {
  const m = new Map();
  for (let i = 1; i <= n; i++) {
    m.set(`L${i}`, { id: `L${i}`, provider: 'fake-budget', state: 'ready', jobId: `job-${i}`, expiresAt: T0 - 60_000, boundAgentId: null });
  }
  config.persistLeases(m);
}
const quiet = async (fn) => { const w = console.warn; const e = console.error; console.warn = () => {}; console.error = () => {}; try { return await fn(); } finally { console.warn = w; console.error = e; } };
const cfg = { compute: { enabled: true, providers: [] } };
// A clock that moves with real time (the budget is spent by real waiting), offset to T0.
const START = Date.now();
const moving = (offset = 0) => () => T0 + offset + (Date.now() - START);
// The ask timers are unref'd (they must not hold a daemon open); keep the test's loop alive.
const keepAlive = setInterval(() => {}, 1000);
test.after(() => clearInterval(keepAlive));

test('boot: a hung platform holds the boot pass for one budget, not one bound per lease', async () => {
  writeExpired(3);
  released.length = 0;
  const asked = [];
  const ctrl = supply.createSupplyController({ cfg, agentConfigs: new Map(), now: moving(),
    lookAtEnd: saidPaid((l) => { asked.push(l.jobId); return new Promise(() => {}); }),
    expiryVerifyTimeoutMs: 200, expiryPassBudgetMs: 300 });
  const t0 = Date.now();
  await quiet(() => ctrl.releaseOrphansOnBoot(() => false));
  const took = Date.now() - t0;
  assert.ok(took < 500, `took ${took} ms (3 x 200 ms before)`);
  assert.deepEqual(asked, ['job-1', 'job-2'], 'the third is not asked once the pass is out of time');
  assert.deepEqual(released, [], 'unanswered is kept, never released');
  assert.equal(ctrl.getLeases().filter((l) => l.state === 'ready').length, 3);
});

test('boot: a budget the caller already spent (the first controller of the boot) asks nothing more', async () => {
  writeExpired(2);
  const asked = [];
  const ctrl = supply.createSupplyController({ cfg, agentConfigs: new Map(), now: moving(),
    lookAtEnd: saidPaid((l) => { asked.push(l.jobId); return []; }), expiryVerifyTimeoutMs: 200 });
  await quiet(() => ctrl.releaseOrphansOnBoot(() => false, { expiryBudget: { deadlineAt: moving()() - 1 } }));
  assert.deepEqual(asked, []);
  assert.equal(ctrl.getLeases().filter((l) => l.state === 'ready').length, 2, 'kept: asked on the next pass');
  await quiet(() => ctrl.reconcileTick()); // the tick has its own budget: asked now, nothing paid
  assert.deepEqual(asked, ['job-1', 'job-2']);
});

test('reconcile tick: one budget for the tick', async () => {
  writeExpired(3);
  let ask = async () => { throw new Error('down'); };
  const asked = [];
  const ctrl = supply.createSupplyController({ cfg, agentConfigs: new Map(), now: moving(),
    lookAtEnd: saidPaid((l) => { asked.push(l.jobId); return ask(l); }), expiryVerifyTimeoutMs: 200, expiryPassBudgetMs: 300 });
  await quiet(() => ctrl.releaseOrphansOnBoot(() => false));
  asked.length = 0;
  ask = () => new Promise(() => {});
  const t0 = Date.now();
  await quiet(() => ctrl.reconcileTick());
  assert.ok(Date.now() - t0 < 500);
  assert.deepEqual(asked, ['job-1', 'job-2']);
});

test('cleanup: rentalExpiryVerdict hands the pass budget to the controller (and the cleanup makes one per pass)', async () => {
  const seen = [];
  const lease = { id: 'L9', jobId: 'job-9', state: 'ready' };
  const state = { computeSupply: { getLeases: () => [lease], expiryVerdict: async (l, o) => { seen.push(o && o.budget); return 'wait'; } } };
  const budget = { deadlineAt: 123 };
  assert.equal(await rentalExpiryVerdict(state, 'job-9', { leaseId: 'L9' }, { budget }), 'wait');
  assert.equal(seen[0], budget);
  const CLI = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
  const fn = CLI.slice(CLI.indexOf('async function _cleanupCompletedJobs(state)'), CLI.indexOf("if (RUNTIME === 'local') {\n      // Local mode: check if child process exited"));
  // N3: the rentals are visited first, starting where the previous pass ran out of time.
  assert.match(fn, /let expiryBudget = null;[^\n]*\n[^\n]*\n\s*for \(const jobId of rotateFrom\(rentalIds, state\._rentalExpiryResumeAt\)\)/);
  assert.match(fn, /if \(!expiryBudget\) expiryBudget = expiryPassBudget\(\);\n\s*const verdict = await rentalExpiryVerdict\(state, jobId, active, \{ budget: expiryBudget \}\);/);
  // boot: both controllers of a boot share one budget
  assert.match(CLI, /state\._bootExpiryBudget = require\('\.\/compute-supply'\)\.expiryPassBudget\(\);\n\s*await createSupplyController\(\{ cfg, agentConfigs: new Map\(\) \}\)\.releaseOrphansOnBoot\(undefined, \{ expiryBudget: state\._bootExpiryBudget \}\);/);
  assert.match(CLI, /maybeStartComputeSupply\(\{ cfg: cfgForHealth, agentConfigs, expiryBudget: state\._bootExpiryBudget \|\| null \}\)/);
});

// ── N3 (hire-duration Task 2, carried): rotation, and no lease goes that was not asked about ──
//
// With many expired leases and a slow platform, the per-pass deadline meant the leases late in the
// list were never asked, and were released without that. Now each pass starts at the lease the previous
// pass ran out of time for, and a lease is released only by a pass that asked about it.

// A clock the test moves. Each ask takes 5 s of it and fails, so a 1 s budget asks one lease a pass.
function slowPlatform(asked, clock) {
  return (l) => { asked.push(l.jobId); clock.t += 5_000; throw new Error('down'); };
}

test('N3: a lease the pass ran out of time for is never released unasked', async () => {
  writeExpired(3);
  released.length = 0;
  const clock = { t: T0 };
  const asked = [];
  const ctrl = supply.createSupplyController({ cfg, agentConfigs: new Map(), now: () => clock.t,
    lookAtEnd: saidPaid(slowPlatform(asked, clock)), expiryVerifyTimeoutMs: 1_000, expiryPassBudgetMs: 0 });
  await quiet(() => ctrl.releaseOrphansOnBoot(() => false)); // no time at all: every lease skipped
  clock.t += NO_ANSWER_WAIT_MS + 60_000;
  await quiet(() => ctrl.reconcileTick()); // skipped again, past what would have been the grace
  assert.deepEqual(asked, [], 'nothing was asked');
  assert.deepEqual(released, [], 'so nothing is released on the local expiry');
  assert.equal(ctrl.getLeases().filter((l) => l.state === 'ready').length, 3);
});

test('N3: each reconcile tick starts at the lease the previous pass ran out of time for', async () => {
  writeExpired(3);
  released.length = 0;
  const clock = { t: T0 };
  const asked = [];
  const ctrl = supply.createSupplyController({ cfg, agentConfigs: new Map(), now: () => clock.t,
    lookAtEnd: saidPaid(slowPlatform(asked, clock)), expiryVerifyTimeoutMs: 1_000, expiryPassBudgetMs: 1_000 });
  await quiet(() => ctrl.releaseOrphansOnBoot(() => false));
  assert.deepEqual(asked, ['job-1'], 'boot: one ask fits the budget');
  for (let i = 0; i < 3; i++) await quiet(() => ctrl.reconcileTick());
  assert.deepEqual(asked, ['job-1', 'job-2', 'job-3', 'job-1'], 'every lease is asked in turn, not job-1 every time');
  assert.deepEqual(released, []);
});

test('N3: a lease that nobody answers about goes once its time to wait is over, each on the pass that asked about it last', async () => {
  writeExpired(3);
  released.length = 0;
  const clock = { t: T0 };
  const asked = [];
  const ctrl = supply.createSupplyController({ cfg, agentConfigs: new Map(), now: () => clock.t,
    lookAtEnd: saidPaid(slowPlatform(asked, clock)), expiryVerifyTimeoutMs: 1_000, expiryPassBudgetMs: 1_000 });
  await quiet(() => ctrl.releaseOrphansOnBoot(() => false)); // asks job-1
  clock.t += NO_ANSWER_WAIT_MS;
  await quiet(() => ctrl.reconcileTick()); // asks job-2, and has no time for the others
  assert.deepEqual([asked, released], [['job-1', 'job-2'], ['L2']]);
  await quiet(() => ctrl.reconcileTick());
  await quiet(() => ctrl.reconcileTick());
  assert.deepEqual([asked, released], [['job-1', 'job-2', 'job-3', 'job-1'], ['L2', 'L3', 'L1']]);
});

test('a program that is started again and again, with time for one question at each start, comes to all of them: the one that is over the longest first', async () => {
  const over = { L1: 20, L2: 60, L3: 40 }; // minutes, in the order of the file
  config.persistLeases(new Map(Object.entries(over).map(([id, ago]) => [id, { id, provider: 'fake-budget', state: 'ready', jobId: `job-${id}`, expiresAt: T0 - ago * 60_000, boundAgentId: null }])));
  released.length = 0;
  const clock = { t: T0 };
  for (let i = 0; i < 3; i++) {
    const ctrl = supply.createSupplyController({ cfg, agentConfigs: new Map(), now: () => clock.t,
      lookAtEnd: saidPaid(slowPlatform([], clock)), expiryVerifyTimeoutMs: 1_000, expiryPassBudgetMs: 1_000 });
    await quiet(() => ctrl.releaseOrphansOnBoot(() => false));
  }
  assert.deepEqual(released, ['L2', 'L3', 'L1']);
});

test('N3: each cleanup pass starts at the rental the previous one ran out of time for', async () => {
  const cli = require('../src/cli.js');
  const clock = { t: Date.now() };
  const asked = [];
  const ctrl = supply.createSupplyController({ cfg, agentConfigs: new Map(), now: () => clock.t,
    lookAtEnd: saidPaid((l) => { asked.push(l.jobId); clock.t += 60_000; throw new Error('down'); }) });
  const provider = { release: async () => {}, probe: async () => ({ healthy: true }) };
  const agentInfo = { id: 'gpu-n3', identity: 'gpu-n3@', address: 'Rgpu' };
  const active = new Map();
  for (let i = 1; i <= 3; i++) {
    ctrl._injectBoundLease({ id: `C${i}`, provider: 'fake-budget', state: 'ready', jobId: `cjob-${i}`, expiresAt: Date.now() - 60_000 }, provider, agentInfo.id);
    active.set(`cjob-${i}`, { kind: 'gpu-rental', leaseId: `C${i}`, agentId: agentInfo.id, agentInfo });
  }
  const state = {
    agents: [agentInfo], active, available: [], queue: [], seen: new Map(), retries: new Map(),
    pendingPayment: new Map(), _lastSentStatus: new Map(), _lastExtensionCheck: new Map(), _pendingWorkspace: new Map(),
    emitEvent() {}, computeSupply: ctrl,
    _testAgentSession: { client: { async getJob(id) { return { id, status: 'delivered' }; } } },
  };
  for (let i = 0; i < 3; i++) {
    clock.t = Date.now(); // the cleanup's budget runs on the wall clock: one ask (60 s of this clock) a pass
    await quiet(() => cli._cleanupCompletedJobs(state));
  }
  assert.deepEqual(asked, ['cjob-1', 'cjob-2', 'cjob-3'], 'every rental is asked in turn');
  assert.equal(state.active.size, 3, 'unanswered: all kept');
});
