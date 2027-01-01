'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-rental-worker-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
const { isGpuRentalJob, startRentalJob, stopRentalJob, shouldTeardownRental } = require('../src/rental-worker');

test('isGpuRentalJob is true only for gpu-rental services', () => {
  assert.equal(isGpuRentalJob({ serviceType: 'gpu-rental' }), true);
  assert.equal(isGpuRentalJob({ serviceId: 's1' }, [{ id: 's1', serviceType: 'gpu-rental' }]), true);
  assert.equal(isGpuRentalJob({ serviceId: 's1' }, [{ id: 's1', serviceType: 'api-endpoint' }]), false);
  assert.equal(isGpuRentalJob({ serviceType: 'agent' }), false);
});

test('startRentalJob acquires + seals and does not invoke startJobContainer', async () => {
  const startedContainers = [];
  const state = { active: new Map(), emitEvent() {} };
  const provider = {
    get capabilities() { return { canSsh: true, canProvision: true, canScaleToZero: true, isElastic: false }; },
    async discover() { return [{ provider: 'home-gpu', usdPerHour: 0, meta: {} }]; },
    async acquire() { return { id: 'home:1', provider: 'home-gpu', state: 'pending', usdPerHour: 0, ssh: null, meta: {} }; },
    async waitReady(l) { return { ...l, state: 'ready', ssh: { host: 'gpu.example.com', port: 2222, user: 'renter', password: 'x' } }; },
    async release(l) { return { ...l, state: 'released' }; },
  };
  const { createSupplyController } = require('../src/compute-supply');
  const controller = createSupplyController({ cfg: { compute: { enabled: true, max_usd_per_hour: 0, providers: {} } }, agentConfigs: new Map(), now: () => 1000 });
  const client = {
    async postRentalSecret() {},
    async deliverJob() { return {}; },
    async confirmWorkerAttached() {},
  };
  await startRentalJob({
    state, job: { id: 'job-1', jobHash: 'h', serviceType: 'gpu-rental', payment: { verified: true } },
    agentInfo: { id: 'gpu-1' }, controller, provider, client,
    signDeliver: ({ hash }) => ({ signature: 's', timestamp: 1, hash }),
    startJobContainer: async () => { startedContainers.push('nope'); },
    now: 1000,
  });
  assert.equal(startedContainers.length, 0);
  assert.equal(state.active.get('job-1').kind, 'gpu-rental');
});

test('startRentalJob confirms worker-attached and records leaseId, never a docker job-agent', async () => {
  const attached = [];
  const state = { active: new Map(), available: [{ id: 'gpu-1' }], emitEvent() {} };
  const provider = {
    get capabilities() { return { canSsh: true, canProvision: true, canScaleToZero: true, isElastic: false }; },
    async discover() { return [{ provider: 'home-gpu', usdPerHour: 0, meta: {} }]; },
    async acquire() { return { id: 'home:1', provider: 'home-gpu', state: 'pending', usdPerHour: 0, ssh: null, meta: {} }; },
    async waitReady(l) { return { ...l, state: 'ready', ssh: { host: 'gpu.example.com', port: 2222, user: 'renter', password: 'x' } }; },
    async release(l) { return { ...l, state: 'released' }; },
  };
  const { createSupplyController } = require('../src/compute-supply');
  const controller = createSupplyController({ cfg: { compute: { enabled: true, max_usd_per_hour: 0, providers: {} } }, agentConfigs: new Map(), now: () => 1000 });
  const client = {
    async postRentalSecret() {},
    async deliverJob() { return {}; },
    async confirmWorkerAttached(jobId) { attached.push(jobId); },
  };
  await startRentalJob({
    state, job: { id: 'job-1', jobHash: 'h', serviceType: 'gpu-rental', payment: { verified: true } },
    agentInfo: { id: 'gpu-1' }, controller, provider, client,
    signDeliver: ({ hash }) => ({ signature: 's', timestamp: 1, hash }),
    now: 1000,
  });
  assert.deepEqual(attached, ['job-1']);
  const rec = state.active.get('job-1');
  assert.equal(rec.kind, 'gpu-rental');
  assert.equal(rec.leaseId, 'home:1');
  assert.equal(rec.agentId, 'gpu-1');
  assert.equal(rec.container, undefined);
  assert.equal(state.available.length, 0);
});

