'use strict';
// Cat-1 rental duration + mid-session extension.
//
// The bug these guard: `startRentalJob` used to read the rental period from
// `job.timeoutMin` — a field the backend has never had and the SDK has never sent — so
// every rental was leased for the 60-minute fallback while `rental-setup` advertised the
// seller's configured `job_timeout_min`. The old tests could not catch it because every
// one of them PASSED `job.timeoutMin: 60` themselves. Nothing here may invent that field.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-rental-ext-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;

const { rentalExtensionGrant } = require('../src/rental-job');
const { startRentalJob, decideRentalExtension, applyRentalExtension } = require('../src/rental-worker');
const { createSupplyController } = require('../src/compute-supply');

const NOW = 1_000_000;
const MIN = 60_000;

function stubProvider() {
  return {
    get capabilities() { return { canSsh: true, canProvision: true, canScaleToZero: true, isElastic: false }; },
    async discover() { return [{ provider: 'home-gpu', usdPerHour: 0, meta: {} }]; },
    async acquire() { return { id: 'home:1', provider: 'home-gpu', state: 'pending', usdPerHour: 0, ssh: null, meta: {} }; },
    async waitReady(l) { return { ...l, state: 'ready', ssh: { host: 'gpu.example.com', port: 2222, user: 'renter', password: 'secretpw' } }; },
    async release(l) { return { ...l, state: 'released' }; },
  };
}

// Boot a rental exactly as the live path does — no invented job fields.
// The wired path passes the LISTED period price. The accept gate holds a GPU hire to exactly
// that price, so for an honest hire it equals the amount; tests that need them to differ pass
// periodPrice themselves.
async function bootRental({ jobTimeoutMin, amount = 2, periodPrice = amount, now = NOW } = {}) {
  const sealed = [];
  const state = { active: new Map(), emitEvent() {} };
  const controller = createSupplyController({
    cfg: { compute: { enabled: true, max_usd_per_hour: 0, providers: {} } },
    agentConfigs: new Map(),
    now: () => now,
  });
  const client = {
    async postRentalSecret(_jobId, body) { sealed.push(body); },
    async deliverJob() { return {}; },
    async confirmWorkerAttached() {},
  };
  await startRentalJob({
    state,
    job: { id: 'job-1', jobHash: 'h', serviceType: 'gpu-rental', amount, payment: { verified: true } },
    agentInfo: { id: 'gpu-1' },
    controller, provider: stubProvider(), client,
    signDeliver: ({ hash }) => ({ signature: 's', timestamp: 1, hash }),
    jobTimeoutMin,
    periodPrice,
    now,
  });
  state.computeSupply = controller;
  const lease = controller.getLeases().find((l) => l.jobId === 'job-1');
  return { state, controller, lease, deliverable: sealed[0] };
}

test('the lease honours the SELLER-CONFIGURED period, not a hardcoded hour', async () => {
  const { lease, deliverable } = await bootRental({ jobTimeoutMin: 180 });
  assert.equal(lease.expiresAt, lease.deliveredAt + 180 * MIN, 'a 180-minute rental must expire 180 minutes after its delivery');
  assert.ok(lease.deliveredAt >= NOW && lease.deliveredAt < NOW + MIN);
  assert.equal(lease.rentalPeriodMin, 180);
  assert.match(deliverable.disclosure, /up to 3 hours/);
});

test('four listing hours expire four hours out and the next extension is another four', async () => {
  const { lease, deliverable } = await bootRental({ jobTimeoutMin: 240, amount: 0.001 });
  assert.equal(lease.expiresAt, lease.deliveredAt + 240 * MIN);
  assert.equal(lease.rentalPeriodMin, 240);
  assert.match(deliverable.disclosure, /up to 4 hours/);
  assert.doesNotMatch(deliverable.disclosure, /1 hour/);
  assert.deepEqual(
    rentalExtensionGrant({ amount: 0.001, periodAmount: lease.rentalPeriodAmount, periodMin: lease.rentalPeriodMin }),
    { periods: 1, minutes: 240, ms: 240 * MIN },
  );
});

