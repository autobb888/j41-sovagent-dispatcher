'use strict';
/**
 * A rented computer in a sealed hire: it is started with the buyer's own key, and how to reach it goes to nobody but the hire itself, which tells the buyer. The
 * real controller and the real provider over a Docker that keeps its files; Junction41 is a stand-in that notes each call.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-sealed-rental-'));
os.homedir = () => process.env.HOME;
process.env.NODE_ENV = 'test';

const assert = require('node:assert/strict');
const test = require('node:test');
const { accessText, sshLine } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { createSupplyController } = require('../src/compute-supply');
const { loadActiveJobs, loadLeases, loadRentalSshSecret } = require('../src/config');
const { createProvider } = require('../src/providers');
const rental = require('../src/rental-worker');
const { jailDocker, jailSettings } = require('./helpers/jail-docker');

const THEIRS = sshLine(new Uint8Array(32).fill(7));
const KEYS = '/home/renter/.ssh/authorized_keys';
const PUB = '/etc/ssh/ssh_host_ed25519_key.pub';
const HOUR = 3600_000;
const AGENT = { id: 'gpu', identity: 'gpu@', iAddress: 'iGpu', address: 'Rgpu' };

let n = 0;
/** A machine at Vast that comes up at once, with the host key that the start script brought. */
function vastSettings() {
  let onstart = '';
  const json = (body) => ({ ok: true, status: 200, json: async () => body, text: async () => JSON.stringify(body) });
  return {
    type: 'vast', api_key: 'k', __askHostKey: async () => /ssh-ed25519 [A-Za-z0-9+/]{68}(?= j41-host)/.exec(onstart)?.[0] ?? null, __hostKeyEveryMs: 5,
    fetchImpl: async (url, { method, body } = {}) => {
      if (method === 'PUT') { ({ onstart } = JSON.parse(body)); return json({ new_contract: 5 }); }
      if (/bundles|offers|search/.test(url)) return json({ offers: [{ id: 7, dph_total: 0.2, gpu_name: 'RTX 4090', num_gpus: 1, gpu_ram: 24000, reliability2: 0.99, rentable: true, verified: true }] });
      return json({ instances: [{ id: 5, actual_status: 'running', ssh_host: 'ssh5.vast.ai', ssh_port: 20022, ssh_password: 'open-sesame' }] });
    },
  };
}

function scene({ relay = false, onStart, host = 'gpu.example.com', vast = false } = {}) {
  n += 1;
  const s = { calls: [], heard: [], lines: [], attached: [], dropped: 0, job: { id: `job-${n}`, status: 'in_progress', amount: 0.5, currency: 'VRSCTEST', leaseHours: 1, buyerVerusId: 'iBuyer', buyerPayAddress: 'Rbuyer', sealed: { accepted: true }, payment: { verified: true } } };
  s.docker = jailDocker({ onStart });
  const cfg = { compute: { max_usd_per_hour: 1, providers: { home: vast ? vastSettings() : jailSettings(s.docker, { ssh_hostname: host, device_index: n }) } } };
  const make = () => createSupplyController({ cfg, agentConfigs: new Map() });
  s.client = new Proxy({}, { get: (_, name) => (name === 'then' ? undefined : async (...args) => { s.calls.push([name, ...args]); return name === 'getJob' ? s.job : []; }) });
  const attachEdge = async () => { const port = 40000 + s.attached.length; s.attached.push(port); return { host: 'edge.example.com', port, remote: { destroy() { s.dropped += 1; }, once() {}, on() {} }, local: null, stopWatch() {} }; };
  s.state = {
    agents: [AGENT], active: new Map(), available: [AGENT], seen: new Map(), outboundSshV1: relay, computeSupply: make(), emitEvent() {},
    sealedHires: { of: () => ({ seller: { heard: (id) => { s.heard.push(id); } } }) },
  };
  s.edge = { attachEdge, signMessage: async () => 'sig' };
  s.start = (more = {}) => said(s, () => rental.startRentalJob({
    state: s.state, job: s.job, agentInfo: AGENT, controller: s.state.computeSupply, provider: createProvider(cfg.compute.providers.home.type, { id: 'home', ...cfg.compute.providers.home }), providerName: 'home', client: s.client,
    signDeliver: async () => { throw new Error('something was signed for a delivery that Junction41 can read'); }, jobTimeoutMin: 60, periodPrice: 0.5, renterKey: THEIRS, outboundSshV1: relay, ...s.edge, ...more,
  }));
  s.restart = async () => {
    s.state.computeSupply = make();
    await s.state.computeSupply.releaseOrphansOnBoot(() => true);
    s.state.active = new Map();
    s.heard.length = 0;
    return said(s, () => rental.adoptLiveRentals({ state: s.state, getSession: async () => ({ client: s.client }), persist() {}, ...s.edge }));
  };
  s.access = () => rental.accessOf(s.state, s.job.id);
  s.active = () => s.state.active.get(s.job.id);
  s.lease = () => Object.values(loadLeases()).find((l) => l.jobId === s.job.id);
  s.box = () => s.docker.containers.at(-1);
  /** What Junction41 was told, without what only asks it. */
  s.told = () => s.calls.filter(([name]) => !['getJob', 'getExtensions'].includes(name));
  return s;
}
/** Runs it, and keeps every line that it prints. */
async function said(s, run) {
  const real = { log: console.log, warn: console.warn, error: console.error };
  for (const name of Object.keys(real)) console[name] = (...a) => { s.lines.push(a.join(' ')); };
  try { return await run(); } finally { Object.assign(console, real); }
}
const hostKeyIn = (box) => box.text(PUB).split(' ').slice(0, 2).join(' ');