test('startRentalJob with outboundSshV1 seals attach host:port not the jail LAN host', async () => {
  const posted = [];
  const state = { active: new Map(), emitEvent() {} };
  const provider = {
    get capabilities() { return { canSsh: true, canProvision: true, canScaleToZero: true, isElastic: false }; },
    async discover() { return [{ provider: 'home-gpu', usdPerHour: 0, meta: {} }]; },
    async acquire() { return { id: 'home:1', provider: 'home-gpu', state: 'pending', usdPerHour: 0, ssh: null, meta: {} }; },
    async waitReady(l) {
      return { ...l, state: 'ready', ssh: { host: '192.168.1.50', port: 2222, user: 'renter', privateKey: 'KEY' } };
    },
    async release(l) { return { ...l, state: 'released' }; },
  };
  const { createSupplyController } = require('../src/compute-supply');
  const controller = createSupplyController({ cfg: { compute: { enabled: true, max_usd_per_hour: 0, providers: {} } }, agentConfigs: new Map(), now: () => 1000 });
  const client = {
    async postRentalSecret(jobId, body) { posted.push(body.ssh); },
    async deliverJob() { return {}; },
    async confirmWorkerAttached() {},
  };
  await startRentalJob({
    state,
    job: { id: 'job-1', jobHash: 'h', serviceType: 'gpu-rental', payment: { verified: true } },
    agentInfo: { id: 'gpu-1' },
    controller,
    provider,
    client,
    signDeliver: ({ hash }) => ({ signature: 's', timestamp: 1, hash }),
    outboundSshV1: true,
    attachEdge: async () => ({ host: 'gpu.junction41.io', port: 40123 }),
    now: 1000,
  });
  assert.equal(posted[0].host, 'gpu.junction41.io');
  assert.equal(posted[0].port, 40123);
  assert.equal(posted[0].privateKey, 'KEY');
  assert.equal(posted[0].host !== '192.168.1.50', true);
});

test('startRentalJob re-seals rental-secret when outbound TCP dies before first SSH', async () => {
  const posted = [];
  const handlers = {};
  const remote = {
    pipe() { return remote; },
    unpipe() {},
    setKeepAlive() {},
    setNoDelay() {},
    on(ev, fn) { (handlers[ev] = handlers[ev] || []).push(fn); return remote; },
    once(ev, fn) { (handlers[ev] = handlers[ev] || []).push(fn); return remote; },
    emit(ev) { for (const fn of handlers[ev] || []) fn(); },
    destroy() {},
  };
  let attachCount = 0;
  const state = { active: new Map(), emitEvent() {} };
  const provider = {
    get capabilities() { return { canSsh: true, canProvision: true, canScaleToZero: true, isElastic: false }; },
    async discover() { return [{ provider: 'home-gpu', usdPerHour: 0, meta: {} }]; },
    async acquire() { return { id: 'home:1', provider: 'home-gpu', state: 'pending', usdPerHour: 0, ssh: null, meta: {} }; },
    async waitReady(l) {
      return { ...l, state: 'ready', ssh: { host: '192.168.1.50', port: 2222, user: 'renter', privateKey: 'KEY' } };
    },
    async release(l) { return { ...l, state: 'released' }; },
  };
  const { createSupplyController } = require('../src/compute-supply');
  const controller = createSupplyController({ cfg: { compute: { enabled: true, max_usd_per_hour: 0, providers: {} } }, agentConfigs: new Map(), now: () => 1000 });
  const client = {
    async postRentalSecret(jobId, body) { posted.push({ jobId, port: body.ssh.port }); },
    async deliverJob() { return {}; },
    async confirmWorkerAttached() {},
  };
  await startRentalJob({
    state,
    job: { id: 'job-1', jobHash: 'h', serviceType: 'gpu-rental', payment: { verified: true } },
    agentInfo: { id: 'gpu-1' },
    controller,
    provider,
    client,
    signDeliver: ({ hash }) => ({ signature: 's', timestamp: 1, hash }),
    outboundSshV1: true,
    attachEdge: async () => {
      attachCount += 1;
      if (attachCount === 1) {
        return { host: 'sovcompute.junction41.io', port: 40002, remote, stopHold() {} };
      }
      return { host: 'sovcompute.junction41.io', port: 40003, remote: { destroy() {} }, stopHold() {} };
    },
    now: 1000,
  });
  assert.equal(posted[0].port, 40002);
  remote.emit('close');
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(attachCount, 2);
  assert.equal(posted[posted.length - 1].port, 40003);
});

