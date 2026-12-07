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
const { registerProvider } = require('../src/providers');
const supply = require('../src/compute-supply');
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
    paidExtensionsOf: (l) => { asked.push(l.jobId); return new Promise(() => {}); },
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
    paidExtensionsOf: (l) => { asked.push(l.jobId); return []; }, expiryVerifyTimeoutMs: 200 });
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
    paidExtensionsOf: (l) => { asked.push(l.jobId); return ask(l); }, expiryVerifyTimeoutMs: 200, expiryPassBudgetMs: 300 });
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
  assert.match(fn, /let expiryBudget = null;[^\n]*\n\s*for \(const \[jobId, active\] of state\.active\)/);
  assert.match(fn, /if \(!expiryBudget\) expiryBudget = require\('\.\/compute-supply'\)\.expiryPassBudget\(\);\n\s*const verdict = await rentalExpiryVerdict\(state, jobId, active, \{ budget: expiryBudget \}\);/);
  // boot: both controllers of a boot share one budget
  assert.match(CLI, /state\._bootExpiryBudget = require\('\.\/compute-supply'\)\.expiryPassBudget\(\);\n\s*await createSupplyController\(\{ cfg, agentConfigs: new Map\(\) \}\)\.releaseOrphansOnBoot\(undefined, \{ expiryBudget: state\._bootExpiryBudget \}\);/);
  assert.match(CLI, /maybeStartComputeSupply\(\{ cfg: cfgForHealth, agentConfigs, expiryBudget: state\._bootExpiryBudget \|\| null \}\)/);
});