test('the period falls back to 60 minutes only when the caller supplies none', async () => {
  const { lease } = await bootRental({});
  assert.equal(lease.expiresAt, lease.deliveredAt + 60 * MIN);
});

test('the period price is the listed price handed in at hire', async () => {
  const { lease } = await bootRental({ jobTimeoutMin: 60, amount: 2.5 });
  assert.equal(lease.rentalPeriodAmount, 2.5);
});

// D2, behaviourally. An underpaid hire accepted by hand must not make every extension buy
// listed/paid periods: the lease carries the LISTED price, never the job amount.
test('the period price is the listing, not what the job paid', async () => {
  const { lease } = await bootRental({ jobTimeoutMin: 60, amount: 1, periodPrice: 2 });
  assert.equal(lease.rentalPeriodAmount, 2);
  assert.equal(rentalExtensionGrant({ amount: 1, periodAmount: lease.rentalPeriodAmount, periodMin: 60 }), null, 'one more underpayment buys nothing');
  assert.deepEqual(rentalExtensionGrant({ amount: 2, periodAmount: lease.rentalPeriodAmount, periodMin: 60 }), { periods: 1, minutes: 60, ms: 60 * MIN });
});

test('with no listed price the lease carries none, and no extension is sold', async () => {
  for (const periodPrice of [null, 0, NaN, 'abc', -1]) {
    const { lease } = await bootRental({ jobTimeoutMin: 60, amount: 0.00000001, periodPrice });
    assert.equal(lease.rentalPeriodAmount, null, `periodPrice=${String(periodPrice)} must never fall back to the job amount`);
    assert.equal(rentalExtensionGrant({ amount: 5, periodAmount: lease.rentalPeriodAmount, periodMin: 60 }), null);
  }
});

test('rentalExtensionGrant sells whole periods only and fails closed without a price', () => {
  assert.deepEqual(rentalExtensionGrant({ amount: 2, periodAmount: 2, periodMin: 60 }), { periods: 1, minutes: 60, ms: 60 * MIN });
  assert.deepEqual(rentalExtensionGrant({ amount: 6, periodAmount: 2, periodMin: 60 }), { periods: 3, minutes: 180, ms: 180 * MIN });
  // Under one period buys nothing — no pro-rata, matching the disclosed term.
  assert.equal(rentalExtensionGrant({ amount: 1.9, periodAmount: 2, periodMin: 60 }), null);
  // Decimal dust must not swallow a legitimate whole period.
  assert.deepEqual(rentalExtensionGrant({ amount: 0.1 + 0.2, periodAmount: 0.3, periodMin: 30 }), { periods: 1, minutes: 30, ms: 30 * MIN });
  // No price = no honest exchange rate.
  assert.equal(rentalExtensionGrant({ amount: 5, periodAmount: 0, periodMin: 60 }), null);
  assert.equal(rentalExtensionGrant({ amount: 5, periodAmount: null, periodMin: 60 }), null);
});

test('decideRentalExtension refuses before payment when the money buys nothing', async () => {
  const { lease } = await bootRental({ jobTimeoutMin: 60, amount: 2 });
  assert.equal(decideRentalExtension({ lease, amount: 2, now: NOW }).approve, true);
  const short = decideRentalExtension({ lease, amount: 1, now: NOW });
  assert.equal(short.approve, false);
  assert.match(short.reason, /at least one whole period/);
});

