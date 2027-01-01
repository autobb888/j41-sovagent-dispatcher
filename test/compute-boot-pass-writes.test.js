'use strict';
// Hire-duration Task 2, fix round 3.
//
// R2-1: the boot pass wrote the lease file in the middle. Its expiry branch asks the platform
// about paid time (expiryVerdict); a paid extension found there went through extendLease →
// persist(), which wrote the map built SO FAR (the leases already processed) to leases.json and,
// through it, to the last-good copy. A later lease that then threw (an unknown provider) left
// both files holding only the leases before it; and on a healthy boot a kill during a later
// lease's question left the same partial file. Now nothing is written during the pass: its one
// write is the final whole map (which carries the extension).
//
// R2-3 (owner ruling): a controller whose boot pass was refused still pauses (reversibly) a rental
// past its expiry that the platform does not show paid, so an unpaid renter does not keep the box
// because compute is stopped. Nothing is released or written.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-boot-pass-writes-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
const config = require('../src/config');
const supply = require('../src/compute-supply');
const { NO_ANSWER_WAIT_MS } = require('../src/rental-end');
const { saidPaid } = require('./helpers/said-paid');

// A stand-in home-gpu provider (this test process only): no Docker; releases, pauses and unpauses
// are recorded, and `paused` is what its probe reports (`unhealthy` ones probe as not running).
const box = { release: [], freeze: [], unfreeze: [], paused: new Set(), unhealthy: new Set() };
require('../src/providers').registerProvider('home-gpu', () => ({
  get capabilities() { return { canProvision: true, canSsh: true, isElastic: false }; },
  async probe(l) { return { healthy: !box.unhealthy.has(l.id), paused: box.paused.has(l.id) }; },
  async release(l) { box.release.push(l.id); return { ...l, state: 'released' }; },
  async freeze(l) { box.freeze.push(l.id); box.paused.add(l.id); },
  async unfreeze(l) { box.unfreeze.push(l.id); box.paused.delete(l.id); },
  async sweepOrphanJails() { return { removed: [], failed: [] }; },
}));
// A provider that cannot pause a box (as Vast): no freeze/unfreeze.
require('../src/providers').registerProvider('nofreeze-test', () => ({
  get capabilities() { return { canProvision: true, canSsh: true, isElastic: false }; },
  async probe() { return { healthy: true, paused: false }; },
  async release(l) { box.release.push(l.id); return { ...l, state: 'released' }; },
  async sweepOrphanJails() { return { removed: [], failed: [] }; },
}));
function resetBox() { box.release.length = 0; box.freeze.length = 0; box.unfreeze.length = 0; box.paused.clear(); box.unhealthy.clear(); }

const HOUR = 3600_000;
const lease = (id, extra = {}) => ({
  id, provider: 'home-gpu', state: 'ready', jobId: `job-${id}`, boundAgentId: 'gpu-1',
  expiresAt: Date.now() + HOUR, usdPerHour: 0, meta: {}, ...extra,
});
const expired = (id, extra = {}) => lease(id, { expiresAt: Date.now() - 60_000, ...extra });

function lay(leases, activeJobs = '{}') {
  fs.mkdirSync(path.dirname(config.LEASES_PATH), { recursive: true });
  const body = JSON.stringify(leases, null, 2);
  const prev = `${body}\n`;
  fs.writeFileSync(config.LEASES_PATH, body);
  fs.writeFileSync(config.LEASES_PREV_PATH, prev);
  fs.writeFileSync(config.ACTIVE_JOBS_PATH, activeJobs);
  return { body, prev };
}
const files = () => ({ body: fs.readFileSync(config.LEASES_PATH, 'utf8'), prev: fs.readFileSync(config.LEASES_PREV_PATH, 'utf8') });
const onDisk = () => JSON.parse(fs.readFileSync(config.LEASES_PATH, 'utf8'));

async function quietly(fn) {
  const lines = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  console.log = console.warn = console.error = (...a) => lines.push(a.join(' '));
  try { return { value: await fn(), lines }; } finally { Object.assign(console, orig); }
}

const CFG = { compute: { enabled: true, max_usd_per_hour: 5, providers: {} } };
const paidOnce = (leaseId, extensionId = 'ext-1', ms = 2 * HOUR) => async (l) => (l.id === leaseId ? [{ extensionId, ms }] : []);

