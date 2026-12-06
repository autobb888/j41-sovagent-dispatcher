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

test('startRentalJob passes the job lease minutes into acquireRentalLease', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/rental-worker.js'), 'utf8');
  assert.match(src, /leaseMin: rentalLeaseMinutes\(job, periodMin\)/);
});