test('decideRentalExtension refuses a box that is gone or already expired', async () => {
  const { lease } = await bootRental({ jobTimeoutMin: 60, amount: 2 });
  assert.equal(decideRentalExtension({ lease: null, amount: 2, now: NOW }).approve, false);
  assert.equal(decideRentalExtension({ lease: { ...lease, state: 'released' }, amount: 2, now: NOW }).approve, false);
  const expired = decideRentalExtension({ lease, amount: 2, now: lease.expiresAt + 1 });
  assert.equal(expired.approve, false);
  assert.match(expired.reason, /already expired/);
});

test('a PAID extension pushes the lease expiry out, and is idempotent by extension id', async () => {
  const { state, controller, lease } = await bootRental({ jobTimeoutMin: 60, amount: 2 });
  const first = applyRentalExtension({ state, jobId: 'job-1', extensionId: 'ext-a', amount: 2, now: NOW });
  assert.equal(first.extended, true);
  assert.equal(first.changed, true);
  assert.equal(first.minutes, 60);
  assert.equal(first.expiresAt, lease.expiresAt + 60 * MIN, 'extension adds to the time already held');

  // The webhook and the poll fallback both deliver the same paid extension by design.
  const replay = applyRentalExtension({ state, jobId: 'job-1', extensionId: 'ext-a', amount: 2, now: NOW });
  assert.equal(replay.extended, true);
  assert.equal(replay.changed, false, 'a replayed extension must not buy a second hour');
  assert.equal(controller.getLeases().find((l) => l.jobId === 'job-1').expiresAt, lease.expiresAt + 60 * MIN);

  // A different extension is a different purchase.
  const second = applyRentalExtension({ state, jobId: 'job-1', extensionId: 'ext-b', amount: 4, now: NOW });
  assert.equal(second.changed, true);
  assert.equal(second.minutes, 120);
  assert.equal(second.expiresAt, lease.expiresAt + 180 * MIN);
});

test('an extension cannot resurrect an expired lease', async () => {
  const { state, lease } = await bootRental({ jobTimeoutMin: 60, amount: 2 });
  const r = applyRentalExtension({ state, jobId: 'job-1', extensionId: 'ext-late', amount: 2, now: lease.expiresAt + 1 });
  assert.equal(r.extended, false);
});

test('one whose payment came in time counts also when that is heard after the end, and its time begins at the old end', async () => {
  const { state, controller, lease } = await bootRental({ jobTimeoutMin: 60, amount: 2 });
  const r = applyRentalExtension({ state, jobId: 'job-1', extensionId: 'ext-late', amount: 2, now: lease.expiresAt + 5 * MIN, isPaid: true });
  assert.deepEqual([r.extended, r.changed, r.expiresAt], [true, true, lease.expiresAt + 60 * MIN]);
  assert.equal(controller.getLeases().find((l) => l.jobId === 'job-1').expiresAt, lease.expiresAt + 60 * MIN);
});

// ── Restart: a live rental must be re-adopted, or the whole feature is dead ───────

const { adoptLiveRentals } = require('../src/rental-worker');

// What a restart actually looks like: the lease survives on disk, state.active does not.
function afterRestart(controller, { agents = [{ id: 'gpu-1' }], available = [{ id: 'gpu-1' }] } = {}) {
  return { active: new Map(), agents, available, computeSupply: controller, emitEvent() {} };
}
const session = (status) => async () => ({ client: { async getJob() { return { id: 'job-1', status }; } } });

test('a live rental is re-adopted after a restart, with the kind the extension paths key off', async () => {
  const { controller } = await bootRental({ jobTimeoutMin: 60, amount: 2 });
  const state = afterRestart(controller);
  const persisted = [];
  const n = await adoptLiveRentals({ state, getSession: session('delivered'), now: NOW, persist: (m) => persisted.push(m.size) });
  assert.equal(n, 1);
  const rec = state.active.get('job-1');
  assert.equal(rec.kind, 'gpu-rental', 'without this the webhook and the poll sweep both skip it');
  assert.equal(rec.leaseId, 'home:1');
  assert.equal(rec.agentInfo.id, 'gpu-1');
  assert.deepEqual(state.available, [], 'the card is still rented — it is not free to take another job');
  assert.deepEqual(persisted, [1], 'active-jobs.json must be rewritten or the NEXT boot releases the box');
});