test('R2-1: expired-and-paid L1, then an unknown provider (L2), then live L3 — both files byte-identical (the reviewer\'s case)', async () => {
  resetBox();
  const before = lay({ 'home:l1': expired('home:l1'), 'old:l2': lease('old:l2', { provider: 'bogus' }), 'home:l3': lease('home:l3') });
  const ctrl = supply.createSupplyController({ cfg: CFG, agentConfigs: new Map(), lookAtEnd: saidPaid(paidOnce('home:l1')) });
  const { lines } = await quietly(() => assert.rejects(() => ctrl.releaseOrphansOnBoot()));
  await config.flushLeasePrev();
  assert.deepEqual(files(), before, 'leases.json and .prev unchanged, byte for byte');
  // R2-2: the refusal names the lease
  assert.match(String(ctrl.bootInputProblem()), /unknown compute provider: bogus \(lease old:l2\)/);
  assert.ok(lines.some((l) => /\(lease old:l2\)/.test(l)), lines.join('\n'));
});

test('R2-1 control: the same boot without the bad lease saves L1\'s paid extension in its final write', async () => {
  resetBox();
  const l1 = expired('home:l1');
  lay({ 'home:l1': l1, 'home:l3': lease('home:l3') });
  const ctrl = supply.createSupplyController({ cfg: CFG, agentConfigs: new Map(), lookAtEnd: saidPaid(paidOnce('home:l1')) });
  await quietly(() => ctrl.releaseOrphansOnBoot());
  await config.flushLeasePrev();
  const disk = onDisk();
  assert.deepEqual(Object.keys(disk).sort(), ['home:l1', 'home:l3']);
  assert.deepEqual(disk['home:l1'].appliedExtensions, ['ext-1'], 'the extension found by the boot is on disk');
  assert.equal(disk['home:l1'].expiresAt, l1.expiresAt + 2 * HOUR);
  assert.deepEqual(JSON.parse(fs.readFileSync(config.LEASES_PREV_PATH, 'utf8')), disk, 'and in the last-good copy');
  assert.equal(ctrl.bootInputProblem(), null);
  assert.deepEqual(box.release, []);
});

test('R2-1: a healthy boot writes nothing while it waits on a later lease\'s question (a kill then leaves the old file)', async () => {
  resetBox();
  const before = lay({ 'home:l1': expired('home:l1'), 'home:l2': expired('home:l2'), 'home:l3': lease('home:l3') });
  let answerL2;
  const asked = new Promise((resolve) => { answerL2 = resolve; });
  let l2Asked;
  const l2AskedP = new Promise((resolve) => { l2Asked = resolve; });
  const ctrl = supply.createSupplyController({
    cfg: CFG, agentConfigs: new Map(),
    lookAtEnd: saidPaid(async (l) => {
      if (l.id === 'home:l1') return [{ extensionId: 'ext-1', ms: 2 * HOUR }];
      l2Asked();
      return asked;
    }),
  });
  const pass = quietly(() => ctrl.releaseOrphansOnBoot());
  await l2AskedP;
  await config.flushLeasePrev();
  assert.deepEqual(files(), before, 'mid-pass (L1 extended in memory, L2 being asked): nothing written');
  answerL2([]); // nothing paid for L2: released
  await pass;
  await config.flushLeasePrev();
  const disk = onDisk();
  assert.deepEqual(Object.keys(disk).sort(), ['home:l1', 'home:l3'], 'the final write: the whole map');
  assert.deepEqual(disk['home:l1'].appliedExtensions, ['ext-1']);
  assert.deepEqual(box.release, ['home:l2']);
});

test('R2-1: a paid extension found by the boot pass raises no "NOT ON DISK" alarm (it is written at the end of the pass)', async () => {
  resetBox();
  lay({ 'home:l1': expired('home:l1') });
  const ctrl = supply.createSupplyController({ cfg: CFG, agentConfigs: new Map(), lookAtEnd: saidPaid(paidOnce('home:l1')) });
  const { lines } = await quietly(() => ctrl.releaseOrphansOnBoot());
  assert.ok(!lines.some((l) => /NOT ON DISK/.test(l)), lines.join('\n'));
  // after the pass, writes go through again
  assert.equal(ctrl.recordLeaseChecked({ id: 'local:after', provider: 'local', state: 'ready' }, null, null).saved, true);
  await config.flushLeasePrev(); // that write's last-good copy lands before the next test lays its files
});

