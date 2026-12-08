'use strict';
// Hire-duration Task 2, fix round 2 (N1): a boot that cannot read its inputs writes no lease file.
//
// maybeStartComputeSupply (webhook mode) runs BEFORE crash recovery. Fix round 1 (M2) made
// loadActiveJobs throw on a torn active-jobs.json; releaseOrphansOnBoot threw on it before it read
// the lease file, the throw was swallowed, and attachLocalLeases / attachVastLeases then persisted
// an EMPTY lease map: leases.json and its last-good copy (.prev) lost every rental before the
// boot exited 1. The next boot knew no rentals (live renters' jails swept, a Vast box still
// billing). Now a boot pass that cannot read its inputs, or that fails part-way (a partial map),
// leaves the controller writing, sweeping and acquiring nothing, and the start stops there.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-compute-boot-inputs-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
const config = require('../src/config');
const supply = require('../src/compute-supply');

// A stand-in home-gpu provider (this test process only): no Docker is touched, and every release
// and jail sweep it is asked for is recorded.
const asked = { release: [], sweep: 0, probe: 0 };
require('../src/providers').registerProvider('home-gpu', () => ({
  get capabilities() { return { canProvision: true, canSsh: true, isElastic: false }; },
  async probe() { asked.probe += 1; return { healthy: true }; },
  async release(l) { asked.release.push(l.id); return { ...l, state: 'released' }; },
  async sweepOrphanJails() { asked.sweep += 1; return { removed: ['would-be-a-live-jail'], failed: [] }; },
}));

const HOUR = 3600_000;
const live = (id, extra = {}) => ({
  id, provider: 'home-gpu', state: 'ready', jobId: `job-${id}`, boundAgentId: 'gpu-1',
  expiresAt: Date.now() + HOUR, usdPerHour: 0, meta: {}, ...extra,
});

function lay(leases, activeJobs) {
  fs.mkdirSync(path.dirname(config.LEASES_PATH), { recursive: true });
  const body = JSON.stringify(leases, null, 2);
  const prev = `${body}\n`; // not what a write would produce, so any rewrite of .prev shows
  fs.writeFileSync(config.LEASES_PATH, body);
  fs.writeFileSync(config.LEASES_PREV_PATH, prev);
  if (activeJobs === undefined) fs.rmSync(config.ACTIVE_JOBS_PATH, { force: true });
  else fs.writeFileSync(config.ACTIVE_JOBS_PATH, activeJobs);
  return { body, prev };
}
const now = () => ({ body: fs.readFileSync(config.LEASES_PATH, 'utf8'), prev: fs.readFileSync(config.LEASES_PREV_PATH, 'utf8') });

async function quietly(fn) {
  const lines = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = (...a) => lines.push(a.join(' '));
  try { return { value: await fn(), lines }; } finally { Object.assign(console, orig); }
}

const CFG = { compute: { enabled: true, max_usd_per_hour: 5, providers: { box: { type: 'home-gpu' } } } };

test('N1: a torn active-jobs.json — the compute start writes no lease file, .prev included, and stops', async () => {
  const before = lay({ 'home:a': live('home:a'), 'home:b': live('home:b') }, '{"job-a": {"agentId"');
  // home:a's card lock (device 0): with no rental loaded every lock looks stale
  const lockDir = path.join(TEST_HOME, '.j41', 'dispatcher', 'locks');
  fs.mkdirSync(lockDir, { recursive: true });
  fs.writeFileSync(path.join(lockDir, 'gpu-0.lock'), 'home:a');
  const { value: ctrl, lines } = await quietly(() => supply.maybeStartComputeSupply({ cfg: CFG, agentConfigs: new Map() }));
  await config.flushLeasePrev();
  assert.deepEqual(now(), before, 'leases.json and leases.json.prev unchanged, byte for byte');
  assert.ok(fs.existsSync(path.join(lockDir, 'gpu-0.lock')), 'the live rental\'s card lock is not reclaimed');
  fs.rmSync(lockDir, { recursive: true, force: true });
  assert.ok(ctrl, 'the controller is kept, refusing');
  assert.match(String(ctrl.bootInputProblem()), /active-jobs\.json/);
  clearInterval(ctrl._timer); // the loop runs, saying the refusal each tick (tested below)
  assert.ok(lines.some((l) => /active-jobs\.json/.test(l) && /nothing is written/.test(l)), lines.join('\n'));
  // and it stays refusing: no write, no acquire, no sweep, no tick that writes
  assert.equal(ctrl.recordLeaseChecked({ id: 'local:x', provider: 'local', state: 'ready' }, null, null).saved, false);
  await assert.rejects(() => ctrl.acquireUnderCeiling({ acquire: async () => { throw new Error('must not be reached'); } }, { usdPerHour: 1 }, {}),
    (e) => e.code === 'LEASE_FILE_UNREADABLE' && /active-jobs\.json/.test(e.message));
  assert.deepEqual(await ctrl.sweepOrphanJails(), { removed: [], failed: [] });
  await quietly(() => ctrl.reconcileTick());
  await config.flushLeasePrev();
  assert.deepEqual(now(), before, 'still unchanged after a reconcile tick');
});