test('re-adoption is what makes a paid extension work after a restart', async () => {
  const { controller, lease } = await bootRental({ jobTimeoutMin: 60, amount: 2 });
  const state = afterRestart(controller);

  // Before adoption the job is unknown, exactly as a restarted dispatcher sees it.
  assert.equal(applyRentalExtension({ state, jobId: 'job-1', extensionId: 'e1', amount: 2, now: NOW }).extended, true,
    'applyRentalExtension itself works off the lease');
  assert.equal(state.active.has('job-1'), false);

  // ...but the callers gate on state.active, which is the actual break.
  await adoptLiveRentals({ state, getSession: session('delivered'), now: NOW, persist: () => {} });
  assert.equal(state.active.get('job-1').kind, 'gpu-rental');
  const r = applyRentalExtension({ state, jobId: 'job-1', extensionId: 'e2', amount: 2, now: NOW });
  assert.equal(r.changed, true);
  assert.equal(r.expiresAt, lease.expiresAt + 120 * MIN, 'both extensions applied, none double-counted');
});

test('re-adoption skips what it must: expired, released, already-tracked, yanked, or not ours', async () => {
  const { controller } = await bootRental({ jobTimeoutMin: 60, amount: 2 });

  const expired = afterRestart(controller);
  assert.equal(await adoptLiveRentals({ state: expired, getSession: session('delivered'), now: NOW + 61 * MIN }), 0);

  const yanked = afterRestart(controller);
  assert.equal(await adoptLiveRentals({ state: yanked, getSession: session('cancelled'), now: NOW }), 0);

  const foreign = afterRestart(controller, { agents: [{ id: 'someone-else' }] });
  assert.equal(await adoptLiveRentals({ state: foreign, getSession: session('delivered'), now: NOW }), 0);

  const tracked = afterRestart(controller);
  tracked.active.set('job-1', { kind: 'gpu-rental' });
  assert.equal(await adoptLiveRentals({ state: tracked, getSession: session('delivered'), now: NOW }), 0);
});

test('a platform fetch failure adopts anyway — not adopting is what strands the box', async () => {
  const { controller } = await bootRental({ jobTimeoutMin: 60, amount: 2 });
  const state = afterRestart(controller);
  const n = await adoptLiveRentals({
    state,
    getSession: async () => ({ client: { async getJob() { throw new Error('platform unreachable'); } } }),
    now: NOW,
    persist: () => {},
  });
  assert.equal(n, 1);
  assert.equal(state.active.get('job-1').kind, 'gpu-rental');
});

test('re-adopt with outboundSshV1 re-attaches and reseals the public SSH port', async () => {
  const { controller } = await bootRental({ jobTimeoutMin: 60, amount: 2 });
  const state = afterRestart(controller);
  const posted = [];
  const attached = [];
  const n = await adoptLiveRentals({
    state,
    getSession: async () => ({
      client: {
        async getJob() { return { id: 'job-1', status: 'delivered' }; },
        async postRentalSecret(_id, body) { posted.push(body.ssh); },
      },
    }),
    now: NOW,
    persist: () => {},
    outboundSshV1: true,
    attachEdge: async (opts) => {
      attached.push(opts.localPort);
      return { host: 'sovcompute.junction41.io', port: 40111, remote: { destroy() {} }, stopHold() {} };
    },
  });
  assert.equal(n, 1);
  assert.equal(attached[0], 2222, 'attach splices to the jail local port, not the old public port');
  assert.equal(posted[0].host, 'sovcompute.junction41.io');
  assert.equal(posted[0].port, 40111);
  assert.equal(state.active.get('job-1').edge.port, 40111);
  assert.equal(controller.getLeases().find((l) => l.jobId === 'job-1').state, 'ready');
});