// ── R2-3: the refused controller's reversible expiry step ──

function refusedWith(extraLeases, paidExtensionsOf) {
  // the bad lease comes FIRST, so every rental after it was never processed by the pass
  const before = lay({ 'old:bad': lease('old:bad', { provider: 'bogus' }), ...extraLeases });
  const ctrl = supply.createSupplyController({ cfg: CFG, agentConfigs: new Map(), lookAtEnd: saidPaid(paidExtensionsOf) });
  return { before, ctrl };
}

test('R2-3: refused — a rental past its expiry with nothing paid is paused (reversible), not released; nothing is written', async () => {
  resetBox();
  const { before, ctrl } = refusedWith({ 'home:exp': expired('home:exp'), 'home:live': lease('home:live') }, async () => []);
  await quietly(() => assert.rejects(() => ctrl.releaseOrphansOnBoot()));
  assert.ok(ctrl.bootInputProblem());
  const { lines } = await quietly(() => ctrl.reconcileTick());
  assert.deepEqual(box.freeze, ['home:exp'], 'the unpaid rental is paused; the live one is not');
  assert.deepEqual(box.release, [], 'nothing released');
  assert.ok(lines.some((l) => /home:exp/.test(l) && /paused/.test(l)), lines.join('\n'));
  await quietly(() => ctrl.reconcileTick());
  assert.deepEqual(box.freeze, ['home:exp'], 'paused once; a paused box is left paused (not unpaused)');
  assert.deepEqual(box.unfreeze, []);
  await config.flushLeasePrev();
  assert.deepEqual(files(), before, 'no write');
});

test('R2-3: refused — a rental past its expiry the platform shows paid is not paused; once paid later, a paused one is unpaused', async () => {
  resetBox();
  let paid = false;
  const { ctrl } = refusedWith({ 'home:exp': expired('home:exp') }, async (l) => (paid ? [{ extensionId: 'ext-late', ms: 2 * HOUR }] : []));
  await quietly(() => assert.rejects(() => ctrl.releaseOrphansOnBoot()));
  await quietly(() => ctrl.reconcileTick());
  assert.deepEqual(box.freeze, ['home:exp']);
  paid = true;
  await quietly(() => ctrl.reconcileTick());
  assert.deepEqual(box.unfreeze, ['home:exp'], 'paid now: unpaused');
  assert.deepEqual(box.release, []);
});

test('R2-3: refused — the unreadable-file mode\'s reversible step runs too: a held running rental is paused, an unheld paused one unpaused', async () => {
  resetBox();
  const { ctrl } = refusedWith({ 'home:held': lease('home:held', { paymentHoldAt: Date.now() - 1000 }), 'home:stale': lease('home:stale') }, async () => []);
  box.paused.add('home:stale');
  await quietly(() => assert.rejects(() => ctrl.releaseOrphansOnBoot()));
  await quietly(() => ctrl.reconcileTick());
  assert.deepEqual(box.freeze, ['home:held']);
  assert.deepEqual(box.unfreeze, ['home:stale']);
  assert.deepEqual(box.release, []);
});

test('R2-3: refused on a torn active-jobs.json — the rentals of the readable lease file still get the reversible step', async () => {
  resetBox();
  const before = lay({ 'home:exp': expired('home:exp') }, '{"torn"');
  const ctrl = supply.createSupplyController({ cfg: CFG, agentConfigs: new Map(), lookAtEnd: saidPaid(async () => []) });
  await quietly(() => assert.rejects(() => ctrl.releaseOrphansOnBoot(), /active-jobs\.json/));
  await quietly(() => ctrl.reconcileTick());
  assert.deepEqual(box.freeze, ['home:exp']);
  assert.deepEqual(box.release, []);
  await config.flushLeasePrev();
  assert.deepEqual(files(), before);
});

test('R2-3: refused — a rental the pass already released is not loaded back for the reversible step', async () => {
  resetBox();
  // home:gone is expired and unpaid: the pass releases it, THEN the bad lease throws, which was over later
  const before = lay({ 'old:bad': expired('old:bad', { provider: 'bogus', expiresAt: Date.now() - 1000 }), 'home:gone': expired('home:gone') });
  const ctrl = supply.createSupplyController({ cfg: CFG, agentConfigs: new Map(), lookAtEnd: saidPaid(async () => []) });
  await quietly(() => assert.rejects(() => ctrl.releaseOrphansOnBoot()));
  assert.deepEqual(box.release, ['home:gone']);
  await quietly(() => ctrl.reconcileTick());
  assert.deepEqual(box.freeze, [], 'a released rental is not paused');
  await config.flushLeasePrev();
  assert.deepEqual(files(), before);
});