test('startRentalJob releases the jail if attach returns 402', async () => {
  const released = [];
  const state = { active: new Map(), emitEvent() {} };
  const provider = {
    get capabilities() { return { canSsh: true, canProvision: true, canScaleToZero: true, isElastic: false }; },
    async discover() { return [{ provider: 'home-gpu', usdPerHour: 0, meta: {} }]; },
    async acquire() { return { id: 'home:1', provider: 'home-gpu', state: 'pending', usdPerHour: 0, ssh: null, meta: {} }; },
    async waitReady(l) {
      return { ...l, state: 'ready', ssh: { host: '192.168.1.50', port: 2222, user: 'renter', privateKey: 'KEY' } };
    },
    async release(l) { released.push(l.id); return { ...l, state: 'released' }; },
  };
  const { createSupplyController } = require('../src/compute-supply');
  const controller = createSupplyController({ cfg: { compute: { enabled: true, max_usd_per_hour: 0, providers: {} } }, agentConfigs: new Map(), now: () => 1000 });
  const client = { async postRentalSecret() {}, async deliverJob() { return {}; }, async confirmWorkerAttached() {} };
  await assert.rejects(() => startRentalJob({
    state,
    job: { id: 'job-1', jobHash: 'h', serviceType: 'gpu-rental', payment: { verified: true } },
    agentInfo: { id: 'gpu-1' },
    controller,
    provider,
    client,
    signDeliver: ({ hash }) => ({ signature: 's', timestamp: 1, hash }),
    outboundSshV1: true,
    attachEdge: async () => {
      const e = new Error('COMPUTE_EDGE_UNPAID');
      e.code = 'COMPUTE_EDGE_UNPAID';
      e.statusCode = 402;
      throw e;
    },
    now: 1000,
  }), /COMPUTE_EDGE_UNPAID/);
  assert.ok(released.length >= 1);
  assert.equal(state.active.size, 0);
});