test('restart re-seal uses the sidecar SSH private key, not the redacted lease', async () => {
  const fs = require('fs');
  const { persistRentalSshSecret, loadRentalSshSecret, clearRentalSshSecret } = require('../src/config');
  persistRentalSshSecret('job-secret', { user: 'renter', privateKey: 'BEGIN KEY' });
  assert.equal(loadRentalSshSecret('job-secret').privateKey, 'BEGIN KEY');
  const { adoptLiveRentals } = require('../src/rental-worker');
  const { controller } = await bootRental({ jobTimeoutMin: 60, amount: 2 });
  const lease = controller.getLeases().find((l) => l.jobId === 'job-1');
  persistRentalSshSecret('job-1', { ...lease.ssh });
  if (lease.ssh) { delete lease.ssh.password; delete lease.ssh.privateKey; }
  const state = afterRestart(controller);
  const posted = [];
  await adoptLiveRentals({
    state,
    getSession: async () => ({
      client: {
        async getJob() { return { id: 'job-1', status: 'delivered' }; },
        async postRentalSecret(_id, body) { posted.push(body.ssh && (body.ssh.privateKey || body.ssh.password)); },
      },
    }),
    now: NOW,
    persist: () => {},
    outboundSshV1: true,
    attachEdge: async () => ({ host: 'sovcompute.junction41.io', port: 40004, remote: { destroy() {} }, stopHold() {} }),
  });
  assert.equal(posted[0], 'secretpw');
  clearRentalSshSecret('job-1');
  clearRentalSshSecret('job-secret');
});

test('re-attach failure after restart keeps the paid jail and still tracks the rental', async () => {
  const { controller } = await bootRental({ jobTimeoutMin: 60, amount: 2 });
  const state = afterRestart(controller);
  const n = await adoptLiveRentals({
    state,
    getSession: session('delivered'),
    now: NOW,
    persist: () => {},
    outboundSshV1: true,
    attachEdge: async () => { throw new Error('COMPUTE_EDGE_DIAL'); },
  });
  assert.equal(n, 1);
  assert.equal(state.active.get('job-1').kind, 'gpu-rental');
  assert.match(state.active.get('job-1').edgeAttachError, /COMPUTE_EDGE_DIAL/);
  assert.equal(controller.getLeases().find((l) => l.jobId === 'job-1').state, 'ready', 'do not release a paid box because attach failed');
});

// ── Wiring. Every assertion below dies if its line is deleted from cli.js. ────────
const CLI = fs.readFileSync(require.resolve('../src/cli.js'), 'utf8');

test('cli.js leases the GPU listing period, not the labour job timeout', () => {
  const wired = CLI.slice(CLI.indexOf('async function startRentalJobWired'), CLI.indexOf('async function startJobOrRental'));
  assert.match(wired, /periodMinFromTurnaround/);
  assert.match(wired, /rentalPeriodMinOf\(agentCfg\)/);
  assert.match(wired, /jobTimeoutMin:\s*periodMin/);
  assert.doesNotMatch(wired, /cfgNow\.jobTimeoutMin/);
  assert.match(wired, /RENTAL_PERIOD/);
});