test('a start that is refused because of a rental that still runs has released none yet, wherever that one stands in the file', async () => {
  resetBox();
  lay({ 'home:exp': expired('home:exp'), 'old:bad': lease('old:bad', { provider: 'bogus' }) });
  const ctrl = supply.createSupplyController({ cfg: CFG, agentConfigs: new Map(), lookAtEnd: saidPaid(async () => []) });
  await quietly(() => assert.rejects(() => ctrl.releaseOrphansOnBoot()));
  assert.deepEqual(box.release, []);
});

// ── Final review B-I5 (ruling R3-1): the refused tick pauses at once on a definite "no paid time",
// and on an unanswered ask only once the normal grace has run out; and it rotates like the normal
// tick (rotateFrom + firstSkipped), so a lease late in a long list is not starved. ──

function refusedAt(extraLeases, paidExtensionsOf, { budgetMs } = {}) {
  const clock = { t: Date.now() };
  const before = lay({ 'old:bad': lease('old:bad', { provider: 'bogus' }), ...extraLeases });
  const ctrl = supply.createSupplyController({
    cfg: CFG, agentConfigs: new Map(), lookAtEnd: saidPaid(paidExtensionsOf), now: () => clock.t,
    ...(budgetMs ? { expiryPassBudgetMs: budgetMs } : {}),
  });
  return { before, ctrl, clock };
}

test('B-I5 (R3-1): refused — no answer about paid time: not paused inside the grace; paused once it has run out', async () => {
  resetBox();
  const { ctrl, clock } = refusedAt({ 'home:exp': expired('home:exp') }, async () => { throw new Error('platform down'); });
  await quietly(() => assert.rejects(() => ctrl.releaseOrphansOnBoot()));
  await quietly(() => ctrl.reconcileTick());
  assert.deepEqual(box.freeze, [], 'an unanswered ask never pauses at once (a platform blip must not pause a paid renter)');
  clock.t += NO_ANSWER_WAIT_MS - 120_000; // it ended a minute ago
  await quietly(() => ctrl.reconcileTick());
  assert.deepEqual(box.freeze, [], 'still inside the grace');
  clock.t += 60_000;
  await quietly(() => ctrl.reconcileTick());
  assert.deepEqual(box.freeze, ['home:exp'], 'the grace ran out: paused');
  assert.deepEqual(box.release, [], 'never released while refused');
});

test('B-I5 (R3-1): refused — both directions on one tick: a definite "nothing paid" pauses at once, an unanswered one waits', async () => {
  resetBox();
  const { ctrl } = refusedAt({ 'home:none': expired('home:none'), 'home:ask': expired('home:ask') },
    async (l) => { if (l.id === 'home:ask') throw new Error('no answer'); return []; });
  await quietly(() => assert.rejects(() => ctrl.releaseOrphansOnBoot()));
  await quietly(() => ctrl.reconcileTick());
  assert.deepEqual(box.freeze, ['home:none']);
});

test('B-I5: refused — unanswered, but on a payment hold and running: the hold still pauses it (nothing else moves)', async () => {
  resetBox();
  box.paused.add('home:paused');
  const { ctrl } = refusedAt({
    'home:held': expired('home:held', { paymentHoldAt: Date.now() - 1000 }),
    'home:paused': expired('home:paused'), // paused earlier for no paid time; now the platform is down
  }, async () => { throw new Error('platform down'); });
  await quietly(() => assert.rejects(() => ctrl.releaseOrphansOnBoot()));
  await quietly(() => ctrl.reconcileTick());
  assert.deepEqual(box.freeze, ['home:held'], 'the held box is paused');
  assert.deepEqual(box.unfreeze, [], 'an unanswered ask never unpauses an expired box');
});