test('cli.js skips LLM preflight for gpu-rental and routes start to startRentalJob', () => {
  const CLI = fs.readFileSync(require.resolve('../src/cli.js'), 'utf8');
  const requested = CLI.slice(CLI.indexOf("case 'job.requested'"), CLI.indexOf("case 'job.started'"));
  assert.match(requested, /isGpuRentalJob/, 'job.requested must detect gpu-rental');
  assert.match(requested, /modelAllowsAccept/, 'LLM path still preflights');
  const started = CLI.slice(CLI.indexOf("case 'job.started'"), CLI.indexOf("case 'file.uploaded'"));
  assert.match(started, /startRentalJob/, 'job.started must call startRentalJob for rentals');
  assert.match(started, /startJob/, 'LLM startJob remains for non-rental');
  const bounty = CLI.slice(CLI.indexOf("case 'bounty.awarded'"), CLI.indexOf("case 'job.extension_approved'"));
  assert.match(bounty, /isGpuRentalJob|gpu-rental/);
  assert.match(bounty, /skip(?:ping)? startJob|LLM-only/i);
  const pollPart = CLI.slice(0, CLI.indexOf('async function handleWebhookEvent'));
  assert.match(pollPart, /isGpuRentalJob/, 'poll accept must skip LLM preflight for gpu-rental');
  assert.match(pollPart, /seen\.delete/, 'failed start must unsee so poll retries a paid gpu-rental');
  const cancelled = CLI.slice(CLI.indexOf("case 'job.cancelled'"), CLI.indexOf("case 'job.delivery_rejected'"));
  assert.match(cancelled, /kind === 'gpu-rental'/, 'job.cancelled must branch on gpu-rental');
  assert.match(cancelled, /stopRentalJob/, 'job.cancelled must release via stopRentalJob, not container.stop');
  assert.match(CLI, /shouldTeardownRental/, 'cleanup must teardown rentals on terminal/expiry, not skip forever');
});

test('stopRentalJob releases the lease, returns the agent, and never touches container.stop', async () => {
  const released = [];
  const stopped = [];
  const agentInfo = { id: 'gpu-1' };
  const container = { stop: async () => { stopped.push('nope'); } };
  const state = {
    active: new Map([['job-1', {
      kind: 'gpu-rental', leaseId: 'home:1', agentId: 'gpu-1', agentInfo, container,
    }]]),
    available: [],
    retries: new Map(),
    emitEvent() {},
    computeSupply: {
      getLeases() { return [{ id: 'home:1', jobId: 'job-1', state: 'ready' }]; },
      async releaseLease(l) { released.push(l.id); l.state = 'released'; },
    },
  };
  const ok = await stopRentalJob(state, 'job-1');
  assert.equal(ok, true);
  assert.deepEqual(released, ['home:1']);
  assert.equal(stopped.length, 0);
  assert.equal(state.active.has('job-1'), false);
  assert.equal(state.available[0] && state.available[0].id, 'gpu-1');
});

test('a sealed hire hears at once that its computer was taken down, unless it asked for that itself: nobody else tells its buyer', async () => {
  const agentInfo = { id: 'gpu-1' };
  const heard = [];
  const state = {
    active: new Map(), available: [], retries: new Map(), emitEvent() {}, computeSupply: { getLeases: () => [], releaseLease: async () => {} },
    sealedHires: { of: (who) => who === agentInfo && { seller: { heard: (jobId) => heard.push(jobId) } } },
  };
  for (const [jobId, isSealed, more] of [['job-1', true], ['job-2', true, { isAsked: true }], ['job-3', false]]) {
    state.active.set(jobId, { kind: 'gpu-rental', leaseId: `home:${jobId}`, agentId: 'gpu-1', agentInfo, isSealed });
    await stopRentalJob(state, jobId, more);
  }
  assert.deepEqual(heard, ['job-1']);
});

test('shouldTeardownRental releases on completed or cancel, and keeps a delivered lease until expiry', () => {
  const lease = { id: 'home:1', jobId: 'job-1', state: 'ready', expiresAt: 5000 };
  const state = {
    computeSupply: { getLeases() { return [lease]; } },
  };
  const active = { kind: 'gpu-rental', leaseId: 'home:1' };
  assert.equal(shouldTeardownRental({ state, jobId: 'job-1', active, job: { status: 'delivered' }, now: 1000 }), false);
  assert.equal(shouldTeardownRental({ state, jobId: 'job-1', active, job: { status: 'completed' }, now: 1000 }), true);
  assert.equal(shouldTeardownRental({ state, jobId: 'job-1', active, job: { status: 'cancelled' }, now: 1000 }), true);
  assert.equal(shouldTeardownRental({ state, jobId: 'job-1', active, job: { status: 'resolved' }, now: 1000 }), true);
  assert.equal(shouldTeardownRental({ state, jobId: 'job-1', active, job: { status: 'in_progress' }, now: 1000 }), false);
  assert.equal(shouldTeardownRental({ state, jobId: 'job-1', active, job: { status: 'in_progress' }, now: 5000 }), true);
  assert.equal(shouldTeardownRental({
    state: { computeSupply: { getLeases() { return []; } } },
    jobId: 'job-1', active, job: { status: 'in_progress' }, now: 1000,
  }), true);
});