test('cli.js applies a paid rental extension to the lease from BOTH delivery paths', () => {
  assert.match(CLI, /case 'job\.extension_paid':/, 'the paid webhook must be handled');
  const webhookCase = CLI.slice(CLI.indexOf("case 'job.extension_paid':"), CLI.indexOf("case 'job.extension_rejected':"));
  assert.match(webhookCase, /applyRentalExtension\(/);
  const poll = CLI.slice(CLI.indexOf('Poll-mode fallback: check for pending extension'), CLI.indexOf('Sweep queued reactivation entries'));
  assert.match(poll, /status === 'paid'/, 'the poll fallback must cover a dropped webhook — the box dies at expiry otherwise');
  assert.match(poll, /applyRentalExtension\(/);
});

test('a labour extension waits for a free slot instead of being rejected', () => {
  const handler = CLI.slice(CLI.indexOf('async function handleExtensionRequest'), CLI.indexOf('Insert a job into the priority queue'));
  const gate = handler.indexOf('const canApprove = queueEmpty && slotsOpen && cpuOk && memOk');
  assert.ok(gate > 0);
  const tail = handler.slice(gate);
  assert.match(tail, /return \{ deferred: true \}/);
  assert.equal(tail.includes('rejectExtension'), false, 'host capacity must not reject the extension');
});

test('cli.js decides rental extensions on the lease, not on host CPU/RAM', () => {
  const handler = CLI.slice(CLI.indexOf('async function handleExtensionRequest'), CLI.indexOf('Insert a job into the priority queue'));
  const rentalBranch = handler.indexOf("kind === 'gpu-rental'");
  const cpuGate = handler.indexOf('roomForMore(');
  assert.ok(rentalBranch > 0, 'rental jobs need their own decision');
  assert.ok(cpuGate > rentalBranch, 'the rental branch must return before the host-capacity gate');
  assert.match(handler.slice(rentalBranch, cpuGate), /decideRentalExtension\(/);
});

test('cli.js re-adopts live rentals on boot, after crash recovery and before the first poll', () => {
  const recovery = CLI.indexOf('await handleCrashRecovery(state);');
  const adopt = CLI.indexOf('await readoptLiveRentals(state)', recovery);
  const firstPoll = CLI.indexOf('await pollForJobs(state);', recovery);
  assert.ok(adopt > recovery, 'crash recovery clears active-jobs.json — re-adopt after it, never before');
  assert.ok(adopt < firstPoll, 'the teardown sweep must already see the rental on the first pass');
  const start = CLI.indexOf('function readoptLiveRentals(state) {');
  const bootAdopt = CLI.slice(start, CLI.indexOf('\n}\n', start));
  assert.match(bootAdopt, /outboundSshV1:\s*!!state\.outboundSshV1/, 'restart must re-attach the public SSH door');
  assert.match(bootAdopt, /signMessage:/, 'attach challenge is J41-COMPUTE-ATTACH| signed by the seller');
});

test('cli.js tells the buyer their new expiry from both paid paths', () => {
  const helper = CLI.slice(CLI.indexOf('async function announceRentalExtension'), CLI.indexOf('Auto-approve or reject extension requests'));
  assert.match(helper, /sendChatMessage\(/, 'the only expiry a renter sees is the one sealed at hire — an extension must send a new one');
  assert.match(helper, /result\.expiresAt/);
  const webhookCase = CLI.slice(CLI.indexOf("case 'job.extension_paid':"), CLI.indexOf("case 'job.extension_rejected':"));
  assert.match(webhookCase, /announceRentalExtension\(/);
  const poll = CLI.slice(CLI.indexOf('Poll-mode fallback: check for pending extension'), CLI.indexOf('Sweep queued reactivation entries'));
  assert.match(poll, /announceRentalExtension\(/);
});

test('releasing a jail removes the renter workspace from the host', async () => {
  const { HomeGpuProvider } = require('../src/providers/home-gpu');
  const leaseId = 'home:cleanup-1';
  const jailDir = path.join(TEST_HOME, '.j41', 'dispatcher', 'jails', leaseId);
  fs.mkdirSync(jailDir, { recursive: true });
  fs.writeFileSync(path.join(jailDir, 'renter-secret.txt'), 'a stranger left this here');

  const p = new HomeGpuProvider({ device_index: 9, docker: {} });
  p._forceRemove = async () => {};
  await p.release({ id: leaseId, meta: { device_index: 9 } });

  assert.equal(fs.existsSync(jailDir), false, 'a past renter\'s files must not outlive the rental');
});