for (const relay of [false, true]) {
  test(`a computer of a sealed hire, ${relay ? 'through the relay' : 'reached directly'}: it opens to the buyer's key alone, and neither Junction41 nor a line of the log has the way in`, async () => {
    const s = scene({ relay });
    await s.start();
    assert.equal(s.box().text(KEYS), `${THEIRS}\n`);
    assert.deepEqual(s.told(), [['confirmWorkerAttached', s.job.id]]);
    assert.deepEqual(s.heard, [s.job.id], 'the hire hears that there is something to tell its buyer');
    const access = await s.access();
    assert.deepEqual(access, { at: relay ? 'relay' : { host: 'gpu.example.com', port: 2222 }, hostKey: hostKeyIn(s.box()), user: 'renter' });
    assert.ok(accessText(access), 'and the SDK writes it');
    assert.doesNotMatch(s.lines.join('\n'), /ssh-ed25519|example\.com|2222|4000\d/);
    assert.equal(loadRentalSshSecret(s.job.id), null, 'nor does a file here have a login');
    assert.doesNotMatch(JSON.stringify([s.lease(), loadActiveJobs()]), /PRIVATE KEY|password/i);
    assert.equal(loadActiveJobs()[s.job.id].isSealed, true);
    assert.equal(s.lease().isSealed, true);
    assert.equal(s.state.available.length, 0);
  });
}

test('after a restart it goes on: the buyer\'s key still opens it, Junction41 gets nothing, and the hire looks again at what the buyer was told', async () => {
  for (const relay of [false, true]) {
    const s = scene({ relay });
    await s.start();
    const before = await s.access();
    s.calls.length = 0;
    assert.equal(await s.restart(), 1);
    assert.deepEqual(s.told(), []);
    assert.deepEqual(s.heard, [s.job.id]);
    assert.deepEqual(await s.access(), before);
    assert.equal(s.attached.length, relay ? 2 : 0);
    assert.doesNotMatch(s.lines.join('\n'), /ssh-ed25519|example\.com|4000\d/);
  }
});

test('a payment that is held back takes the key out of the computer, and nobody is told a way in meanwhile. The buyer\'s key is back once it has come', async () => {
  for (const relay of [false, true]) {
    const s = scene({ relay });
    await s.start();
    s.calls.length = 0;
    s.heard.length = 0;
    await said(s, () => rental.holdRentalForPayment(s.state, s.job.id));
    if (!relay) assert.equal(s.box().text(KEYS).trim(), '');
    assert.equal(s.box().isPaused, true);
    assert.equal(await s.access(), null);
    assert.deepEqual(s.heard, []);
    await said(s, () => rental.releaseRentalPaymentHold(s.state, s.job.id, { client: s.client, ...s.edge }));
    assert.equal(s.box().text(KEYS).trim(), THEIRS);
    assert.deepEqual(s.told(), []);
    assert.deepEqual(s.heard, [s.job.id]);
    assert.equal((await s.access()).hostKey, hostKeyIn(s.box()));
  }
});