test('N1 control: with a readable active-jobs.json the same start does write the lease file', async () => {
  const before = lay({ 'home:a': live('home:a') }, '{}');
  const { value: ctrl } = await quietly(() => supply.maybeStartComputeSupply({ cfg: CFG, agentConfigs: new Map() }));
  clearInterval(ctrl._timer);
  await config.flushLeasePrev();
  assert.equal(ctrl.bootInputProblem(), null);
  assert.notEqual(now().prev, before.prev, 'the last-good copy was rewritten: this test can see a write');
  assert.ok(JSON.parse(now().body)['home:a'], 'the live rental is kept');
});

test('N1: a boot pass that fails part-way (an unknown provider) leaves the partial map unwritten', async () => {
  // a is kept, then b's provider cannot be built (it throws), so c is never reached: the map in
  // memory is partial. Writing it would drop c from the file.
  const before = lay({ 'home:a': live('home:a'), 'old:b': live('old:b', { provider: 'no-such-provider' }), 'home:c': live('home:c') }, '{}');
  const { value: ctrl, lines } = await quietly(() => supply.maybeStartComputeSupply({ cfg: CFG, agentConfigs: new Map() }));
  await config.flushLeasePrev();
  assert.deepEqual(now(), before, 'nothing written');
  assert.match(String(ctrl.bootInputProblem()), /no-such-provider/);
  clearInterval(ctrl._timer);
  assert.ok(lines.some((l) => /no-such-provider/.test(l)), lines.join('\n'));
});

test('N1: the boot pass itself, called directly, refuses the same way (the H5 backstop controller)', async () => {
  const before = lay({ 'home:a': live('home:a') }, 'not json');
  const ctrl = supply.createSupplyController({ cfg: CFG, agentConfigs: new Map() });
  const { lines } = await quietly(async () => {
    await assert.rejects(() => ctrl.releaseOrphansOnBoot(), /active-jobs\.json/);
  });
  await config.flushLeasePrev();
  assert.deepEqual(now(), before);
  assert.equal(ctrl.recordLeaseChecked({ id: 'local:y', provider: 'local', state: 'ready' }, null, null).saved, false);
  assert.ok(lines.length > 0);
});

test('N1: a refused controller releases nothing and sweeps no jail (its rentals were not, or not all, loaded)', async () => {
  lay({ 'home:a': live('home:a'), 'old:b': live('old:b', { provider: 'no-such-provider' }), 'home:c': live('home:c') }, '{}');
  const { value: ctrl } = await quietly(() => supply.maybeStartComputeSupply({ cfg: CFG, agentConfigs: new Map() }));
  assert.ok(ctrl.bootInputProblem());
  clearInterval(ctrl._timer);
  asked.release.length = 0; asked.sweep = 0;
  const a = ctrl.getLeases().find((l) => l.id === 'home:a');
  assert.ok(a, 'home:a was loaded before the pass failed');
  const { value: ok } = await quietly(() => ctrl.releaseLease(a));
  assert.equal(ok, false);
  assert.deepEqual(asked.release, [], 'not released on a partial map');
  assert.deepEqual(await ctrl.sweepOrphanJails(), { removed: [], failed: [] });
  assert.equal(asked.sweep, 0, 'no jail sweep: c\'s live jail is not a jail no lease knows');
});

test('N1 control: an unrefused controller does sweep its home-gpu jails (the stand-in is wired)', async () => {
  lay({}, '{}');
  const { value: ctrl } = await quietly(() => supply.maybeStartComputeSupply({ cfg: CFG, agentConfigs: new Map() }));
  clearInterval(ctrl._timer);
  asked.sweep = 0;
  await quietly(() => ctrl.sweepOrphanJails());
  assert.equal(asked.sweep, 1);
});

test('N1: a refused controller\'s reconcile releases and writes nothing and says why; a write it cannot make is not "NOT ON DISK"', async () => {
  // (fix round 3, R2-3: the tick does run the reversible step, so rentals are probed; see
  // test/compute-boot-pass-writes.test.js)
  await config.flushLeasePrev(); // an earlier test's last-good-copy write lands before this one lays its files
  const before = lay({ 'home:a': live('home:a', { expiresAt: Date.now() - 60_000 }), 'old:b': live('old:b', { provider: 'no-such-provider' }) }, '{}');
  const { value: ctrl } = await quietly(() => supply.maybeStartComputeSupply({ cfg: CFG, agentConfigs: new Map() }));
  clearInterval(ctrl._timer);
  assert.ok(ctrl._timer, 'the reconcile loop runs (each tick says the refusal), as for an unreadable lease file');
  asked.release.length = 0;
  const tick = await quietly(() => ctrl.reconcileTick());
  assert.deepEqual(asked.release, [], 'an expired rental is not released on a refused controller');
  await config.flushLeasePrev();
  assert.deepEqual(now(), before, 'nothing written by the tick');
  assert.ok(tick.lines.some((l) => /compute boot pass stopped/.test(l)), tick.lines.join('\n'));
  // A paid extension on a refused controller: memory only, and the restart IS the fix, so the
  // "do NOT restart, NOT ON DISK" alarm (meant for a failing disk) must not be raised.
  const ext = await quietly(() => ctrl.extendLease('home:a', 60_000, 'ext-1'));
  assert.ok(!ext.lines.some((l) => /NOT ON DISK/.test(l)), ext.lines.join('\n'));
});
