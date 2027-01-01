'use strict';
// WS4: lease for the job's lease hours (J41 jobs.lease_hours -> job.leaseHours).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'); const os = require('os'); const path = require('path');
const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-rental-lh-'));
process.env.HOME = TEST_HOME; os.homedir = () => TEST_HOME;
const { createSupplyController } = require('../src/compute-supply');
const { acquireRentalLease, rentalLeaseMinutes } = require('../src/rental-job');

function sshProvider() {
  return {
    get capabilities() { return { canProvision: true, canSsh: true, canScaleToZero: false, isElastic: true }; },
    async discover() { return [{ provider: 'vast', usdPerHour: 0.3, gpu: { name: 'A100' }, meta: { askId: 1 } }]; },
    async acquire(c) { return { id: 'vast:r1', provider: 'vast', state: 'pending', usdPerHour: c.usdPerHour, baseUrl: null, ssh: null, meta: {} }; },
    async waitReady(l) { return { ...l, state: 'ready', ssh: { host: '9.9.9.9', port: 22, user: 'root', privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----\nk\n' } }; },
    async release(l) { return { ...l, state: 'released' }; },
  };
}

test('rentalLeaseMinutes: leaseHours 4 -> 240; missing/invalid falls back to the listing period', () => {
  assert.equal(rentalLeaseMinutes({ leaseHours: 4 }, 60), 240);
  assert.equal(rentalLeaseMinutes({ leaseHours: 0.5 }, 60), 30);
  assert.equal(rentalLeaseMinutes({}, 60), 60);
  assert.equal(rentalLeaseMinutes({ leaseHours: null }, 120), 120);
  assert.equal(rentalLeaseMinutes({ leaseHours: 0 }, 60), 60);
  assert.equal(rentalLeaseMinutes({ leaseHours: 'x' }, 60), 60);
});

test('a job with leaseHours 4 leases for 4h; the period (for extensions) stays the listing period', async () => {
  const ctrl = createSupplyController({ cfg: { compute: { enabled: true, max_usd_per_hour: 1, providers: {} } }, agentConfigs: new Map(), now: () => 1000 });
  const { lease } = await acquireRentalLease({
    controller: ctrl, provider: sshProvider(), jobId: 'j', agentId: 'a', jobTimeoutMin: 60,
    leaseMin: rentalLeaseMinutes({ leaseHours: 4 }, 60), periodAmount: 2, now: 1000,
  });
  assert.equal(lease.expiresAt, 1000 + 240 * 60000);
  assert.equal(lease.rentalPeriodMin, 60);
});

test('a missing leaseHours falls back to the listing period lease', async () => {
  const ctrl = createSupplyController({ cfg: { compute: { enabled: true, max_usd_per_hour: 1, providers: {} } }, agentConfigs: new Map(), now: () => 1000 });
  const { lease } = await acquireRentalLease({
    controller: ctrl, provider: sshProvider(), jobId: 'j', agentId: 'a', jobTimeoutMin: 60,
    leaseMin: rentalLeaseMinutes({}, 60), now: 1000,
  });
  assert.equal(lease.expiresAt, 1000 + 60 * 60000);
});

// Through startRentalJob itself (this was a scan of its source for the call).
function homeProvider() {
  return {
    get capabilities() { return { canSsh: true, canProvision: true, canScaleToZero: true, isElastic: false }; },
    async discover() { return [{ provider: 'home-gpu', usdPerHour: 0, meta: {} }]; },
    async acquire() { return { id: 'home:1', provider: 'home-gpu', state: 'pending', usdPerHour: 0, ssh: null, meta: {} }; },
    async waitReady(l) { return { ...l, state: 'ready', ssh: { host: 'gpu.example.com', port: 2222, user: 'renter', password: 'pw' } }; },
    async release(l) { return { ...l, state: 'released' }; },
  };
}
async function startWith(job) {
  const { startRentalJob } = require('../src/rental-worker');
  const ctrl = createSupplyController({ cfg: { compute: { enabled: true, max_usd_per_hour: 0, providers: {} } }, agentConfigs: new Map(), now: () => 1000 });
  const client = {
    async postRentalSecret() {}, async deliverJob() { return {}; }, async confirmWorkerAttached() {},
    async getExtensions() { return []; }, async getJob() { return { ...job }; },
  };
  await startRentalJob({
    state: { active: new Map(), emitEvent() {} }, job: { jobHash: 'h', serviceType: 'gpu-rental', amount: 8, payment: { verified: true }, ...job },
    agentInfo: { id: 'a' }, controller: ctrl, provider: homeProvider(), client,
    signDeliver: ({ hash }) => ({ signature: 's', timestamp: 1, hash }), jobTimeoutMin: 60, periodPrice: 2, now: 1000,
  });
  return ctrl.getLeases().find((l) => l.jobId === job.id);
}

test('startRentalJob leases for the job\'s lease hours (4 h); the listing period stays the extension unit; no lease hours is one listing period', async () => {
  const lease = await startWith({ id: 'j-lh4', leaseHours: 4 });
  assert.equal(lease.expiresAt, lease.deliveredAt + 240 * 60000);
  assert.equal(lease.rentalPeriodMin, 60);
  const plain = await startWith({ id: 'j-nolh' });
  assert.equal(plain.expiresAt, plain.deliveredAt + 60 * 60000);
});