test('B-I5: refused — a pass that runs out of time starts the next at the first lease it skipped (no starving)', async () => {
  resetBox();
  let clockRef = null;
  const ask = async () => { clockRef.t += 2000; return []; }; // each ask outlasts the 1 s pass budget
  const r = refusedAt({ 'home:a': expired('home:a'), 'home:b': expired('home:b'), 'home:c': expired('home:c') }, ask, { budgetMs: 1000 });
  clockRef = r.clock;
  await quietly(() => assert.rejects(() => r.ctrl.releaseOrphansOnBoot()));
  await quietly(() => r.ctrl.reconcileTick());
  assert.deepEqual(box.freeze, ['home:a'], 'one ask fits the pass; b and c were skipped (and not paused unasked)');
  await quietly(() => r.ctrl.reconcileTick());
  assert.deepEqual(box.freeze, ['home:a', 'home:b'], 'the next pass starts at b, not at a again');
  await quietly(() => r.ctrl.reconcileTick());
  assert.deepEqual(box.freeze, ['home:a', 'home:b', 'home:c'], 'and then c');
  assert.deepEqual(box.release, []);
});

// ── B-M5 (R3-4): an expired rental whose provider cannot pause says so once per lease ──

test('B-M5 (R3-4): refused — an expired rental on a provider with no pause (Vast) says "could NOT be paused" once, not every tick', async () => {
  resetBox();
  const { ctrl } = refusedWith({ 'vast:x': expired('vast:x', { provider: 'nofreeze-test' }), 'vast:y': expired('vast:y', { provider: 'nofreeze-test' }) }, async () => []);
  await quietly(() => assert.rejects(() => ctrl.releaseOrphansOnBoot()));
  const all = [];
  for (let i = 0; i < 4; i++) {
    const { lines } = await quietly(() => ctrl.reconcileTick());
    all.push(...lines);
  }
  for (const id of ['vast:x', 'vast:y']) {
    const said = all.filter((l) => l.includes(id) && /could NOT be paused/.test(l));
    assert.equal(said.length, 1, `${id}: said once\n${all.join('\n')}`);
  }
  assert.deepEqual(box.release, [], 'nothing released');
});

// ── B-M6 (R3-5): the refused tick leaves a rental whose probe says it is not running alone ──

test('B-M6 (R3-5): refused — an expired unpaid rental that probes unhealthy is neither paused nor released', async () => {
  resetBox();
  box.unhealthy.add('home:sick');
  let asked = 0;
  const { ctrl } = refusedWith({ 'home:sick': expired('home:sick'), 'home:ok': expired('home:ok') }, async (l) => { if (l.id === 'home:sick') asked += 1; return []; });
  await quietly(() => assert.rejects(() => ctrl.releaseOrphansOnBoot()));
  await quietly(() => ctrl.reconcileTick());
  assert.deepEqual(box.freeze, ['home:ok'], 'only the running one');
  assert.equal(asked, 0, 'the platform is not even asked about a box that is not running');
  assert.deepEqual(box.release, []);
});

// ── B-M4 (R3-3): a boot pass whose final lease write fails raises the NOT ON DISK alarm ──

test('B-M4 (R3-3): the boot pass\'s final lease write fails — NOT ON DISK is raised; a later write that lands clears it', async () => {
  resetBox();
  lay({ 'home:l1': expired('home:l1'), 'home:l2': lease('home:l2') });
  const blocker = `${config.LEASES_PATH}.tmp`;
  fs.mkdirSync(blocker); // the write's temp file cannot be created
  let ctrl;
  try {
    ctrl = supply.createSupplyController({ cfg: CFG, agentConfigs: new Map(), lookAtEnd: saidPaid(paidOnce('home:l1')) });
    const { lines } = await quietly(() => ctrl.releaseOrphansOnBoot());
    assert.equal(ctrl.bootInputProblem(), null, 'the pass itself finished (not a refusal)');
    assert.ok(lines.some((l) => /NOT ON DISK/.test(l)), lines.join('\n'));
    const { lines: tick } = await quietly(() => ctrl.reconcileTick());
    assert.ok(tick.some((l) => /NOT ON DISK/.test(l)), 'said on every tick while the file cannot be written');
  } finally {
    fs.rmdirSync(blocker);
  }
  const { lines: later } = await quietly(() => ctrl.reconcileTick());
  assert.ok(!later.some((l) => /NOT ON DISK/.test(l)), later.join('\n'));
  await config.flushLeasePrev();
  assert.deepEqual(onDisk()['home:l1'].appliedExtensions, ['ext-1'], 'the boot pass\'s extension reached the file');
});