// Wave 2 A: a discounted rental gets the full listed period at the discounted price, and the
// buyer's data-sharing terms are recorded on the lease.
function discountedRig() {
  const state = { active: new Map(), emitEvent() {} };
  const provider = {
    get capabilities() { return { canSsh: true, canProvision: true, canScaleToZero: true, isElastic: false }; },
    async discover() { return [{ provider: 'home-gpu', usdPerHour: 0, meta: {} }]; },
    async acquire() { return { id: 'home:9', provider: 'home-gpu', state: 'pending', usdPerHour: 0, ssh: null, meta: {} }; },
    async waitReady(l) { return { ...l, state: 'ready', ssh: { host: 'gpu.example.com', port: 2222, user: 'renter', password: 'x' } }; },
    async release(l) { return { ...l, state: 'released' }; },
  };
  const { createSupplyController } = require('../src/compute-supply');
  const controller = createSupplyController({ cfg: { compute: { enabled: true, max_usd_per_hour: 0, providers: {} } }, agentConfigs: new Map(), now: () => 1000 });
  const client = { async postRentalSecret() {}, async deliverJob() { return {}; }, async confirmWorkerAttached() {} };
  return { state, provider, controller, client };
}
const TERMS = { retention: 'none', allowTraining: true, allowThirdParty: true, requireDeletionAttestation: false };

test('a discounted rental: full listed period, period price is the list price, terms on the lease', async () => {
  const { state, provider, controller, client } = discountedRig();
  const { lease } = await startRentalJob({
    state, job: { id: 'job-d', jobHash: 'h', serviceType: 'gpu-rental', amount: 1.5, minAcceptableAmount: 1.5, dataTerms: TERMS, payment: { verified: true } },
    agentInfo: { id: 'gpu-1' }, controller, provider, client,
    signDeliver: ({ hash }) => ({ signature: 's', timestamp: 1, hash }),
    jobTimeoutMin: 240, periodPrice: 2, now: 1000,
  });
  assert.equal(lease.expiresAt, 1000 + 240 * 60000, 'the whole listed period, not 75% of it');
  assert.equal(lease.rentalPeriodAmount, 2, 'extensions are priced at the list price, not the discounted amount');
  assert.deepEqual(lease.dataTerms, TERMS);
  assert.deepEqual(state.active.get('job-d').dataTerms, TERMS);
});

test('a rental without a listed price in its currency: periods at the price that J41 says the job was agreed at, in the job\'s currency', async () => {
  // J41 before `pricing.currency` shows the listing's first price, in whatever currency that is: no extension is sold at it.
  for (const [currency, expect] of [['VRSCTEST', 2], [undefined, null], ['USDT', null]]) {
    const { state, provider, controller, client } = discountedRig();
    const { lease } = await startRentalJob({
      state, job: { id: 'job-e', jobHash: 'h', serviceType: 'gpu-rental', amount: 1.5, currency: 'VRSCTEST', pricing: { servicePrice: 2, currency }, payment: { verified: true } },
      agentInfo: { id: 'gpu-1' }, controller, provider, client,
      signDeliver: ({ hash }) => ({ signature: 's', timestamp: 1, hash }),
      jobTimeoutMin: 60, periodPrice: null, now: 1000,
    });
    assert.equal(lease.rentalPeriodAmount, expect, String(currency));
    assert.equal(lease.dataTerms, null);
  }
});