test('the relay is taken up again later, and Junction41 still gets no way in: the buyer asks it for the port of now', async () => {
  const s = scene({ relay: true });
  await s.start();
  s.calls.length = 0;
  s.heard.length = 0;
  Object.assign(s.active(), { edge: null, edgeRetry: { failures: 0, nextAt: 0 } });
  assert.equal(await said(s, () => rental.retryRentalEdge(s.state, s.job.id, { client: s.client, ...s.edge })), true);
  assert.deepEqual(s.told(), []);
  assert.deepEqual(s.heard, [s.job.id]);
  assert.equal((await s.access()).at, 'relay');
});

test('a computer elsewhere has an address of its own, so its buyer reaches it there also where the relay is on, and its password goes to nobody', async () => {
  const s = scene({ relay: true, vast: true });
  await s.start();
  const { at, hostKey, user } = await s.access();
  assert.deepEqual([at, user, s.attached], [{ host: 'ssh5.vast.ai', port: 20022 }, 'root', []]);
  assert.equal(hostKey, s.lease().meta.hostKey);
  assert.doesNotMatch(JSON.stringify([s.lease(), s.calls, s.lines]), /open-sesame|PRIVATE KEY/);
  assert.equal(await s.restart(), 1);
  assert.deepEqual([s.told().map(([name]) => name), s.attached, s.heard], [['confirmWorkerAttached'], [], [s.job.id]]);
});

test('a computer whose host key can\'t be read is given to nobody: it is taken back, and the hire is still free to start another one', async () => {
  const s = scene({ onStart: (files) => files.delete(PUB) });
  await assert.rejects(() => s.start(), { code: 'COMPUTER_NO_HOST_KEY' });
  assert.equal(s.box().isRemoved, true);
  assert.equal(s.lease()?.state ?? 'released', 'released');
  assert.deepEqual([s.active(), s.told(), s.heard], [undefined, [], []]);
});

test('a computer that comes with a password, and with no key of its own, is given to nobody', async () => {
  const s = scene();
  let isTakenBack = false;
  const provider = {
    capabilities: { canSsh: true }, discover: async () => [{ usdPerHour: 0, meta: {} }], acquire: async () => ({ id: 'other-1', state: 'pending', usdPerHour: 0, meta: {} }),
    waitReady: async (lease) => ({ ...lease, state: 'ready', ssh: { host: 'gpu.example.com', port: 22, user: 'root', password: 'open-sesame' } }), release: async (lease) => { isTakenBack = true; return { ...lease, state: 'released' }; },
  };
  await assert.rejects(() => s.start({ provider }), /RENTAL_NOT_READY/);
  assert.deepEqual([isTakenBack, s.active(), s.told(), s.heard], [true, undefined, [], []]);
});

test('without the relay a computer that only the seller\'s own network reaches is given to nobody', async () => {
  const s = scene({ host: '192.168.1.20' });
  await assert.rejects(() => s.start(), /RENTAL_LAN_HOST/);
  assert.equal(s.box().isRemoved, true);
  assert.deepEqual([s.active(), s.heard], [undefined, []]);
});

test('there is no way in to tell once the computer is gone or its time is over', async () => {
  const s = scene();
  await s.start();
  const { id } = s.lease();
  const at = Date.now();
  s.state.computeSupply.getLeases().find((l) => l.id === id).expiresAt = at - 1;
  assert.equal(await s.access(), null);
  s.state.computeSupply.getLeases().find((l) => l.id === id).expiresAt = at + HOUR;
  assert.notEqual(await s.access(), null);
  await said(s, () => rental.stopRentalJob(s.state, s.job.id));
  assert.equal(await s.access(), null);
  assert.equal(s.box().isRemoved, true);
});
