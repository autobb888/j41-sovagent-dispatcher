'use strict';
// Task 4c (J41 WS4/WS5/minors plan): a payment hold FREEZES the rental. On home-gpu the jail is
// paused (docker pause = cgroup freezer) after the existing revoke, and unpaused before any
// access is given back. The real HomeGpuProvider, compute-supply controller, rental worker and
// cli poll run here; only Docker is a fake, built from dockerode's own method names
// (container.pause / unpause / inspect / remove / putArchive / getArchive / exec → exec.start)
// and the errors a real daemon (29.x) answers with (see the integration check in the report).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-4c-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
process.env.NODE_ENV = 'test';

const cli = require('../src/cli.js');
const { handleWebhookEvent, pollForJobs } = cli;
const { keyOf } = require('./helpers/key-of');
const { AS_PAID, AS_SIGNED } = require('./helpers/signed-hire');
const wire = require('./fixtures/backend-wire.js');
const rw = require('../src/rental-worker.js');
const supply = require('../src/compute-supply.js');
const { NO_ANSWER_WAIT_MS } = require('../src/rental-end');
const { saidPaid } = require('./helpers/said-paid');
const { HomeGpuProvider } = require('../src/providers/home-gpu');
const { loadLeases } = require('../src/config.js');

const AK = '/home/renter/.ssh/authorized_keys';
const PLATFORM_KEY = 'ssh-ed25519 AAAAC3NzaPLATFORMKEY j41-platform';
const RENTER_KEY = 'ssh-ed25519 AAAAC3NzaRENTEROWNKEY renter@laptop';
const TIMEOUT_MS = 80;
// A hang guard around work that does real things before its Docker calls (a rental start spawns
// ssh-keygen twice and writes lease and lock files; a reconcile tick reads and writes the lease
// file). It only stops a test from hanging when a bound is missing: that a call was cut off by its
// bound is shown by the error the bound itself raises ("did not answer within 80 ms"), never by
// wall-clock time. The guards here used to be 6–12 × TIMEOUT_MS (480–960 ms); on a loaded box the
// time before a start's first Docker call alone was measured at 50–1080 ms, and the F7 start tests
// failed with "still pending after 960 ms" while every bound had fired as it should.
const GUARD_MS = 10_000;

function dockerErr(statusCode, message) {
  const e = new Error(`(HTTP code ${statusCode}) ${message} `);
  e.statusCode = statusCode;
  return e;
}

// One jail. `fail[name]` makes that call throw; `hang[name]` makes it never answer.
function fakeDocker() {
  const tar = require('tar-stream');
  const d = {
    calls: [], files: new Map(), paused: false, running: true, removed: false,
    fail: {}, hang: {}, on: {}, putOpts: [], removeOpts: [], sshIsFile: false, akIsDir: false,
  };
  const step = async (name) => {
    d.calls.push(name);
    if (d.on[name]) await d.on[name]();
    if (d.hang[name]) await new Promise(() => {});
    if (d.fail[name]) throw (typeof d.fail[name] === 'function' ? d.fail[name]() : d.fail[name]);
    if (d.removed) throw dockerErr(404, 'no such container - No such container: ctr-jail');
  };
  const container = {
    id: 'ctr-jail',
    async pause() {
      await step('pause');
      if (!d.running) throw dockerErr(409, 'unexpected - container ctr-jail is not running');
      if (d.paused) throw dockerErr(409, 'unexpected - container ctr-jail is already paused');
      d.paused = true;
    },
    async unpause() {
      await step('unpause');
      if (!d.paused) throw dockerErr(500, 'server error - Container ctr-jail is not paused');
      d.paused = false;
    },
    async inspect() {
      await step('inspect');
      return { State: { Running: d.running, Paused: d.paused, Status: d.paused ? 'paused' : (d.running ? 'running' : 'exited') } };
    },
    async remove(opts) {
      d.removeOpts.push(opts);
      await step('remove');
      d.removed = true;
      d.paused = false;
      d.running = false;
    },
    async putArchive(stream, opts) {
      d.putOpts.push(opts);
      await step('putArchive');
      if (d.sshIsFile) throw dockerErr(400, 'client error, bad parameters - extraction point is not a directory');
      if (d.akIsDir && opts.noOverwriteDirNonDir) throw dockerErr(500, 'server error - cannot overwrite directory "authorized_keys" with non-directory "/home/renter/.ssh"');
      const extract = tar.extract();
      await new Promise((resolve, reject) => {
        extract.on('entry', (hdr, body, next) => {
          const chunks = [];
          body.on('data', (c) => chunks.push(c));
          body.on('end', () => { d.files.set(path.posix.join(opts.path, hdr.name), { type: hdr.type, body: Buffer.concat(chunks).toString('utf8'), mode: hdr.mode }); next(); });
        });
        extract.on('finish', resolve);
        extract.on('error', reject);
        stream.pipe(extract);
      });
      d.akIsDir = false;
    },
    async getArchive(opts) {
      await step('getArchive');
      const f = d.files.get(opts.path);
      if (!f || d.sshIsFile || d.akIsDir) throw dockerErr(404, `no such container - Could not find the file ${opts.path} in container ctr-jail`);
      const pack = tar.pack();
      pack.entry({ name: path.posix.basename(opts.path), type: 'file', mode: 0o600, uid: 1000, gid: 1000 }, f.body);
      pack.finalize();
      return pack;
    },
    async exec() {
      await step('exec');
      // a real daemon refuses an exec in a paused container
      if (d.paused) throw dockerErr(409, 'container stopped/paused - Container ctr-jail is paused, unpause the container before exec');
      // dockerode answers a detached start with the HTTP response stream
      return { async start() { d.calls.push('pkill'); return { destroy() { d.execStreamsClosed = (d.execStreamsClosed || 0) + 1; } }; } };
    },
  };
  d.container = container;
  d.getContainer = () => container;
  return d;
}

function jailCfg(docker) {
  return {
    type: 'home-gpu', ssh_hostname: 'gpu.example.com', ssh_tunnel_port: 2222, device_index: 0, memory_mb: 8192, disk_gb: 40,
    docker, docker_call_timeout_ms: TIMEOUT_MS, authorized_keys_read_timeout_ms: TIMEOUT_MS,
    __probeSsh: async () => true, __nvidiaFiles: [], __nvidiaDevices: [], __apparmorParser: () => {},
  };
}

let seq = 0;
function client(h) {
  return new Proxy({
    async getJob() { if (h.fail) throw new Error('ECONNRESET'); return wire.formatJob(h.be); },
    async getExtensions() { return wire.extensionList(h.be); },
    async postRentalSecret(jobId, body) { h.posted.push({ jobId, body }); return { ok: true }; },
  }, {
    get(target, prop) {
      if (prop in target) return target[prop];
      if (prop === 'then') return undefined;
      return async () => ({ data: [], jobs: [], pending: 0 });
    },
  });
}

// A delivered rental on the real controller + real HomeGpuProvider over the fake Docker.
function jail({ edge = false, provider = null, providerType = 'home-gpu' } = {}) {
  seq++;
  const h = { be: wire.backendState({ serviceType: 'gpu-rental' }), fail: false, posted: [], attaches: [], dropped: [] };
  h.be.db.status = 'delivered';
  const jobId = h.be.db.id;
  const agentInfo = { id: `agent-4c-${seq}`, identity: `agent4c${seq}@`, iAddress: `iAgent4c${seq}`, address: 'Ragent' };
  h.be.db.seller_verus_id = agentInfo.iAddress;
  const docker = fakeDocker();
  const cfg = { compute: { providers: { home: jailCfg(docker) } } };
  const ctrl = supply.createSupplyController({ cfg, agentConfigs: new Map() });
  const leaseId = `home:4c-${seq}`;
  const lease = { id: leaseId, provider: providerType, providerName: provider ? `other${seq}` : 'home', state: 'ready', jobId, boundAgentId: agentInfo.id, expiresAt: Date.now() + 3_600_000, usdPerHour: 0, ssh: { host: 'gpu.example.com', port: 2222, user: 'renter' }, meta: { containerId: 'ctr-jail', publicKey: PLATFORM_KEY } };
  ctrl._injectBoundLease(lease, provider || new HomeGpuProvider(cfg.compute.providers.home), agentInfo.id);
  docker.files.set(AK, { type: 'file', body: `${PLATFORM_KEY}\n${RENTER_KEY}\n`, mode: 0o600 });
  const mkEdge = () => { const s = (n) => ({ destroy() { h.dropped.push(n); } }); return { remote: s('remote'), local: s('local'), edgeSocket: s('edgeSocket'), stopWatch() {} }; };
  const active = { kind: 'gpu-rental', leaseId, agentId: agentInfo.id, agentInfo, edge: edge ? mkEdge() : null };
  const state = {
    hireChecks: AS_SIGNED, paymentLook: AS_PAID, agents: [agentInfo], active: new Map([[jobId, active]]), reactivationQueue: [], available: [], queue: [],
    seen: new Map([[jobId, Date.now()]]), retries: new Map(), pendingPayment: new Map(), agentSessions: new Map(),
    _lastSentStatus: new Map(), _lastExtensionCheck: new Map(), _pendingWorkspace: new Map(), emitEvent() {},
    outboundSshV1: !!edge,
    _paymentDeps: {
      attachEdge: async (opts) => { h.attaches.push({ jobId: opts.jobId, pausedAtAttach: docker.paused }); return { host: 'edge.example', port: 4022 }; },
      signMessage: () => 'sig', services: [],
    },
    computeSupply: ctrl,
  };
  state._testAgentSession = { client: client(h) };
  if (edge) require('../src/config.js').persistRentalSshSecret(jobId, { host: 'gpu.example.com', port: 2222, user: 'renter', privateKey: 'K' });
  Object.assign(h, { state, jobId, agentInfo, docker, ctrl, cfg, leaseId, active });
  return h;
}
const leaseOf = (h) => h.state.computeSupply.getLeases().find((l) => l.id === h.leaseId);
const onDisk = (h) => loadLeases()[h.leaseId] || {};
const keysIn = (h) => (h.docker.files.get(AK) || { body: '' }).body;
const act = (h) => h.state.active.get(h.jobId);
const deliverAll = async (h, bodies) => { for (const b of bodies) await handleWebhookEvent(h.state, h.agentInfo.id, b); };
function lateHire(h) { const row = wire.hireRow(h.be); h.be.watch.push(row); h.row = row; return wire.sweepLateHire(h.be, row); }
const minedHire = (h) => wire.sweepMinedHire(h.be, h.row);
function captureLogs(fn) {
  const lines = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  console.log = (...a) => lines.push(a.join(' '));
  console.warn = (...a) => lines.push(a.join(' '));
  console.error = (...a) => lines.push(a.join(' '));
  return Promise.resolve().then(fn).finally(() => Object.assign(console, orig)).then(() => lines);
}
// A new process: a fresh controller from leases.json, then adopt.
async function restart(h) {
  const ctrl2 = supply.createSupplyController({ cfg: h.cfg, agentConfigs: new Map() });
  await ctrl2.releaseOrphansOnBoot(() => true);
  h.state.computeSupply = ctrl2;
  h.ctrl = ctrl2;
  h.state.active = new Map();
  const n = await rw.adoptLiveRentals({ state: h.state, getSession: async () => h.state._testAgentSession, persist() {}, attachEdge: h.state._paymentDeps.attachEdge, signMessage: () => 's' });
  h.active = act(h);
  return n;
}
const SETTLE_MS = 15_000; // max(15 s, 1.5 x the call bound): a shortened bound does not shorten it
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (ms, p) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(`still pending after ${ms} ms`)), ms))]);

// ─────────────────────────────────────────────────────────────────────────────────────────────
// The provider: freeze / unfreeze / release, each call bounded.
// ─────────────────────────────────────────────────────────────────────────────────────────────

test('provider: freeze pauses the jail (idempotent), unfreeze unpauses it (idempotent); a jail that is gone or not running has nothing to freeze', async () => {
  const d = fakeDocker();
  const p = new HomeGpuProvider(jailCfg(d));
  const lease = { id: 'l', meta: { containerId: 'ctr-jail' } };
  await p.freeze(lease);
  assert.equal(d.paused, true);
  await p.freeze(lease); // "already paused" (409) is frozen, not a failure
  assert.equal(d.paused, true);
  await p.unfreeze(lease);
  assert.equal(d.paused, false);
  const n = d.calls.filter((c) => c === 'unpause').length;
  await p.unfreeze(lease); // not paused: no unpause call at all
  assert.equal(d.calls.filter((c) => c === 'unpause').length, n);
  // not running: nothing runs, nothing to freeze
  d.running = false;
  await p.freeze(lease);
  assert.equal(d.paused, false);
  // gone
  d.removed = true;
  await p.freeze(lease);
  await p.unfreeze(lease);
  // no container id at all is an error (the caller keeps the freeze owed)
  await assert.rejects(() => new HomeGpuProvider(jailCfg(fakeDocker())).freeze({ id: 'x', meta: {} }), /HOME_GPU_NO_CONTAINER/);
});

test('provider: a pause that fails for any other reason throws (the jail is not paused); so does an unpause that leaves it paused', async () => {
  const d = fakeDocker();
  const p = new HomeGpuProvider(jailCfg(d));
  const lease = { id: 'l', meta: { containerId: 'ctr-jail' } };
  d.fail.pause = dockerErr(500, 'server error - cgroup freezer unavailable');
  await assert.rejects(() => p.freeze(lease), /freezer unavailable/);
  assert.equal(d.paused, false);
  delete d.fail.pause;
  await p.freeze(lease);
  d.fail.unpause = dockerErr(500, 'server error - cannot thaw');
  await assert.rejects(() => p.unfreeze(lease), /cannot thaw/);
  assert.equal(d.paused, true);
  // an inspect that cannot say is a failure too: never "assume it is running"
  delete d.fail.unpause;
  d.fail.inspect = dockerErr(500, 'server error - daemon busy');
  await assert.rejects(() => p.unfreeze(lease), /daemon busy/);
  assert.equal(d.paused, true);
});

test('provider: pause, unpause and inspect are cut off by the hard timeout (never above 10 s)', async () => {
  const { DOCKER_CALL_TIMEOUT_MS } = require('../src/providers/home-gpu');
  assert.equal(DOCKER_CALL_TIMEOUT_MS, 10_000);
  // a config value can only shorten it
  assert.equal(new HomeGpuProvider({ docker: fakeDocker(), docker_call_timeout_ms: 600_000 })._dockerTimeoutMs(), 10_000);
  for (const call of ['pause', 'inspect', 'unpause']) {
    const d = fakeDocker();
    const p = new HomeGpuProvider(jailCfg(d));
    const lease = { id: 'l', meta: { containerId: 'ctr-jail' } };
    if (call !== 'pause') d.paused = true;
    d.hang[call] = true;
    const t = Date.now();
    await assert.rejects(() => within(2000, call === 'pause' ? p.freeze(lease) : p.unfreeze(lease)), /HOME_GPU_DOCKER_TIMEOUT/, call);
    assert.ok(Date.now() - t < 1500, `${call}: ${Date.now() - t} ms`);
    // one bounded call, not a second one behind it (a timed-out pause / unpause is not followed by an inspect)
    if (call === 'pause') assert.equal(d.calls.includes('inspect'), false);
    if (call === 'unpause') assert.equal(d.calls.filter((c) => c === 'inspect').length, 1);
  }
});

test('provider: release removes a paused jail; when the daemon refuses to remove it paused, it is unpaused and removed', async () => {
  const d = fakeDocker();
  const p = new HomeGpuProvider(jailCfg(d));
  const lease = { id: 'rel-1', meta: { containerId: 'ctr-jail', device_index: 0 } };
  d.paused = true;
  const out = await p.release(lease);
  assert.equal(out.state, 'released');
  assert.equal(d.removed, true);
  assert.equal(d.removeOpts[0].force, true);
  // an older daemon: "cannot remove a paused container" once
  const e = fakeDocker();
  const q = new HomeGpuProvider(jailCfg(e));
  e.paused = true;
  let first = true;
  e.fail.remove = () => { if (first && e.paused) { first = false; return dockerErr(409, 'conflict - You cannot remove a paused container ctr-jail. Unpause and then stop the container before attempting removal or force remove'); } return null; };
  const origRemove = e.container.remove;
  e.container.remove = async (opts) => { const f = e.fail.remove(); e.removeOpts.push(opts); e.calls.push('remove'); if (f) throw f; e.removed = true; e.paused = false; void origRemove; };
  await q.release({ id: 'rel-2', meta: { containerId: 'ctr-jail', device_index: 0 } });
  assert.equal(e.removed, true);
  assert.deepEqual(e.calls.filter((c) => ['remove', 'unpause'].includes(c)), ['remove', 'unpause', 'remove']);
  // a removal that keeps failing still throws (the lease stays release-pending)
  const f = fakeDocker();
  f.fail.remove = dockerErr(500, 'server error - device busy');
  await assert.rejects(() => new HomeGpuProvider(jailCfg(f)).release({ id: 'rel-3', meta: { containerId: 'ctr-jail', device_index: 0 } }), /device busy/);
});

test('provider: probe reports whether the jail is paused, and a paused jail is still healthy (it is not released for being frozen)', async () => {
  const d = fakeDocker();
  const p = new HomeGpuProvider(jailCfg(d));
  const lease = { id: 'l', meta: { containerId: 'ctr-jail' } };
  assert.deepEqual(await p.probe(lease), { healthy: true, paused: false });
  d.paused = true;
  assert.deepEqual(await p.probe(lease), { healthy: true, paused: true });
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Item 8: the session kill (and the freeze) never depend on the authorized_keys write.
// ─────────────────────────────────────────────────────────────────────────────────────────────

test('item 8: ~/.ssh replaced by a regular file (PUT archive fails): the sessions are still ended and the jail still frozen', async () => {
  const h = jail();
  h.docker.sshIsFile = true;
  const lines = await captureLogs(() => deliverAll(h, lateHire(h)));
  assert.ok(act(h).paymentHoldAt, 'held');
  assert.ok(h.docker.calls.includes('pkill'), `sessions ended: ${h.docker.calls}`);
  assert.equal(h.docker.paused, true, 'frozen');
  assert.ok(h.docker.calls.indexOf('pkill') < h.docker.calls.indexOf('pause'), 'sessions end before the freeze');
  assert.ok(lines.some((l) => /PAYMENT HOLD on .*authorized_keys not emptied.*the lift will restore the keys/.test(l)), lines.join('\n'));
  assert.equal(lines.some((l) => /could NOT be revoked/.test(l)), false, 'not reported as "nothing revoked"');
  // the lift still owes a restore: the write may have landed
  assert.equal(leaseOf(h).paymentHoldAccessRevoked, true);
});

test('item 8: authorized_keys turned into a directory tree: the empty write refuses to replace it (noOverwriteDirNonDir), sessions end, the jail freezes; the lift replaces it', async () => {
  const h = jail();
  h.docker.akIsDir = true;
  await captureLogs(() => deliverAll(h, lateHire(h)));
  const emptyPut = h.docker.putOpts[0];
  assert.equal(emptyPut.path, '/home/renter/.ssh');
  assert.equal(emptyPut.noOverwriteDirNonDir, true, 'the revoke never walks a renter-made tree');
  assert.ok(h.docker.calls.includes('pkill'));
  assert.equal(h.docker.paused, true);
  await captureLogs(async () => { await deliverAll(h, minedHire(h)); await pollForJobs(h.state); });
  assert.equal(act(h).paymentHoldAt, null);
  assert.equal(h.docker.paused, false);
  assert.equal(keysIn(h), `${PLATFORM_KEY}\n`, 'the restore replaces the directory with the delivered key');
  assert.equal(h.docker.putOpts[h.docker.putOpts.length - 1].noOverwriteDirNonDir, undefined, 'the restore may replace it');
});

test('item 8: an authorized_keys write that never answers is cut off; the sessions are ended and the jail frozen within the bound', async () => {
  const h = jail();
  h.docker.hang.putArchive = true;
  const t = Date.now();
  await captureLogs(() => within(3000, deliverAll(h, lateHire(h))));
  assert.ok(Date.now() - t < 2000, `${Date.now() - t} ms`);
  assert.ok(h.docker.calls.includes('pkill'));
  assert.equal(h.docker.paused, true);
  assert.ok(act(h).paymentHoldAt);
});

test('item 8: an exec that never answers does not stop the freeze either', async () => {
  const h = jail();
  h.docker.hang.exec = true;
  await captureLogs(() => within(3000, deliverAll(h, lateHire(h))));
  assert.equal(keysIn(h).trim(), '');
  assert.equal(h.docker.paused, true);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Hold → frozen; lift → unfrozen, then access.
// ─────────────────────────────────────────────────────────────────────────────────────────────

test('hold (direct): keys emptied, sessions ended, THEN the jail is paused; the frozen fact is on the lease on disk BEFORE the pause call', async () => {
  const h = jail();
  let atPause = null;
  h.docker.on.pause = () => { atPause = { disk: { ...onDisk(h) }, keys: keysIn(h) }; };
  await captureLogs(() => deliverAll(h, lateHire(h)));
  assert.ok(act(h).paymentHoldAt, 'held');
  assert.equal(h.docker.paused, true, 'frozen');
  assert.equal(keysIn(h).trim(), '', 'keys emptied');
  assert.deepEqual(h.docker.calls, ['getArchive', 'putArchive', 'exec', 'pkill', 'pause']);
  assert.equal(atPause.disk.frozen, true, 'persisted before the pause');
  assert.ok(atPause.disk.paymentHoldAt, 'the hold was persisted before too');
  assert.equal(atPause.keys.trim(), '', 'the revoke ran first');
  assert.equal(onDisk(h).frozen, true);
  assert.equal(!!onDisk(h).freezeOwed, false);
});

test('lift (direct): the jail is unpaused FIRST, then the keys are restored; the frozen fact is cleared', async () => {
  const h = jail();
  await captureLogs(() => deliverAll(h, lateHire(h)));
  h.docker.calls.length = 0;
  let pausedAtRestore = null;
  h.docker.on.putArchive = () => { pausedAtRestore = h.docker.paused; };
  await captureLogs(async () => { await deliverAll(h, minedHire(h)); await pollForJobs(h.state); });
  assert.equal(act(h).paymentHoldAt, null, 'lifted');
  assert.equal(h.docker.paused, false);
  assert.equal(pausedAtRestore, false, 'unfrozen before the keys went back');
  const order = h.docker.calls.filter((c) => ['unpause', 'putArchive'].includes(c));
  assert.deepEqual(order, ['unpause', 'putArchive']);
  assert.equal(keysIn(h), `${PLATFORM_KEY}\n${RENTER_KEY}\n`);
  assert.equal(!!onDisk(h).frozen, false);
  assert.equal(onDisk(h).paymentHoldAt, null);
});

test('edge mode: the hold drops the edge and freezes the jail (no key write); the lift unfreezes before it re-attaches', async () => {
  const h = jail({ edge: true });
  await captureLogs(() => deliverAll(h, lateHire(h)));
  assert.ok(h.dropped.length >= 1, 'edge dropped');
  assert.equal(h.docker.paused, true, 'frozen');
  assert.equal(h.docker.calls.includes('putArchive'), false, 'an edge hold does not touch the keys');
  assert.equal(onDisk(h).paymentHoldEdge, true);
  assert.equal(onDisk(h).frozen, true);
  await captureLogs(async () => { await deliverAll(h, minedHire(h)); await pollForJobs(h.state); });
  assert.equal(act(h).paymentHoldAt, null);
  assert.equal(h.docker.paused, false);
  assert.deepEqual(h.attaches.map((a) => a.pausedAtAttach), [false], 'attached once, on an unfrozen jail');
  assert.equal(keysIn(h), `${PLATFORM_KEY}\n${RENTER_KEY}\n`, 'the renter\'s keys were never rewritten');
  assert.ok(act(h).edge, 'edge back');
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Restart (adopt) reconciles the freeze with the lease.
// ─────────────────────────────────────────────────────────────────────────────────────────────

test('adopt: a crash between persisting the freeze and the pause — the restart pauses the held jail (direct and edge)', async () => {
  for (const edge of [false, true]) {
    const h = jail({ edge });
    // the crash: the lease on disk says held + frozen, the pause never ran
    h.docker.fail.pause = dockerErr(500, 'server error - process died');
    await captureLogs(() => deliverAll(h, lateHire(h)));
    assert.equal(h.docker.paused, false);
    assert.equal(onDisk(h).frozen, true);
    delete h.docker.fail.pause;
    await captureLogs(() => restart(h));
    assert.ok(act(h).paymentHoldAt, 'still held');
    assert.equal(h.docker.paused, true, `edge=${edge}: paused at adopt`);
    assert.equal(!!onDisk(h).freezeOwed, false);
    assert.deepEqual(h.attaches, [], 'nothing re-issued');
  }
});

test('adopt: a held lease with NO frozen mark (held before this version, or a lost write) is paused too', async () => {
  const h = jail();
  await captureLogs(() => deliverAll(h, lateHire(h)));
  await h.docker.container.unpause();
  const raw = loadLeases();
  delete raw[h.leaseId].frozen;
  require('../src/config.js').persistLeases(raw);
  await captureLogs(() => restart(h));
  assert.equal(h.docker.paused, true);
  assert.equal(onDisk(h).frozen, true);
});

test('adopt: a lease that is no longer held but whose jail is still paused is unpaused (marked frozen or not)', async () => {
  for (const marked of [true, false]) {
    const h = jail();
    // lifted while down / a pause that landed after the lift: unheld on disk, paused in Docker
    const raw = loadLeases();
    raw[h.leaseId] = { ...leaseOf(h), frozen: marked };
    require('../src/config.js').persistLeases(raw);
    h.docker.paused = true;
    await captureLogs(() => restart(h));
    assert.equal(act(h).paymentHoldAt, null);
    assert.equal(h.docker.paused, false, `marked=${marked}: unpaused at adopt`);
    assert.equal(!!onDisk(h).frozen, false);
    assert.equal(keysIn(h), `${PLATFORM_KEY}\n${RENTER_KEY}\n`, 'no restore: the renter\'s keys untouched');
  }
});

test('adopt: a webhook hold that starts while adopt is unpausing an unheld jail ends frozen (and no edge is attached)', async () => {
  const h = jail({ edge: true });
  const raw = loadLeases();
  raw[h.leaseId] = { ...leaseOf(h), frozen: true };
  require('../src/config.js').persistLeases(raw);
  h.docker.paused = true;
  let fired = false;
  h.docker.on.unpause = async () => {
    if (fired) return;
    fired = true;
    // the hold arrives mid-unpause; its own pause runs before the unpause lands
    h.be.db.status = 'delivered';
    const p = rw.holdRentalForPayment(h.state, h.jobId, Date.now(), { kind: 'hire' });
    await new Promise((r) => setTimeout(r, 20));
    h.holdP = p;
  };
  await captureLogs(async () => { await restart(h); await h.holdP; });
  assert.ok(act(h).paymentHoldAt, 'held');
  assert.equal(h.docker.paused, true, 'frozen at the end');
  assert.deepEqual(h.attaches, []);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Failures: a freeze that fails is owed and retried; an unfreeze that fails keeps the hold.
// ─────────────────────────────────────────────────────────────────────────────────────────────

test('a pause that times out: the hold is kept, the freeze is owed (on disk), and the poll retries it on the backoff until it lands', async () => {
  const h = jail();
  h.docker.hang.pause = true;
  const t = Date.now();
  const lines = await captureLogs(() => within(3000, deliverAll(h, lateHire(h))));
  assert.ok(Date.now() - t < 2000, 'the hold did not wait on the daemon');
  assert.ok(act(h).paymentHoldAt, 'hold kept');
  assert.equal(keysIn(h).trim(), '', 'the revoke still ran');
  assert.equal(h.docker.paused, false);
  assert.equal(onDisk(h).freezeOwed, true, 'owed, on disk');
  assert.equal(onDisk(h).frozen, true);
  assert.equal(act(h).freezeRetry.failures, 1);
  assert.ok(lines.some((l) => /could NOT be paused/.test(l) && /retrying in 1m/.test(l)), lines.join('\n'));
  // not due: the poll does not call the daemon
  const n = h.docker.calls.filter((c) => c === 'pause').length;
  await captureLogs(() => pollForJobs(h.state));
  assert.equal(h.docker.calls.filter((c) => c === 'pause').length, n, 'not before the backoff');
  // due, still down: one more failed try, the wait doubles
  act(h).freezeRetry.nextAt = 0;
  const before = Date.now();
  const l2 = await captureLogs(() => within(3000, pollForJobs(h.state)));
  assert.equal(act(h).freezeRetry.failures, 2);
  assert.ok(act(h).freezeRetry.nextAt >= before + 120_000 - 5);
  assert.equal(l2.filter((l) => /could NOT be paused/.test(l)).length, 1);
  assert.ok(act(h).paymentHoldAt, 'never lifted by a failed freeze');
  // due, daemon back: paused, nothing owed
  delete h.docker.hang.pause;
  act(h).freezeRetry.nextAt = 0;
  await captureLogs(() => pollForJobs(h.state));
  assert.equal(h.docker.paused, true);
  assert.equal(act(h).freezeRetry, undefined);
  assert.equal(!!onDisk(h).freezeOwed, false);
  assert.ok(act(h).paymentHoldAt);
});

test('the freeze retry runs even when the API read fails (it needs no job), and never for a rental that is not held', async () => {
  const h = jail();
  h.docker.fail.pause = dockerErr(500, 'server error - daemon down');
  await captureLogs(() => deliverAll(h, lateHire(h)));
  delete h.docker.fail.pause;
  act(h).freezeRetry.nextAt = 0;
  h.fail = true;
  await captureLogs(() => pollForJobs(h.state));
  assert.equal(h.docker.paused, true, 'paused with the API down');
  // not held: a stale retry mark never pauses a paid rental
  const b = jail();
  act(b).freezeRetry = { failures: 1, nextAt: 0 };
  await captureLogs(() => pollForJobs(b.state));
  assert.equal(b.docker.paused, false);
  assert.equal(act(b).freezeRetry, undefined, 'the stale mark is dropped, not retried for ever');
  assert.equal(await rw.retryOwedFreeze(b.state, b.jobId, { now: Date.now() }), false);
  assert.equal(b.docker.calls.includes('pause'), false);
});

test('an unpause that fails on the lift: access is NOT restored and the rental stays held and frozen; the poll retries on the backoff and then lifts', async () => {
  for (const mode of ['fail', 'timeout']) {
    const h = jail();
    await captureLogs(() => deliverAll(h, lateHire(h)));
    const expiresBefore = leaseOf(h).expiresAt;
    if (mode === 'fail') h.docker.fail.unpause = dockerErr(500, 'server error - cannot thaw');
    else h.docker.hang.unpause = true;
    const puts = h.docker.calls.filter((c) => c === 'putArchive').length;
    const lines = await captureLogs(() => within(3000, deliverAll(h, minedHire(h))));
    assert.ok(act(h).paymentHoldAt, `${mode}: still held`);
    assert.ok(onDisk(h).paymentHoldAt, 'held on disk');
    assert.equal(h.docker.paused, true);
    assert.equal(keysIn(h).trim(), '', 'no key given back');
    assert.equal(h.docker.calls.filter((c) => c === 'putArchive').length, puts, 'no restore attempted');
    assert.equal(leaseOf(h).expiresAt, expiresBefore, 'the clock stays frozen');
    assert.equal(onDisk(h).frozen, true);
    assert.equal(act(h).unfreezeRetry.failures, 1);
    assert.ok(lines.some((l) => /could NOT be unpaused/.test(l) && /retrying in 1m/.test(l)), lines.join('\n'));
    // not due: the poll's lift decision does not call the daemon again
    const n = h.docker.calls.filter((c) => c === 'unpause').length;
    await captureLogs(() => pollForJobs(h.state));
    assert.equal(h.docker.calls.filter((c) => c === 'unpause').length, n);
    assert.ok(act(h).paymentHoldAt);
    // due and the daemon is back: lifted, unfrozen, keys back, clock credited
    delete h.docker.fail.unpause;
    delete h.docker.hang.unpause;
    act(h).unfreezeRetry.nextAt = 0;
    await captureLogs(() => pollForJobs(h.state));
    assert.equal(act(h).paymentHoldAt, null, `${mode}: lifted by the poll`);
    assert.equal(h.docker.paused, false);
    assert.equal(keysIn(h), `${PLATFORM_KEY}\n${RENTER_KEY}\n`);
    assert.equal(act(h).unfreezeRetry, undefined);
    assert.ok(leaseOf(h).expiresAt >= expiresBefore, 'held time given back');
  }
});

test('an unpause that fails on an edge lift: no edge is attached while the jail is frozen; it is after the retry', async () => {
  const h = jail({ edge: true });
  await captureLogs(() => deliverAll(h, lateHire(h)));
  h.docker.fail.unpause = dockerErr(500, 'server error - cannot thaw');
  await captureLogs(() => deliverAll(h, minedHire(h)));
  assert.deepEqual(h.attaches, [], 'no edge on a frozen jail');
  assert.ok(act(h).paymentHoldAt);
  assert.equal(onDisk(h).paymentHoldEdge, true, 'what the hold did is still recorded');
  delete h.docker.fail.unpause;
  act(h).unfreezeRetry.nextAt = 0;
  await captureLogs(() => pollForJobs(h.state));
  assert.equal(act(h).paymentHoldAt, null);
  assert.deepEqual(h.attaches.map((a) => a.pausedAtAttach), [false]);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Races: the post-await "still wanted" checks.
// ─────────────────────────────────────────────────────────────────────────────────────────────

test('race: a hold signal that arrives while the lift is unpausing — the rental ends held AND frozen, nothing restored', async () => {
  const h = jail();
  await captureLogs(() => deliverAll(h, lateHire(h)));
  let fired = false;
  h.docker.on.unpause = async () => {
    if (fired) return;
    fired = true;
    const took = await rw.holdRentalForPayment(h.state, h.jobId, Date.now(), { kind: 'rework', ext: 'ext-9' });
    assert.equal(took, false, 'already held: no second hold record');
  };
  const ok = await captureLogs(() => rw.releaseRentalPaymentHold(h.state, h.jobId, { client: client(h), signMessage: () => 's' }).then((r) => { h.liftResult = r; }));
  void ok;
  assert.equal(h.liftResult, false, 'the lift reports nothing resumed');
  assert.ok(act(h).paymentHoldAt, 'held');
  assert.ok(onDisk(h).paymentHoldAt);
  assert.equal(h.docker.paused, true, 'frozen again');
  assert.equal(keysIn(h).trim(), '', 'no key given back');
  assert.deepEqual([onDisk(h).paymentHoldKind, onDisk(h).paymentHoldExt], ['rework', 'ext-9'], 'held for the reason the new signal gave');
  assert.equal(act(h)._holdAgain, undefined);
  // a hold signal with NO lift in flight leaves no mark behind for a later lift to trip on
  await rw.holdRentalForPayment(h.state, h.jobId, Date.now(), { kind: 'hire' });
  assert.equal(act(h)._holdAgain, undefined);
});

test('race: a lift that completes while the hold\'s pause is in flight — the rental ends unfrozen (a paid renter is never left paused)', async () => {
  const h = jail();
  let fired = false;
  h.docker.on.pause = async () => {
    if (fired) return;
    fired = true;
    // the payment mines while the pause call is on its way: the lift runs to the end first
    h.liftResult = await rw.releaseRentalPaymentHold(h.state, h.jobId, { client: client(h), signMessage: () => 's' });
  };
  await captureLogs(() => rw.holdRentalForPayment(h.state, h.jobId, Date.now(), { kind: 'hire' }));
  assert.equal(h.liftResult, true);
  assert.equal(act(h).paymentHoldAt, null);
  assert.equal(h.docker.paused, false, 'the late pause was undone');
  assert.equal(!!onDisk(h).frozen, false);
  assert.equal(act(h).freezeRetry, undefined);
});

test('race: two lifts at once (webhook + poll) give the held time back once and restore once', async () => {
  const h = jail();
  await captureLogs(() => rw.holdRentalForPayment(h.state, h.jobId, Date.now() - 60_000, { kind: 'hire' }));
  const before = leaseOf(h).expiresAt;
  let release;
  const gate = new Promise((r) => { release = r; });
  h.docker.on.inspect = () => gate;
  const a = rw.releaseRentalPaymentHold(h.state, h.jobId, { client: client(h), signMessage: () => 's' });
  const b = rw.releaseRentalPaymentHold(h.state, h.jobId, { client: client(h), signMessage: () => 's' });
  release();
  const out = await Promise.all([a, b]);
  assert.deepEqual(out.sort(), [false, true]);
  assert.equal(h.docker.calls.filter((c) => c === 'unpause').length, 1);
  const credited = leaseOf(h).expiresAt - before;
  assert.ok(credited >= 60_000 && credited < 70_000, String(credited));
});

test('race: a rental torn down while its lift is unpausing gets nothing more (no clock credit, no key write, no edge)', async () => {
  const h = jail({ edge: true });
  await captureLogs(() => deliverAll(h, lateHire(h)));
  const before = leaseOf(h).expiresAt;
  let fired = false;
  h.docker.on.unpause = async () => {
    if (fired) return;
    fired = true;
    await rw.stopRentalJob(h.state, h.jobId);
  };
  const r = await captureLogs(() => rw.releaseRentalPaymentHold(h.state, h.jobId, { client: client(h), signMessage: () => 's', attachEdge: h.state._paymentDeps.attachEdge }).then((x) => { h.liftResult = x; }));
  void r;
  assert.equal(h.liftResult, false);
  assert.equal(leaseOf(h).state, 'released');
  assert.equal(leaseOf(h).expiresAt, before, 'no time credited to a released lease');
  assert.deepEqual(h.attaches, []);
});

test('race: the poll\'s freeze retry does not pause a box whose lift is in flight', async () => {
  const h = jail();
  h.docker.fail.pause = dockerErr(500, 'server error - daemon down');
  await captureLogs(() => deliverAll(h, lateHire(h)));
  delete h.docker.fail.pause;
  act(h).freezeRetry.nextAt = 0;
  let fired = false;
  h.docker.on.inspect = async () => {
    if (fired) return;
    fired = true;
    h.retried = await rw.retryOwedFreeze(h.state, h.jobId, { now: Date.now() });
  };
  await captureLogs(() => rw.releaseRentalPaymentHold(h.state, h.jobId, { client: client(h), signMessage: () => 's' }));
  assert.equal(h.retried, false);
  assert.equal(h.docker.calls.filter((c) => c === 'pause').length, 1, 'only the hold\'s failed pause');
  assert.equal(act(h).paymentHoldAt, null);
  assert.equal(h.docker.paused, false);
  assert.equal(act(h).freezeRetry, undefined, 'a lifted rental owes no freeze');
});

test('race: a lift that finishes while the hold is still revoking — the hold does not pause the box afterwards', async () => {
  const h = jail();
  let fired = false;
  h.docker.on.getArchive = async () => {
    if (fired) return;
    fired = true;
    h.liftResult = await rw.releaseRentalPaymentHold(h.state, h.jobId, { client: client(h), signMessage: () => 's' });
  };
  await captureLogs(() => rw.holdRentalForPayment(h.state, h.jobId, Date.now(), { kind: 'hire' }));
  assert.equal(h.liftResult, true);
  assert.equal(h.docker.calls.includes('pause'), false, 'no pause for a hold that is already over');
  assert.equal(h.docker.paused, false);
  // Fix round 1 (I1): the hold's key-empty write landed AFTER the lift's restore. The renter has
  // paid: the restore is owed again (on disk), and the next poll gives the keys back.
  assert.equal(act(h).paymentHoldAt, null);
  assert.equal(onDisk(h).paymentHoldAt, null, 'the finished hold did not re-hold the lease');
  assert.equal(keysIn(h).trim(), '', 'the race: the file is empty right now');
  assert.equal(onDisk(h).accessRestorePending, true, 'owed, and it survives a restart');
  assert.ok(act(h).restoreRetry, 'the poll will retry');
  act(h).restoreRetry.nextAt = 0;
  await captureLogs(() => pollForJobs(h.state));
  assert.equal(keysIn(h), `${PLATFORM_KEY}\n${RENTER_KEY}\n`, 'both keys back');
  assert.equal(onDisk(h).accessRestorePending, false);
  assert.equal(h.docker.paused, false);
});

test('a restore write that never answers on the lift is cut off: the rental is unfrozen and unheld, the restore stays owed and is retried', async () => {
  const h = jail();
  await captureLogs(() => deliverAll(h, lateHire(h)));
  h.docker.hang.putArchive = true;
  const t = Date.now();
  const lines = await captureLogs(() => within(3000, deliverAll(h, minedHire(h))));
  assert.ok(Date.now() - t < 2000, `${Date.now() - t} ms`);
  assert.equal(h.docker.paused, false);
  assert.equal(act(h).paymentHoldAt, null);
  assert.equal(onDisk(h).accessRestorePending, true);
  assert.equal(act(h).restoreRetry.failures, 1);
  assert.ok(lines.some((l) => /access NOT restored/.test(l) && /HOME_GPU_DOCKER_TIMEOUT/.test(l)), lines.join('\n'));
  delete h.docker.hang.putArchive;
  act(h).restoreRetry.nextAt = 0;
  await captureLogs(() => pollForJobs(h.state));
  assert.equal(keysIn(h), `${PLATFORM_KEY}\n${RENTER_KEY}\n`);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Every teardown path works on a paused jail.
// ─────────────────────────────────────────────────────────────────────────────────────────────

test('teardown: stopRentalJob (complete / cancel / yank) removes a held, paused jail', async () => {
  const h = jail();
  await captureLogs(() => deliverAll(h, lateHire(h)));
  assert.equal(h.docker.paused, true);
  await captureLogs(() => rw.stopRentalJob(h.state, h.jobId));
  assert.equal(h.docker.removed, true);
  assert.equal(leaseOf(h).state, 'released');
  assert.equal(h.state.active.has(h.jobId), false);
});

test('teardown: a hire payment that expires on a held, paused rental releases it (the webhook path end to end)', async () => {
  const h = jail();
  await captureLogs(() => deliverAll(h, lateHire(h)));
  assert.equal(h.docker.paused, true);
  await captureLogs(() => deliverAll(h, wire.sweepDeadHire(h.be, h.row, 'expired')));
  assert.equal(h.docker.removed, true, 'the paused jail was removed');
  assert.equal(leaseOf(h).state, 'released');
});

test('teardown: the poll tears down a held, paused rental whose job was cancelled', async () => {
  const h = jail();
  await captureLogs(() => deliverAll(h, lateHire(h)));
  h.be.db.status = 'cancelled';
  h.be.db.pause_reason = null;
  await captureLogs(async () => {
    const job = wire.formatJob(h.be);
    assert.equal(rw.shouldTeardownRental({ state: h.state, jobId: h.jobId, active: act(h), job }), true);
    await rw.stopRentalJob(h.state, h.jobId);
  });
  assert.equal(h.docker.removed, true);
});

test('teardown: lease expiry (reconcile) removes a paused jail; so does the boot orphan sweep; a yanked job at adopt too', async () => {
  // expiry
  const a = jail();
  await captureLogs(() => deliverAll(a, lateHire(a)));
  const ctrlA = supply.createSupplyController({ cfg: a.cfg, agentConfigs: new Map(), now: () => Date.now() + 2 * 3_600_000 });
  await ctrlA.releaseOrphansOnBoot(() => true);
  await captureLogs(() => ctrlA.reconcileTick());
  assert.equal(a.docker.removed, true, 'expired: removed while paused');
  // boot orphan sweep (no active job, lease expired)
  const b = jail();
  await captureLogs(() => deliverAll(b, lateHire(b)));
  const raw = loadLeases();
  raw[b.leaseId].expiresAt = Date.now() - 1000;
  require('../src/config.js').persistLeases(raw);
  const ctrlB = supply.createSupplyController({ cfg: b.cfg, agentConfigs: new Map() });
  await ctrlB.releaseOrphansOnBoot(() => false);
  assert.equal(b.docker.removed, true, 'orphan: removed while paused');
  // adopt of a held lease whose job reads cancelled
  const c = jail();
  await captureLogs(() => deliverAll(c, lateHire(c)));
  c.be.db.status = 'cancelled';
  await captureLogs(() => restart(c));
  assert.equal(c.docker.removed, true, 'yank at adopt: removed while paused');
  assert.equal(c.state.active.has(c.jobId), false);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// The reconcile loop heals a freeze that disagrees with the lease.
// ─────────────────────────────────────────────────────────────────────────────────────────────

test('reconcile: a paused jail on a lease that is not held is unpaused; an unpaused jail on a held lease is paused; a held paused jail is kept', async () => {
  const a = jail();
  a.docker.paused = true; // a pause that landed after its lift
  await captureLogs(() => a.ctrl.reconcileTick());
  assert.equal(a.docker.paused, false, 'unheld + paused → unpaused');
  assert.equal(a.docker.removed, false);
  const b = jail();
  await captureLogs(() => deliverAll(b, lateHire(b)));
  await b.docker.container.unpause(); // an unpause that landed after the hold
  await captureLogs(() => b.ctrl.reconcileTick());
  assert.equal(b.docker.paused, true, 'held + running → paused');
  // held and paused: healthy, kept, still held
  await captureLogs(() => b.ctrl.reconcileTick());
  assert.equal(b.docker.removed, false, 'a frozen jail is not released as unhealthy');
  assert.equal(b.docker.paused, true);
  assert.ok(leaseOf(b).paymentHoldAt);
  assert.equal(leaseOf(b).state, 'ready');
});

test('reconcile: a hold persisted while the probe was in flight is not overwritten by the stale lease copy', async () => {
  const h = jail();
  let fired = false;
  h.docker.on.inspect = () => {
    if (fired) return;
    fired = true;
    h.ctrl.setLeasePaymentHold(h.leaseId, 12345, { paymentHoldEdge: true, paymentHoldKind: 'hire' });
  };
  await captureLogs(() => h.ctrl.reconcileTick());
  assert.equal(leaseOf(h).paymentHoldAt, 12345, 'the hold survived the reconcile write');
  assert.equal(onDisk(h).paymentHoldAt, 12345);
  assert.equal(h.docker.paused, true, 'and the held jail was paused by the same pass');
});

test('reconcile: a lease whose release failed while the probe was in flight stays release-pending (not flipped back to ready)', async () => {
  const h = jail();
  let fired = false;
  h.docker.on.inspect = async () => {
    if (fired) return;
    fired = true;
    h.docker.fail.remove = dockerErr(500, 'server error - device busy');
    await h.ctrl.releaseLease(leaseOf(h));
    delete h.docker.fail.remove;
  };
  await captureLogs(() => h.ctrl.reconcileTick());
  assert.equal(leaseOf(h).state, 'release-pending');
  assert.equal(h.docker.calls.includes('pause'), false);
});

test('reconcile: a lift whose unpause has landed but not yet returned is not read as "held and running" (no re-pause under a lift)', async () => {
  const h = jail();
  await captureLogs(() => deliverAll(h, lateHire(h)));
  const orig = h.docker.container.unpause;
  h.docker.container.unpause = async (...a) => {
    await orig(...a);
    // the daemon has unpaused; the reconcile tick's probe is answered before the lift continues
    await h.ctrl.reconcileTick();
  };
  await captureLogs(() => rw.releaseRentalPaymentHold(h.state, h.jobId, { client: client(h), signMessage: () => 's' }));
  assert.equal(act(h).paymentHoldAt, null, 'lifted');
  assert.equal(h.docker.paused, false, 'a paid renter is not left paused');
  assert.equal(h.docker.calls.filter((c) => c === 'pause').length, 1, 'only the hold\'s own pause');
});

test('reconcile: a lift that completes while the reconcile loop is re-pausing a held jail ends unpaused', async () => {
  const h = jail();
  await captureLogs(() => deliverAll(h, lateHire(h)));
  await h.docker.container.unpause(); // held + running: the tick will pause it
  let fired = false;
  h.docker.on.pause = async () => {
    if (fired) return;
    fired = true;
    h.liftResult = await rw.releaseRentalPaymentHold(h.state, h.jobId, { client: client(h), signMessage: () => 's' });
  };
  await captureLogs(() => h.ctrl.reconcileTick());
  assert.equal(h.liftResult, true);
  assert.equal(leaseOf(h).paymentHoldAt, null);
  assert.equal(h.docker.paused, false);
  assert.equal(!!onDisk(h).frozen, false);
});

test('adopt + item 8: a held lease whose key write fails at the restart re-suspend is still recorded as revoked (its lift restores), and is frozen', async () => {
  const h = jail();
  await captureLogs(() => deliverAll(h, lateHire(h)));
  h.docker.sshIsFile = true;
  await captureLogs(() => restart(h));
  assert.equal(onDisk(h).paymentHoldAccessRevoked, true);
  assert.equal(act(h).paymentHoldAccessRevoked, true);
  assert.equal(h.docker.paused, true);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// The controller: the frozen fact, and providers that cannot freeze.
// ─────────────────────────────────────────────────────────────────────────────────────────────

test('controller: freezeLease marks frozen before the call, freezeOwed on failure, and clears owed on success; unfreezeLease clears both only when it worked', async () => {
  const h = jail();
  h.docker.fail.pause = dockerErr(500, 'server error - nope');
  let r = await h.ctrl.freezeLease(leaseOf(h));
  assert.equal(r.ok, false);
  assert.match(r.reason, /nope/);
  assert.deepEqual([onDisk(h).frozen, onDisk(h).freezeOwed], [true, true]);
  delete h.docker.fail.pause;
  r = await h.ctrl.freezeLease(leaseOf(h));
  assert.deepEqual(r, { ok: true });
  assert.deepEqual([onDisk(h).frozen, onDisk(h).freezeOwed], [true, false]);
  h.docker.fail.unpause = dockerErr(500, 'server error - stuck');
  r = await h.ctrl.unfreezeLease(leaseOf(h));
  assert.equal(r.ok, false);
  assert.equal(onDisk(h).frozen, true, 'still marked frozen');
  delete h.docker.fail.unpause;
  r = await h.ctrl.unfreezeLease(leaseOf(h));
  assert.equal(r.ok, true);
  assert.deepEqual([!!onDisk(h).frozen, !!onDisk(h).freezeOwed], [false, false]);
});

test('a provider that cannot freeze (vast, local): the hold is kept and says so loudly, no retry is armed, and the lift still works', async () => {
  const { VastProvider } = require('../src/providers/vast');
  const { LocalProvider } = require('../src/providers/local');
  assert.equal(typeof new VastProvider({}).freeze, 'undefined');
  assert.equal(typeof new LocalProvider({}).freeze, 'undefined');
  const h = jail({ provider: new VastProvider({ fetchImpl: async () => { throw new Error('no network in tests'); } }), providerType: 'vast' });
  const r = await h.ctrl.freezeLease(leaseOf(h));
  assert.deepEqual([r.ok, r.code], [false, supply.NO_FREEZE_CONTROL]);
  assert.equal('frozen' in onDisk(h), false, 'nothing is marked frozen');
  const lines = await captureLogs(() => deliverAll(h, lateHire(h)));
  assert.ok(act(h).paymentHoldAt, 'held');
  assert.ok(lines.some((l) => /cannot pause/i.test(l) && /keeps running/.test(l)), lines.join('\n'));
  assert.equal(act(h).freezeRetry, undefined);
  await captureLogs(async () => { await deliverAll(h, minedHire(h)); await pollForJobs(h.state); });
  assert.equal(act(h).paymentHoldAt, null, 'the lift is not blocked by a provider with nothing to unfreeze');
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Item 9 and item 7.
// ─────────────────────────────────────────────────────────────────────────────────────────────

test('item 9: the control socket\'s `leases` command never returns the renter\'s saved authorized_keys', async () => {
  const h = jail();
  await captureLogs(() => deliverAll(h, lateHire(h)));
  assert.ok(leaseOf(h).savedAuthorizedKeys, 'the held lease carries the saved copy');
  const orig = supply.getCurrentController;
  supply.getCurrentController = () => h.ctrl;
  try {
    const out = await require('../src/control.js').handleCommand({ action: 'leases' }, h.state, {}, Date.now());
    const text = JSON.stringify(out);
    assert.equal(text.includes('RENTEROWNKEY'), false, text);
    assert.equal(text.includes('savedAuthorizedKeys'), false);
    const l = out.leases.find((x) => x.id === h.leaseId);
    assert.ok(l && l.paymentHoldAt, 'the lease and its hold are still listed');
    assert.equal(l.frozen, true, 'the operator sees it is frozen');
  } finally { supply.getCurrentController = orig; }
});

test('item 7: the hold line says the machine is paused until the payment settles and that nothing is lost', async () => {
  const h = jail();
  const lines = await captureLogs(() => deliverAll(h, lateHire(h)));
  const line = lines.find((l) => /\[Payment\]/.test(l) && /paused until the payment settles/.test(l));
  assert.ok(line, lines.join('\n'));
  assert.match(line, /nothing is lost/);
});

// ═════════════════════════════════════════════════════════════════════════════════════════════
// Fix round 1 (review findings I1, M1–M6, M8; rulings C and M7).
// ═════════════════════════════════════════════════════════════════════════════════════════════
function captureErrors(fn) {
  const errors = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  console.log = () => {};
  console.warn = () => {};
  console.error = (...a) => errors.push(a.join(' '));
  return Promise.resolve().then(fn).finally(() => Object.assign(console, orig)).then(() => errors);
}

test('I1: a lift that lands while the restart adopt is re-revoking a held lease — the paid renter gets the keys back and is never left paused', async () => {
  const h = jail();
  await captureLogs(() => deliverAll(h, lateHire(h)));
  await h.docker.container.unpause(); // the box runs (as after a crash before the pause)
  h.docker.calls.length = 0;
  let fired = false;
  h.docker.on.getArchive = async () => {
    if (fired) return;
    fired = true;
    minedHire(h); // the backend now reads the payment mined
    h.liftResult = await rw.releaseRentalPaymentHold(h.state, h.jobId, { client: client(h), signMessage: () => 's' });
  };
  await captureLogs(() => restart(h));
  assert.equal(h.liftResult, true);
  assert.equal(act(h).paymentHoldAt, null);
  assert.equal(onDisk(h).paymentHoldAt, null, 'the re-revoke did not re-hold the lease');
  assert.equal(h.docker.calls.includes('pause'), false, 'a paid box is not paused, not even briefly');
  assert.equal(onDisk(h).accessRestorePending, true, 'the restore is owed again');
  act(h).restoreRetry.nextAt = 0;
  await captureLogs(() => pollForJobs(h.state));
  assert.equal(keysIn(h), `${PLATFORM_KEY}\n${RENTER_KEY}\n`);
  assert.equal(h.docker.paused, false);
});

test('I1: a key-empty write that times out and lands late, with the lift in between — the owed restore waits out the call bound and then gives the keys back', async () => {
  const h = jail();
  const realPut = h.docker.container.putArchive;
  let first = true;
  h.docker.container.putArchive = async (stream, opts) => {
    if (!first) return realPut(stream, opts);
    first = false;
    // the lift runs to the end while this write is stuck in the daemon
    h.liftResult = await rw.releaseRentalPaymentHold(h.state, h.jobId, { client: client(h), signMessage: () => 's' });
    await new Promise((r) => setTimeout(r, TIMEOUT_MS * 2)); // past the bound: the hold has given up on it
    return realPut(stream, opts);                             // …and then it lands
  };
  const t0 = Date.now();
  await captureLogs(() => rw.holdRentalForPayment(h.state, h.jobId, t0, { kind: 'hire' }));
  assert.equal(h.liftResult, true);
  assert.equal(act(h).paymentHoldAt, null);
  assert.equal(onDisk(h).accessRestorePending, true);
  // F1: the cut-off write is on the lease, with the time it is given, so the restore that
  // follows only repairs an emptied file
  assert.equal(onDisk(h).emptyWriteUnsettled, true);
  assert.ok(onDisk(h).lateWriteSettleAt >= t0 + TIMEOUT_MS + SETTLE_MS - 5);
  // F3: the wait counts from the moment the hold gave up on the write (one call bound after its
  // start), not from the hold's start.
  assert.ok(act(h).restoreRetry.nextAt >= t0 + TIMEOUT_MS + SETTLE_MS - 5, `the wait starts when the write is given up on (got +${act(h).restoreRetry.nextAt - t0} ms from the hold's start)`);
  await new Promise((r) => setTimeout(r, TIMEOUT_MS * 2));
  assert.equal(keysIn(h).trim(), '', 'the late write emptied the file after the restore');
  act(h).restoreRetry.nextAt = 0;
  await captureLogs(() => pollForJobs(h.state));
  assert.equal(keysIn(h), `${PLATFORM_KEY}\n${RENTER_KEY}\n`);
});

test('I1: a hold whose revoke fails outright, lifted meanwhile, owes nothing and does not re-hold the lease', async () => {
  const h = jail();
  h.ctrl.suspendLeaseAccess = async () => {
    h.liftResult = await rw.releaseRentalPaymentHold(h.state, h.jobId, { client: client(h), signMessage: () => 's' });
    return { ok: false, reason: 'provider cannot revoke access' };
  };
  await captureLogs(() => rw.holdRentalForPayment(h.state, h.jobId, Date.now(), { kind: 'hire' }));
  assert.equal(onDisk(h).paymentHoldAt, null, 'not re-held on disk');
  assert.equal(act(h).restoreRetry, undefined, 'nothing was revoked: nothing owed by this hold');
  assert.equal(!!onDisk(h).accessRestorePending, false);
  assert.equal(keysIn(h), `${PLATFORM_KEY}\n${RENTER_KEY}\n`, 'and the lift did not rewrite a file that was never emptied');
});

test('I1: a restore with no saved copy leaves a file that still holds keys alone, and writes the delivered key into an empty, missing or unreadable one', async () => {
  const d = fakeDocker();
  const p = new HomeGpuProvider(jailCfg(d));
  const lease = { id: 'l', meta: { containerId: 'ctr-jail', publicKey: PLATFORM_KEY } };
  d.files.set(AK, { type: 'file', body: `${RENTER_KEY}\n`, mode: 0o600 });
  assert.deepEqual(await p.restoreAccess(lease), { kept: true });
  assert.equal(d.calls.includes('putArchive'), false);
  for (const shape of ['empty', 'missing', 'unreadable']) {
    const e = fakeDocker();
    if (shape === 'empty') e.files.set(AK, { type: 'file', body: '\n', mode: 0o600 });
    if (shape === 'unreadable') { e.files.set(AK, { type: 'file', body: `${RENTER_KEY}\n` }); e.hang.getArchive = true; }
    assert.deepEqual(await new HomeGpuProvider(jailCfg(e)).restoreAccess(lease), { kept: false }, shape);
    assert.equal(e.files.get(AK).body, `${PLATFORM_KEY}\n`, shape);
  }
  // a saved copy is always written, whatever the file holds
  const f = fakeDocker();
  f.files.set(AK, { type: 'file', body: 'ssh-ed25519 OTHER x\n' });
  await new HomeGpuProvider(jailCfg(f)).restoreAccess({ ...lease, savedAuthorizedKeys: `${PLATFORM_KEY}\n${RENTER_KEY}\n` });
  assert.equal(f.files.get(AK).body, `${PLATFORM_KEY}\n${RENTER_KEY}\n`);
});

test('M1: a hold that starts while the reconcile loop is unpausing a stray-paused box ends held, frozen, and with the renter\'s sessions ended', async () => {
  const h = jail();
  h.docker.paused = true; // not held, paused: the tick will unpause it
  const origUnpause = h.docker.container.unpause;
  let fired = false;
  h.docker.container.unpause = async (...a) => {
    if (!fired) {
      fired = true;
      // the hold runs to the end on the still-paused box: its pkill is refused (409)
      await rw.holdRentalForPayment(h.state, h.jobId, Date.now(), { kind: 'hire' });
      assert.equal(h.docker.calls.includes('pkill'), false, 'the hold could not end the sessions on a paused box');
    }
    return origUnpause(...a);
  };
  await captureLogs(() => h.ctrl.reconcileTick());
  assert.ok(leaseOf(h).paymentHoldAt, 'held');
  assert.equal(h.docker.paused, true, 'frozen at the end of the same tick');
  const tail = h.docker.calls.slice(h.docker.calls.lastIndexOf('unpause'));
  assert.deepEqual(tail.filter((c) => ['unpause', 'pkill', 'pause'].includes(c)), ['unpause', 'pkill', 'pause'], h.docker.calls.join(','));
});

test('M3: a remove that fails for any reason other than "paused" never unpauses the jail; a jail unpaused for a remove that then fails is paused again', async () => {
  const d = fakeDocker();
  d.paused = true;
  d.fail.remove = dockerErr(500, 'server error - device busy');
  await assert.rejects(() => new HomeGpuProvider(jailCfg(d)).release({ id: 'm3-a', meta: { containerId: 'ctr-jail', device_index: 0 } }), /device busy/);
  assert.equal(d.calls.includes('unpause'), false, 'a held renter\'s box is not set running by a failed teardown');
  assert.equal(d.paused, true);
  // paused conflict, unpaused, and then the second remove fails: frozen again
  const e = fakeDocker();
  e.paused = true;
  let n = 0;
  e.fail.remove = () => (++n === 1
    ? dockerErr(409, 'conflict - You cannot remove a paused container ctr-jail. Unpause and then stop the container before attempting removal or force remove')
    : dockerErr(500, 'server error - device busy'));
  await assert.rejects(() => new HomeGpuProvider(jailCfg(e)).release({ id: 'm3-b', meta: { containerId: 'ctr-jail', device_index: 0 } }), /device busy/);
  assert.deepEqual(e.calls.filter((c) => ['remove', 'unpause', 'pause'].includes(c)), ['remove', 'unpause', 'remove', 'pause']);
  assert.equal(e.paused, true, 'left frozen');
});

test('M4: an unpause that times out on the lift and lands later — the still-held box is paused again by the next poll; the unfreeze retry backs off 1m, 2m, 2m', async () => {
  const h = jail();
  await captureLogs(() => deliverAll(h, lateHire(h)));
  const origUnpause = h.docker.container.unpause;
  h.docker.container.unpause = async () => { h.docker.calls.push('unpause'); await new Promise(() => {}); };
  await captureLogs(() => within(3000, deliverAll(h, minedHire(h))));
  assert.ok(act(h).paymentHoldAt, 'still held');
  assert.ok(act(h).freezeRetry, 'a freeze is owed: the cut-off unpause may land');
  assert.ok(act(h).freezeRetry.nextAt <= Date.now(), 'due now');
  h.docker.paused = false; // it lands
  h.docker.container.unpause = origUnpause;
  await captureLogs(() => pollForJobs(h.state)); // the unfreeze retry is not due; the freeze retry is
  assert.ok(act(h).paymentHoldAt);
  assert.equal(h.docker.paused, true, 'held and frozen again');
  assert.equal(keysIn(h).trim(), '');
  // the backoff for a waiting, paid renter is capped at 2 minutes
  const delays = [];
  for (let i = 0; i < 4; i++) {
    h.docker.fail.unpause = dockerErr(500, 'server error - cannot thaw');
    act(h).unfreezeRetry.nextAt = 0;
    const t = Date.now();
    await captureLogs(() => rw.releaseRentalPaymentHold(h.state, h.jobId, { client: client(h), signMessage: () => 's', now: t }));
    delays.push(act(h).unfreezeRetry.nextAt - t);
  }
  assert.deepEqual(delays, [120_000, 120_000, 120_000, 120_000], 'failures 2..5');
  assert.equal(rw.UNFREEZE_RETRY_MAX_MS, 120_000);
});

test('M5: the reconcile loop leaves alone a provider whose probe does not report "paused", and a lease that is not a rental', async () => {
  // no `paused` in the probe: a held lease is not paused on every tick
  let freezes = 0; let unfreezes = 0;
  const blind = {
    get capabilities() { return { canProvision: true, canSsh: true, isElastic: false }; },
    async probe() { return { healthy: true }; },
    async freeze() { freezes++; }, async unfreeze() { unfreezes++; },
    async release(l) { return { ...l, state: 'released' }; },
  };
  const a = jail({ provider: blind, providerType: 'other' });
  a.ctrl.setLeasePaymentHold(a.leaseId, Date.now(), { paymentHoldKind: 'hire' });
  await captureLogs(() => a.ctrl.reconcileTick());
  assert.deepEqual([freezes, unfreezes], [0, 0]);
  // not a rental (no jobId): a paused box is not ours to unpause
  const b = jail();
  b.ctrl._injectBoundLease({ ...leaseOf(b), jobId: undefined }, new HomeGpuProvider(b.cfg.compute.providers.home), b.agentInfo.id);
  b.docker.paused = true;
  await captureLogs(() => b.ctrl.reconcileTick());
  assert.equal(b.docker.paused, true);
  assert.equal(b.docker.calls.includes('unpause'), false);
});

test('M5: the freeze retry never pauses a rental whose lease has expired or been released', async () => {
  for (const how of ['expired', 'released']) {
    const h = jail();
    h.docker.fail.pause = dockerErr(500, 'server error - daemon down');
    await captureLogs(() => deliverAll(h, lateHire(h)));
    delete h.docker.fail.pause;
    act(h).freezeRetry.nextAt = 0;
    const n = h.docker.calls.filter((c) => c === 'pause').length;
    if (how === 'released') { h.docker.fail.remove = dockerErr(500, 'x'); await captureLogs(() => h.ctrl.releaseLease(leaseOf(h))); h.ctrl._injectBoundLease({ ...leaseOf(h), state: 'released' }, new HomeGpuProvider(h.cfg.compute.providers.home), h.agentInfo.id); }
    const now = how === 'expired' ? leaseOf(h).expiresAt + 1 : Date.now();
    assert.equal(await rw.retryOwedFreeze(h.state, h.jobId, { now }), false, how);
    assert.equal(h.docker.calls.filter((c) => c === 'pause').length, n, `${how}: no pause`);
  }
});

test('M5: freezeLease refuses a released or release-pending lease, and a lease released while its pause was in flight is not written to', async () => {
  for (const st of ['released', 'release-pending']) {
    const h = jail();
    h.ctrl._injectBoundLease({ ...leaseOf(h), state: st }, new HomeGpuProvider(h.cfg.compute.providers.home), h.agentInfo.id);
    const r = await h.ctrl.freezeLease(leaseOf(h));
    assert.equal(r.ok, false, st);
    assert.equal(h.docker.calls.includes('pause'), false);
    assert.equal('frozen' in leaseOf(h), false);
  }
  const h = jail();
  h.docker.on.pause = async () => { await h.ctrl.releaseLease(leaseOf(h)); };
  await captureLogs(() => h.ctrl.freezeLease(leaseOf(h)));
  assert.equal(leaseOf(h).state, 'released');
  assert.equal('freezeOwed' in leaseOf(h), false, 'a released lease is not marked');
  assert.equal('freezeFailures' in leaseOf(h), false);
});

test('M5: unfreeze on a lease with no container id answers "gone" without calling Docker', async () => {
  const d = fakeDocker();
  const out = await new HomeGpuProvider(jailCfg(d)).unfreeze({ id: 'l', meta: {} });
  assert.deepEqual(out, { paused: false, gone: true });
  assert.deepEqual(d.calls, []);
});

test('M6: the reconcile loop decides expiry on the lease as it is when its turn comes, not as it was when the tick began', async () => {
  let clock = Date.now();
  const d1 = fakeDocker(); const d2 = fakeDocker();
  const cfg = { compute: { providers: { one: jailCfg(d1), two: jailCfg(d2) } } };
  const ctrl = supply.createSupplyController({ cfg, agentConfigs: new Map(), now: () => clock });
  const mk = (id, name, exp) => ({ id, provider: 'home-gpu', providerName: name, state: 'ready', jobId: `job-${id}`, boundAgentId: 'a', expiresAt: exp, usdPerHour: 0, meta: { containerId: 'ctr-jail' } });
  ctrl._injectBoundLease(mk('m6-first', 'one', clock + 3_600_000), new HomeGpuProvider(cfg.compute.providers.one), 'a');
  ctrl._injectBoundLease(mk('m6-second', 'two', clock + 1000), new HomeGpuProvider(cfg.compute.providers.two), 'a');
  // while the first lease is being probed, the second is extended (a paid extension) and time passes
  d1.on.inspect = () => {
    assert.ok(ctrl.extendLease('m6-second', 3_600_000, 'ext-1', clock));
    clock += 5000;
  };
  await captureLogs(() => ctrl.reconcileTick());
  assert.equal(d2.removed, false, 'the extended rental was not released on its old expiry');
  assert.equal(ctrl.getLeases().find((l) => l.id === 'm6-second').state, 'ready');
});

test('M8: re-revoking a box that is already paused (every restart of a held rental) logs nothing at error level', async () => {
  const h = jail();
  await captureLogs(() => deliverAll(h, lateHire(h)));
  assert.equal(h.docker.paused, true);
  const errors = await captureErrors(() => restart(h));
  assert.deepEqual(errors, [], errors.join('\n'));
  // a real exec failure is still an error
  const b = jail();
  b.docker.fail.exec = dockerErr(500, 'server error - exec failed');
  const e2 = await captureErrors(() => deliverAll(b, lateHire(b)));
  assert.ok(e2.some((l) => /could not end renter sessions/.test(l)), e2.join('\n'));
});

test('ruling C: three owed freezes in a row on one lease raise an operator alert (error line, lease.freezeAlert, an event); a freeze that lands clears it', async () => {
  const h = jail();
  const events = [];
  h.state.emitEvent = (name, data) => events.push([name, data]);
  h.docker.fail.pause = dockerErr(500, 'server error - daemon down');
  let lines = await captureErrors(() => deliverAll(h, lateHire(h)));
  assert.equal(lines.some((l) => /ALERT/.test(l)), false, 'not on the first failure');
  act(h).freezeRetry.nextAt = 0;
  lines = await captureErrors(() => pollForJobs(h.state));
  assert.equal(lines.some((l) => /ALERT/.test(l)), false, 'not on the second');
  assert.equal(!!leaseOf(h).freezeAlert, false);
  act(h).freezeRetry.nextAt = 0;
  lines = await captureErrors(() => pollForJobs(h.state));
  assert.ok(lines.some((l) => /ALERT/.test(l) && /3 times in a row/.test(l) && l.includes(h.jobId)), lines.join('\n'));
  assert.equal(onDisk(h).freezeAlert, true, 'operator-visible on the lease (leases command, /v1/leases)');
  assert.equal(onDisk(h).freezeFailures, 3);
  assert.deepEqual(events.filter((e) => e[0] === 'rental.freeze_failed').map((e) => [e[1].jobId, e[1].failures]), [[h.jobId, 3]]);
  assert.ok(act(h).paymentHoldAt, 'still held');
  delete h.docker.fail.pause;
  act(h).freezeRetry.nextAt = 0;
  await captureLogs(() => pollForJobs(h.state));
  assert.equal(h.docker.paused, true);
  assert.deepEqual([!!onDisk(h).freezeAlert, onDisk(h).freezeFailures], [false, 0]);
});

test('ruling C: a lift clears the freeze alert and the failure count (a later hold starts from zero)', async () => {
  const h = jail();
  h.docker.fail.pause = dockerErr(500, 'server error - daemon down');
  await captureLogs(async () => {
    await deliverAll(h, lateHire(h));
    for (let i = 0; i < 2; i++) { act(h).freezeRetry.nextAt = 0; await pollForJobs(h.state); }
  });
  assert.equal(onDisk(h).freezeAlert, true);
  await captureLogs(async () => { await deliverAll(h, minedHire(h)); await pollForJobs(h.state); });
  assert.equal(act(h).paymentHoldAt, null);
  assert.deepEqual([!!onDisk(h).freezeAlert, onDisk(h).freezeFailures], [false, 0]);
});

test('the session kill closes the response stream of its detached exec (an unread one keeps a daemon socket open for good)', async () => {
  const h = jail();
  await captureLogs(() => deliverAll(h, lateHire(h)));
  assert.equal(h.docker.calls.filter((c) => c === 'pkill').length, 1);
  assert.equal(h.docker.execStreamsClosed, 1);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Follow-ups round 2
// ─────────────────────────────────────────────────────────────────────────────────────────────

// A hold whose key-empty write is cut off by the bound WHILE HELD, then a lift. `land()` lets the
// cut-off write reach the file (a daemon that carried on after the abort).
async function heldWithCutOffWrite() {
  const h = jail();
  const realPut = h.docker.container.putArchive;
  let land; const late = new Promise((r) => { land = r; });
  let first = true;
  h.docker.container.putArchive = async (stream, opts) => {
    if (!first) return realPut(stream, opts);
    first = false;
    await late;
    return realPut(stream, opts);
  };
  h.logs = await captureLogs(() => rw.holdRentalForPayment(h.state, h.jobId, Date.now(), { kind: 'hire' }));
  h.land = async () => { land(); await sleep(20); };
  return h;
}
const lift = (h) => captureLogs(() => rw.releaseRentalPaymentHold(h.state, h.jobId, { client: client(h), signMessage: () => 's' }));

test('F1: a hold whose key-empty write was cut off records it on the lease; its lift restores, keeps the saved copy and owes one more restore after the call bound plus a margin', async () => {
  const h = await heldWithCutOffWrite();
  assert.equal(act(h).paymentHoldAccessRevoked, true);
  assert.equal(onDisk(h).emptyWriteUnsettled, true, 'on the lease, persisted');
  const tLift = Date.now();
  await lift(h);
  assert.equal(act(h).paymentHoldAt, null);
  assert.equal(h.docker.paused, false);
  assert.equal(keysIn(h), `${PLATFORM_KEY}\n${RENTER_KEY}\n`);
  assert.equal(onDisk(h).accessRestorePending, true, 'one more restore is owed, on disk');
  assert.equal(onDisk(h).savedAuthorizedKeys, `${PLATFORM_KEY}\n${RENTER_KEY}\n`, 'the saved copy is kept for it');
  assert.ok(onDisk(h).lateWriteSettleAt >= tLift + SETTLE_MS, 'due no sooner than the call bound plus a margin after the restore');
  assert.equal(act(h).restoreRetry.nextAt, onDisk(h).lateWriteSettleAt);
  assert.equal(new HomeGpuProvider({ docker: fakeDocker() }).lateWriteSettleMs(), 15_000, '10 s bound + 5 s by default');
  assert.equal(new HomeGpuProvider(jailCfg(fakeDocker())).lateWriteSettleMs(), 15_000, 'never under 15 s, however short the bound is set');
});

test('F1 (RR-b): the cut-off write lands after the lift and empties the paid renter\'s keys — the next due poll gives them back and nothing stays owed', async () => {
  const h = await heldWithCutOffWrite();
  await lift(h);
  await h.land();
  assert.equal(keysIn(h).trim(), '', 'the late write emptied the file after the restore');
  // not due yet: the poll leaves it (the write may still be on its way)
  const puts = h.docker.calls.filter((c) => c === 'putArchive').length;
  act(h).restoreRetry.nextAt = Date.now() + 60_000;
  await captureLogs(() => pollForJobs(h.state));
  assert.equal(h.docker.calls.filter((c) => c === 'putArchive').length, puts);
  settleNow(h);
  await captureLogs(() => pollForJobs(h.state));
  assert.equal(keysIn(h), `${PLATFORM_KEY}\n${RENTER_KEY}\n`);
  assert.equal(onDisk(h).accessRestorePending, false);
  assert.equal(onDisk(h).emptyWriteUnsettled, undefined);
  assert.equal(onDisk(h).lateWriteSettleAt, undefined);
  assert.equal(onDisk(h).savedAuthorizedKeys, undefined, 'the saved copy goes once the last restore has run');
  assert.equal(act(h).restoreRetry, undefined);
});

test('F1 (RR-b): the same, across a restart — the restore owed for a cut-off write is on the lease, and the restart (or the poll after it) gives the keys back', async () => {
  // restart after the write has had its time
  const h = await heldWithCutOffWrite();
  await lift(h);
  await h.land();
  settleNow(h);
  await captureLogs(() => restart(h));
  assert.equal(keysIn(h), `${PLATFORM_KEY}\n${RENTER_KEY}\n`);
  assert.equal(onDisk(h).accessRestorePending, false);
  assert.equal(onDisk(h).savedAuthorizedKeys, undefined);
  // restart BEFORE that time: still owed after the adopt, and the poll finishes it
  const g = await heldWithCutOffWrite();
  await lift(g);
  onDiskSettleLater(g, 60_000);
  await captureLogs(() => restart(g));
  assert.equal(onDisk(g).accessRestorePending, true, 'still owed: the write may still land');
  assert.ok(act(g).restoreRetry && act(g).restoreRetry.nextAt === onDisk(g).lateWriteSettleAt, 'the poll\'s retry is armed for it');
  assert.equal(typeof onDisk(g).savedAuthorizedKeys, 'string');
  await g.land();
  assert.equal(keysIn(g).trim(), '');
  onDiskSettleLater(g, -1);
  act(g).restoreRetry.nextAt = 0;
  await captureLogs(() => pollForJobs(g.state));
  assert.equal(keysIn(g), `${PLATFORM_KEY}\n${RENTER_KEY}\n`);
  assert.equal(onDisk(g).accessRestorePending, false);
});
// The cut-off write's time has passed (as if the clock had moved 15 s on).
function settleNow(h) { onDiskSettleLater(h, -1); if (act(h) && act(h).restoreRetry) act(h).restoreRetry.nextAt = 0; }
// Move a lease's recorded settle time (as if the clock had moved), through the controller.
function onDiskSettleLater(h, ms) {
  const l = leaseOf(h);
  h.state.computeSupply._injectBoundLease({ ...l, lateWriteSettleAt: Date.now() + ms }, new HomeGpuProvider(h.cfg.compute.providers.home), h.agentInfo.id);
  // …and onto disk (a clear that keeps what is owed rewrites the lease file)
  if (!l.paymentHoldAt) h.state.computeSupply.setLeasePaymentHold(l.id, null, { accessRestorePending: !!l.accessRestorePending });
}

test('F1: the second restore is harmless — a file that still holds keys (the write never landed, the renter added a key since) is left exactly as it is', async () => {
  const h = await heldWithCutOffWrite();
  await lift(h);
  const NEW_KEY = 'ssh-ed25519 AAAAC3NzaADDEDAFTERLIFT renter@desktop';
  h.docker.files.set(AK, { type: 'file', body: `${PLATFORM_KEY}\n${RENTER_KEY}\n${NEW_KEY}\n`, mode: 0o600 });
  settleNow(h);
  const puts = h.docker.calls.filter((c) => c === 'putArchive').length;
  await captureLogs(() => pollForJobs(h.state));
  assert.equal(h.docker.calls.filter((c) => c === 'putArchive').length, puts, 'nothing written');
  assert.equal(keysIn(h), `${PLATFORM_KEY}\n${RENTER_KEY}\n${NEW_KEY}\n`);
  assert.equal(onDisk(h).accessRestorePending, false);
  assert.equal(onDisk(h).emptyWriteUnsettled, undefined);
});

test('F1: a hold whose key write landed owes no second restore; a new cut-off write on a later hold starts the wait over', async () => {
  const h = jail();
  await captureLogs(() => rw.holdRentalForPayment(h.state, h.jobId, Date.now(), { kind: 'hire' }));
  assert.equal(onDisk(h).emptyWriteUnsettled, undefined);
  await lift(h);
  assert.equal(onDisk(h).accessRestorePending, false);
  assert.equal(act(h).restoreRetry, undefined);
  // two cut-off holds in a row: the second one's lift counts its own wait
  const g = await heldWithCutOffWrite();
  await lift(g);
  const first = onDisk(g).lateWriteSettleAt;
  assert.ok(first > 0);
  g.docker.hang.putArchive = true;
  await captureLogs(() => rw.holdRentalForPayment(g.state, g.jobId, Date.now(), { kind: 'hire' }));
  assert.equal(onDisk(g).emptyWriteUnsettled, true);
  assert.equal(onDisk(g).lateWriteSettleAt, undefined, 'the earlier time is void: a newer write is unsettled');
  delete g.docker.hang.putArchive;
  await sleep(5);
  await lift(g);
  assert.ok(onDisk(g).lateWriteSettleAt > first);
  assert.equal(onDisk(g).accessRestorePending, true);
});

// ── F2 (RR-c): the freezer self-test pauses a fresh jail on purpose; the reconcile must not undo it ──
function startingRental({ pauseError = null, hang = {} } = {}) {
  const st = { paused: false };
  const calls = [];
  const hook = {};
  // hang[name]: true = that call never answers; a number N = only its Nth call never answers
  const step = async (name) => {
    calls.push(name);
    const n = calls.filter((c) => c === name).length;
    if (hang[name] === true || hang[name] === n) await new Promise(() => {});
  };
  const mkCtr = (id) => ({
    id,
    async putArchive() { await step('putArchive'); },
    async start() { await step('start'); },
    async pause() { await step('pause'); if (pauseError) throw pauseError; st.paused = true; if (hook.onPause) { const f = hook.onPause; hook.onPause = null; await f(); } },
    async unpause() { await step('unpause'); if (!st.paused) throw dockerErr(500, 'server error - Container is not paused'); st.paused = false; },
    async inspect() { await step('inspect'); return { State: { Running: true, Paused: st.paused }, NetworkSettings: { Ports: { '22/tcp': [{ HostIp: '127.0.0.1', HostPort: '2222' }] } } }; },
    async remove() { await step('remove'); },
  });
  const docker = {
    created: 0,
    async createContainer() { await step('create'); docker.created++; return mkCtr('ctr-new'); },
    getContainer(id) { return mkCtr(id); },
    getNetwork(name) { return { async inspect() { await step('netInspect'); return { Name: name }; } }; },
    async createNetwork(spec) { await step('netCreate'); return { id: spec.Name }; },
  };
  seq++;
  const pcfg = { type: 'home-gpu', ssh_hostname: 'gpu.example.com', ssh_tunnel_port: 2222, device_index: 100 + seq, memory_mb: 8192, disk_gb: 40, usd_per_hour: 1, docker, docker_call_timeout_ms: TIMEOUT_MS, nvidia_copy_timeout_ms: TIMEOUT_MS, __probeSsh: async () => true, __nvidiaFiles: ['x'], __nvidiaDevices: [{ PathOnHost: '/dev/nvidia7', PathInContainer: '/dev/nvidia7', CgroupPermissions: 'rwm' }], __apparmorParser: () => {} };
  const ctrl = supply.createSupplyController({ cfg: { compute: { max_usd_per_hour: 5, providers: { [`home${seq}`]: pcfg } } }, agentConfigs: new Map() });
  const provider = new HomeGpuProvider(pcfg);
  const { acquireRentalLease } = require('../src/rental-job.js');
  const start = (jobId = `job-start-${seq}`) => acquireRentalLease({ controller: ctrl, provider, jobId, agentId: 'a', providerName: `home${seq}` });
  return { st, calls, hook, docker, pcfg, ctrl, provider, start };
}

test('F2 (RR-c): a reconcile tick during the freezer self-test leaves the starting rental alone (no unpause, no "ready" before its start says so), and the rental starts', async () => {
  const r = startingRental();
  let during = null;
  r.hook.onPause = async () => {
    const lines = await captureLogs(() => r.ctrl.reconcileTick());
    during = { state: r.ctrl.getLeases()[0].state, paused: r.st.paused, lines };
  };
  let out = null;
  await captureLogs(async () => { out = await r.start(); });
  assert.ok(during, 'the tick ran inside the self-test pause');
  assert.equal(during.paused, true, 'the reconcile did not unpause the jail under test');
  assert.equal(during.state, 'pending', 'and did not call a rental ready before its start did');
  assert.ok(!during.lines.some((l) => /was paused|unpaused/.test(l)), during.lines.join('\n'));
  assert.equal(out.lease.state, 'ready');
  assert.equal(r.calls.filter((c) => c === 'unpause').length, 1, 'one unpause: the self-test\'s own');
  assert.equal(r.st.paused, false);
  // once it IS a rental (ready, with an expiry) the heal applies again: a stray pause is undone
  r.st.paused = true;
  await captureLogs(() => r.ctrl.reconcileTick());
  assert.equal(r.st.paused, false);
});

test('F2: a rental lease with no expiry yet is left alone even if it reads "ready"; a pending lease that is not a rental still becomes ready on a healthy probe', async () => {
  const ctrl = supply.createSupplyController({ cfg: { compute: { providers: {} } }, agentConfigs: new Map() });
  let unfrozen = 0;
  const prov = { capabilities: { canProvision: true, canSsh: true, isElastic: false }, async probe() { return { healthy: true, paused: true }; }, async unfreeze() { unfrozen++; }, async freeze() {} };
  ctrl._injectBoundLease({ id: 'l-noexp', provider: 'home-gpu', state: 'ready', jobId: 'j1', expiresAt: null, usdPerHour: 0 }, prov, 'a');
  ctrl._injectBoundLease({ id: 'l-pend', provider: 'home-gpu', state: 'pending', jobId: 'j2', expiresAt: Date.now() + 60_000, usdPerHour: 0 }, prov, 'a');
  ctrl._injectBoundLease({ id: 'l-supply', provider: 'x', state: 'pending', usdPerHour: 0 }, { ...prov, async probe() { return { healthy: true }; } }, 'a');
  ctrl._injectBoundLease({ id: 'l-live', provider: 'home-gpu', state: 'ready', jobId: 'j3', expiresAt: Date.now() + 60_000, usdPerHour: 0 }, prov, 'a');
  await captureLogs(() => ctrl.reconcileTick());
  const by = Object.fromEntries(ctrl.getLeases().map((l) => [l.id, l.state]));
  assert.equal(by['l-pend'], 'pending');
  assert.equal(by['l-noexp'], 'ready');
  assert.equal(by['l-supply'], 'ready');
  assert.equal(unfrozen, 1, 'only the live rental (ready, with an expiry) is healed');
});

// ── F6: a self-test refusal releases the lease at once, is remembered for 10 minutes, and is told to the backend ──
test('F6a: a start that fails releases its pending lease at once (nothing left counting against the spend ceiling), and frees the card', async () => {
  const r = startingRental({ pauseError: dockerErr(500, 'server error - cgroup freezer not available') });
  await captureLogs(() => assert.rejects(() => r.start(), /HOME_GPU_NO_FREEZE/));
  const leases = r.ctrl.getLeases();
  assert.equal(leases.length, 1);
  assert.equal(leases[0].state, 'released', 'released without waiting for the reconcile');
  assert.equal(loadLeases()[leases[0].id].state, 'released');
  assert.equal((await r.provider.discover()).length, 1, 'the card is free');
});

test('F6b: after a failed self-test, new home-GPU rentals on that host are refused for 10 minutes without creating a jail; then the self-test runs again', async () => {
  const hg = require('../src/providers/home-gpu');
  assert.equal(hg.FREEZER_FAILURE_TTL_MS, 10 * 60_000);
  const r = startingRental({ pauseError: dockerErr(500, 'server error - cgroup freezer not available') });
  const first = await captureLogs(() => assert.rejects(() => r.start('job-a'), /HOME_GPU_NO_FREEZE/));
  assert.equal(first.filter((l) => /refused for 10 minutes/.test(l)).length, 1, 'said once, at error');
  assert.equal(r.docker.created, 1);
  // within the window: refused before any lock, lease or jail
  const again = await captureLogs(async () => {
    await assert.rejects(() => r.start('job-b'), (e) => e.code === 'HOME_GPU_NO_FREEZE' && e.remembered === true && e.definite === true && /remembered/.test(e.message));
    // …also for another provider object on the same Docker host
    await assert.rejects(() => new HomeGpuProvider({ ...r.pcfg, device_index: 999 }).acquire({}), (e) => e.code === 'HOME_GPU_NO_FREEZE');
  });
  assert.equal(r.docker.created, 1, 'no second jail');
  assert.ok(!again.some((l) => /refused for 10 minutes/.test(l)), 'not logged again inside the window');
  assert.equal(r.ctrl.getLeases().filter((l) => l.state !== 'released').length, 0, 'no lease recorded for a remembered refusal');
  assert.equal((await r.provider.discover()).length, 1, 'no card lock taken');
  // another host (another Docker client) is not affected
  const other = startingRental();
  await captureLogs(() => other.start());
  // the window passes: the self-test runs again (and fails again here → a new window)
  const f = hg.freezerFailure(r.docker);
  assert.ok(f && f.until > Date.now() + 9 * 60_000);
  assert.equal(hg.freezerFailure(r.docker, f.until - 1), f);
  assert.equal(hg.freezerFailure(r.docker, f.until), null, 'over at exactly 10 minutes');
  f.until = Date.now() - 1;
  await captureLogs(() => assert.rejects(() => r.start('job-c'), (e) => e.code === 'HOME_GPU_NO_FREEZE' && !e.remembered));
  assert.equal(r.docker.created, 2, 'a jail was created for the new self-test');
});

test('F6b: a self-test that passes clears the remembered failure', async () => {
  const hg = require('../src/providers/home-gpu');
  const r = startingRental();
  await captureLogs(() => hg.noteFreezerFailure(r.docker, 'HOME_GPU_NO_FREEZE: earlier', Date.now() - hg.FREEZER_FAILURE_TTL_MS - 1)); // window over
  assert.ok(hg.freezerFailure(r.docker, 0), 'still on record');
  await captureLogs(() => r.start());
  assert.equal(hg.freezerFailure(r.docker, 0), null, 'forgotten once a self-test passed');
});

// ── F7: every Docker call of a rental start is bounded (a rental starts inside the poll loop) ──
// [the call, which one of them (true = every one), what it is]
for (const [call, nth, what] of [
  ['netInspect', true, 'the network read'], ['create', true, 'the create'], ['putArchive', 1, 'the key copy'], ['putArchive', 2, 'the copy of the host key'], ['putArchive', 3, 'the NVIDIA userspace copy'],
  ['start', true, 'the start'], ['pause', true, 'the self-test pause'], ['inspect', 3, 'the port read after the self-test'], ['remove', true, 'the cleanup remove'],
]) {
  test(`F7: a rental start whose Docker "${call}" (${what}) never answers is cut off by the call bound, and the pending lease does not stay live`, async () => {
    // the cleanup's own remove hangs only when something failed first (here: the self-test)
    const r = startingRental({ hang: { [call]: nth }, pauseError: call === 'remove' ? dockerErr(500, 'server error - no freezer') : null });
    let err = null;
    await captureLogs(async () => { try { await within(GUARD_MS, r.start()); } catch (e) { err = e; } });
    assert.ok(err && !/still pending/.test(err.message), `the start returned (${err && err.message})`);
    assert.match(err.message, /HOME_GPU_DOCKER_TIMEOUT|HOME_GPU_NO_FREEZE/);
    // the hung call was cut off by its own bound (the cleanup remove's timeout is swallowed: the
    // start reports the self-test failure that caused the cleanup, and the lease is left to retry)
    if (call === 'remove') assert.equal(r.ctrl.getLeases()[0].state, 'release-pending', 'a jail that could not be removed is retried by the reconcile');
    else assert.match(err.message, new RegExp(`did not answer within ${TIMEOUT_MS} ms`), 'cut off by the call bound');
    const l = r.ctrl.getLeases()[0];
    assert.ok(l && ['released', 'release-pending'].includes(l.state), `lease is ${l && l.state}`);
  });
}
test('F7: with a network that does not exist yet, a create that never answers is cut off too; a timed-out network read is not retried as a create', async () => {
  const hg = require('../src/providers/home-gpu');
  const bounded = (what, fn) => hg.boundedDockerCall(what, TIMEOUT_MS, fn);
  const calls = [];
  const docker = {
    getNetwork() { return { async inspect() { calls.push('inspect'); await new Promise(() => {}); } }; },
    async createNetwork() { calls.push('create'); },
  };
  await assert.rejects(() => within(TIMEOUT_MS * 4, hg.ensureJailNetwork(docker, bounded)), /HOME_GPU_DOCKER_TIMEOUT/);
  assert.deepEqual(calls, ['inspect']);
  const docker2 = {
    getNetwork() { return { async inspect() { throw dockerErr(404, 'no such network'); } }; },
    async createNetwork() { await new Promise(() => {}); },
  };
  await assert.rejects(() => within(TIMEOUT_MS * 4, hg.ensureJailNetwork(docker2, bounded)), (e) => e.code === 'HOME_GPU_DOCKER_TIMEOUT');
});
test('F7: the resolv.conf copy and the readiness inspect are bounded too (a hung resolv.conf copy does not fail the start); so is the second remove of a paused jail', async () => {
  // resolv.conf is best-effort: cut off, then the start goes on
  const r = startingRental({ hang: { putArchive: 4 } });
  let out = null;
  await captureLogs(async () => { out = await within(GUARD_MS, r.start()); });
  assert.equal(out.lease.state, 'ready');
  assert.equal(r.calls.filter((c) => c === 'putArchive').length, 4, 'the resolv.conf copy was made (and hung)');
  // the readiness loop's inspect (a host with no SSH probe configured)
  const q = startingRental({ hang: { inspect: 4 } });
  q.provider.__probeSsh = null;
  let lease = null;
  // (the readiness deadline is generous: under load a 2 × TIMEOUT_MS deadline could pass while the
  // cut-off inspect was being timed out, and the start would read "degraded")
  await captureLogs(async () => { lease = await within(GUARD_MS, q.provider.waitReady(await q.provider.acquire({}), { timeoutMs: GUARD_MS / 2 })); });
  assert.equal(lease.state, 'ready', 'the cut-off inspect counted as "not up yet"; the next one answered');
  assert.equal(q.calls.filter((c) => c === 'inspect').length, 5, 'the 4th inspect hung and was cut off; the 5th answered');
  await q.provider.release(lease);
  // _forceRemove: the daemon refuses to remove a paused jail, it is unpaused, the second remove hangs
  const d = fakeDocker();
  d.paused = true;
  let n = 0;
  d.container.remove = async () => { n++; if (n === 1) throw dockerErr(409, 'conflict - container is paused, unpause the container before removal'); await new Promise(() => {}); };
  const p = new HomeGpuProvider(jailCfg(d));
  await captureLogs(() => assert.rejects(() => within(TIMEOUT_MS * 6, p._forceRemove('ctr-jail')), (e) => e.code === 'HOME_GPU_DOCKER_TIMEOUT'));
  assert.equal(d.paused, true, 'and it is paused again');
});

// ── F4 / F5: a refused Vast start is a skip the next poll retries, not an error that ends the agent's poll pass ──
const { invalidateConfigCache, CONFIG_FILE } = require('../src/config-loader.js');
// The REAL poll → startJobOrRental → startRentalJobWired → startRentalJob path, with a Vast
// provider from config.toml (its API base points at a closed local port: nothing leaves the box).
function vastAgent(jobs, { ack = false } = {}) {
  seq++;
  const agentInfo = { id: `agent-vast-${seq}`, identity: `vast${seq}@`, iAddress: `iVast${seq}`, address: 'Rvast', key: keyOf({ wif: 'not-used-before-the-refusal' }) };
  fs.mkdirSync(path.dirname(CONFIG_FILE()), { recursive: true });
  fs.writeFileSync(CONFIG_FILE(), `[compute]\nenabled = true\nmax_usd_per_hour = 5\n\n[compute.providers.vast${seq}]\ntype = "vast"\nagent_id = "${agentInfo.id}"\napi_key = "k"\nbase = "http://127.0.0.1:9"\n`);
  invalidateConfigCache();
  const agentDir = path.join(TEST_HOME, '.j41', 'dispatcher', 'agents', agentInfo.id);
  fs.mkdirSync(agentDir, { recursive: true });
  fs.writeFileSync(path.join(agentDir, 'agent-config.json'), JSON.stringify({ rental: true, rentalPeriodMin: 60, ...(ack ? { rentalAckPostpayVastRisk: true } : {}) }));
  const h = { jobs, reports: [] };
  const cl = new Proxy({
    async getMyJobs() { return { data: h.jobs }; },
    async getJob(id) { return h.jobs.find((j) => j.id === id); },
    async getService() { return { turnaround: '1 hours', price: 5 }; },
    async reportWorkerAttachFailed(jobId, reason) { h.reports.push({ jobId, reason }); return { recorded: true }; },
  }, { get(t, p) { if (p in t) return t[p]; if (p === 'then') return undefined; return async () => ({ data: [], jobs: [], pending: 0 }); } });
  const ctrl = supply.createSupplyController({ cfg: { compute: { max_usd_per_hour: 5, providers: {} } }, agentConfigs: new Map() });
  const state = {
    hireChecks: AS_SIGNED, paymentLook: AS_PAID, agents: [agentInfo], active: new Map(), reactivationQueue: [], available: [], queue: [],
    seen: new Map(), retries: new Map(), pendingPayment: new Map(), agentSessions: new Map([[agentInfo.id, { agent: {}, authedAt: Date.now() }]]),
    _lastSentStatus: new Map(), _lastExtensionCheck: new Map(), _pendingWorkspace: new Map(), emitEvent() {},
    capabilities: new Map([[agentInfo.id, { services: [{ serviceType: 'gpu-rental' }] }]]),
    outboundSshV1: true, computeSupply: ctrl,
  };
  state._testAgentSession = { client: cl };
  Object.assign(h, { state, agentInfo, ctrl });
  return h;
}
test.after(() => { try { fs.unlinkSync(CONFIG_FILE()); } catch { /* none */ } invalidateConfigCache(); });
function vastJob(over = {}) {
  const be = wire.backendState({ serviceType: 'gpu-rental' });
  be.db.status = 'accepted';
  be.watch.push(wire.hireRow(be)); // seen, 0 confirmations: verified, watchState 'pending'
  return { ...wire.formatJob(be), ...over };
}

test('F4: a Vast hire whose payment is not mined yet is skipped, said once per job, and does not end the agent\'s poll pass: its other jobs are handled and its session is kept', async () => {
  const a = vastJob(); const b = vastJob();
  assert.equal(a.payment.verified, true);
  assert.equal(a.payment.watchState, 'pending');
  const h = vastAgent([a, b]);
  const first = await captureLogs(() => pollForJobs(h.state));
  const waiting = (lines, id) => lines.filter((l) => l.includes(id) && /awaiting confirmation/.test(l)).length;
  assert.equal(waiting(first, a.id), 1, first.join('\n'));
  assert.equal(waiting(first, b.id), 1, 'the agent\'s OTHER job was reached in the same pass');
  assert.ok(!first.some((l) => /\[Poll\] Error for/.test(l)), first.join('\n'));
  assert.ok(!first.some((l) => /did not start/.test(l)), 'a skip is not reported as a failed start');
  assert.ok(h.state.agentSessions.has(h.agentInfo.id), 'the session is not dropped');
  assert.equal(h.state.seen.has(a.id), false, 'left unseen: the next poll tries again');
  assert.equal(h.state.active.size, 0);
  assert.equal(h.ctrl.getLeases().length, 0, 'no Vast box');
  // every later poll retries it without saying it again
  const second = await captureLogs(() => pollForJobs(h.state));
  assert.equal(waiting(second, a.id) + waiting(second, b.id), 0);
  assert.ok(!second.some((l) => /New job|Starting job|did not start|holds the machine/.test(l)), second.join('\n'));
  assert.ok(h.state.agentSessions.has(h.agentInfo.id));
  // the payment mines: the start goes ahead (and here fails at the unreachable Vast API, which
  // IS an error: only the refusals are skips)
  a.payment = { ...a.payment, watchState: null };
  const third = await captureLogs(() => pollForJobs(h.state));
  assert.ok(third.some((l) => /\[Poll\] Error for/.test(l)), third.join('\n'));
});

test('F5: a free or unpriced Vast hire is refused without ackPostpayVastRisk — a skip with one line per job the seller can act on; with the ack it is served', async () => {
  const free = vastJob({ status: 'in_progress', amount: 0, payment: null });
  const h = vastAgent([free]);
  const first = await captureLogs(() => pollForJobs(h.state));
  const said = first.filter((l) => l.includes(free.id) && /free or unpriced Vast rental is refused/.test(l));
  assert.equal(said.length, 1, first.join('\n'));
  assert.match(said[0], /ackPostpayVastRisk/);
  assert.match(said[0], /--ack-postpay-vast-risk/);
  assert.match(said[0], /also lets PAID Vast hires start before their payment is mined/);
  assert.match(said[0], new RegExp(h.agentInfo.id));
  assert.ok(!first.some((l) => /\[Poll\] Error for|awaiting confirmation|did not start/.test(l)), first.join('\n'));
  assert.ok(h.state.agentSessions.has(h.agentInfo.id));
  assert.equal(h.ctrl.getLeases().length, 0);
  const second = await captureLogs(() => pollForJobs(h.state));
  assert.ok(!second.some((l) => /free or unpriced|New job/.test(l)), 'once per job');
  // a priced hire with a payment record that is simply not mined is NOT called free
  const { assertPaidBeforePaidProvision } = require('../src/rental-job.js');
  const vastLike = { capabilities: { canProvision: true, isElastic: true } };
  const code = (job) => { try { assertPaidBeforePaidProvision({ job, provider: vastLike }); } catch (e) { return [e.code, e.noPayment]; } return null; };
  assert.deepEqual(code({ amount: 5, payment: { verified: true, watchState: 'pending' } }), ['VAST_PAYMENT_NOT_MINED', false]);
  assert.deepEqual(code({ amount: 0, payment: { verified: true, watchState: 'pending' } }), ['VAST_PAYMENT_NOT_MINED', true]);
  assert.deepEqual(code({ status: 'in_progress', amount: 5 }), ['VAST_PAYMENT_NOT_MINED', true]);
  assert.deepEqual(code({ amount: 5, payment: { verified: false } }), ['VAST_PREPAY_REQUIRED', false]);
  // with the seller's ack the start goes ahead (to the unreachable Vast API here)
  const g = vastAgent([free], { ack: true });
  await captureLogs(() => assert.rejects(() => cli.startRentalJobWired(g.state, free, g.agentInfo), (e) => !/VAST_/.test(e.message)));
});

// D2 (this was a scan of cli.js for `periodPrice: listedPrice`): the rental start gets the
// LISTED period price and period, read from the listing, not the job amount.
test('D2: startRentalJobWired prices the rental period from the listing it reads, not the job amount', async () => {
  const job = vastJob({ amount: 3, payment: { verified: true, watchState: null } });
  const h = vastAgent([job]);
  const starts = [];
  h.state._testStartRentalJob = async (args) => { starts.push(args); };
  await captureLogs(() => cli.startRentalJobWired(h.state, job, h.agentInfo));
  assert.equal(starts.length, 1);
  assert.equal(starts[0].periodPrice, 5, 'getService price, not job.amount 3');
  assert.equal(starts[0].jobTimeoutMin, 60, "getService turnaround '1 hours'");
  // an unreadable listing: the start is held (RENTAL_PRICE) and read again by the next poll, never priced
  // from the job amount
  h.state._testAgentSession.client.getService = async () => { throw new Error('ECONNRESET'); };
  await captureLogs(() => cli.startRentalJobWired(h.state, job, h.agentInfo));
  assert.equal(starts.length, 1, 'held, not started at an unknown price');
  assert.equal(h.state.seen.has(job.id), false, 'the next poll reads the listing again');
});

test('F6c: a rental refused because the host cannot pause a jail is a skip too; the backend is told once per job (the attach-failed report), and a failed report does not throw', async () => {
  const h = vastAgent([]);
  const cl = h.state._testAgentSession.client;
  const err = Object.assign(new Error('HOME_GPU_NO_FREEZE: this host cannot pause the rental jail (x).'), { code: 'HOME_GPU_NO_FREEZE', definite: true });
  const job = { id: 'job-nofreeze' };
  let out;
  const first = await captureLogs(async () => { out = await cli.skipRefusedRentalStart(h.state, job, h.agentInfo, cl, err); });
  assert.deepEqual(out, { skipped: 'HOME_GPU_NO_FREEZE' });
  assert.equal(first.filter((l) => /rental NOT started: HOME_GPU_NO_FREEZE/.test(l)).length, 1);
  assert.equal(h.reports.length, 1);
  assert.equal(h.reports[0].jobId, 'job-nofreeze');
  assert.match(h.reports[0].reason, /cannot pause/);
  const again = await captureLogs(async () => { await cli.skipRefusedRentalStart(h.state, job, h.agentInfo, cl, err); await cli.skipRefusedRentalStart(h.state, job, h.agentInfo, cl, err); });
  assert.equal(h.reports.length, 1, 'once per job: each report restarts the backend\'s never-attached clock');
  assert.equal(again.length, 0, 'and one line per job');
  // a Vast refusal is not reported as an attach failure
  await captureLogs(() => cli.skipRefusedRentalStart(h.state, { id: 'job-v' }, h.agentInfo, cl, Object.assign(new Error('VAST_PAYMENT_NOT_MINED: x'), { code: 'VAST_PAYMENT_NOT_MINED', noPayment: false })));
  assert.equal(h.reports.length, 1);
  // an unpaid priced Vast hire is a skip as well (awaiting payment), said once
  const pre = Object.assign(new Error('VAST_PREPAY_REQUIRED: x'), { code: 'VAST_PREPAY_REQUIRED', noPayment: false });
  const preLines = await captureLogs(async () => { out = await cli.skipRefusedRentalStart(h.state, { id: 'job-pre' }, h.agentInfo, cl, pre); await cli.skipRefusedRentalStart(h.state, { id: 'job-pre' }, h.agentInfo, cl, pre); });
  assert.deepEqual(out, { skipped: 'VAST_PREPAY_REQUIRED' });
  assert.equal(preLines.filter((l) => /job-pre — awaiting payment/.test(l)).length, 1);
  assert.equal(preLines.length, 1);
  // …and it is said again when the reason changes (paid, now waiting for the block)
  const changed = await captureLogs(() => cli.skipRefusedRentalStart(h.state, { id: 'job-pre' }, h.agentInfo, cl, Object.assign(new Error('VAST_PAYMENT_NOT_MINED: x'), { code: 'VAST_PAYMENT_NOT_MINED', noPayment: false })));
  assert.equal(changed.filter((l) => /awaiting confirmation/.test(l)).length, 1);
  // a report that fails is logged, never thrown
  const bad = { async reportWorkerAttachFailed() { throw new Error('ECONNRESET'); } };
  const lines = await captureLogs(async () => { out = await cli.skipRefusedRentalStart(h.state, { id: 'job-nf2' }, h.agentInfo, bad, err); });
  assert.deepEqual(out, { skipped: 'HOME_GPU_NO_FREEZE' });
  assert.ok(lines.some((l) => /could NOT be told/.test(l)));
  // any other error is not a skip
  assert.equal(await cli.skipRefusedRentalStart(h.state, job, h.agentInfo, cl, new Error('RENTAL_NO_CAPACITY: none')), null);
  assert.equal(await cli.skipRefusedRentalStart(h.state, job, h.agentInfo, cl, Object.assign(new Error('x'), { code: 'HOME_GPU_DOCKER_TIMEOUT' })), null);
});

test('F1: when the lift\'s own restore fails first, the poll\'s retry does that restore and STILL owes the last one (saved copy kept) until the cut-off write has had its time', async () => {
  const h = await heldWithCutOffWrite();
  h.docker.fail.putArchive = dockerErr(500, 'server error - daemon busy');
  await lift(h);
  assert.equal(act(h).paymentHoldAt, null);
  assert.equal(onDisk(h).accessRestorePending, true);
  assert.equal(onDisk(h).lateWriteSettleAt, undefined, 'no restore has run yet');
  delete h.docker.fail.putArchive;
  h.docker.files.set(AK, { type: 'file', body: '\n', mode: 0o600 });
  act(h).restoreRetry.nextAt = 0;
  const t = Date.now();
  await captureLogs(() => pollForJobs(h.state));
  assert.equal(keysIn(h), `${PLATFORM_KEY}\n${RENTER_KEY}\n`);
  assert.equal(onDisk(h).accessRestorePending, true, 'the last restore is still owed');
  assert.ok(onDisk(h).lateWriteSettleAt >= t + SETTLE_MS);
  assert.equal(act(h).restoreRetry.nextAt, onDisk(h).lateWriteSettleAt);
  assert.equal(typeof onDisk(h).savedAuthorizedKeys, 'string');
  await h.land();
  assert.equal(keysIn(h).trim(), '');
  settleNow(h);
  await captureLogs(() => pollForJobs(h.state));
  assert.equal(keysIn(h), `${PLATFORM_KEY}\n${RENTER_KEY}\n`);
  assert.equal(onDisk(h).accessRestorePending, false);
  assert.equal(act(h).restoreRetry, undefined);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Follow-ups round 3
// ─────────────────────────────────────────────────────────────────────────────────────────────
const hg3 = require('../src/providers/home-gpu');
const { persistLeases } = require('../src/config.js');

// A Docker host that keeps its containers (id → { running, labels }), so a jail nobody removes
// stays. hooks[name] runs once when that call is made; hang / delay as in startingRental.
// listContainers IGNORES its filters on purpose (it returns every container): what the sweep
// may touch must hold even against a daemon that filters nothing.
function jailHost({ hooks = {}, hang = {}, createLandsLateMs = 0, pauseDoesNothing = false, delay = {}, listNetworks = false, notRunningUntilStarted = false } = {}) {
  const st = { paused: false, containers: new Map(), listFilters: [], specs: [] };
  const calls = [];
  const step = async (name) => {
    calls.push(name);
    const n = calls.filter((c) => c === name).length;
    if (hooks[name]) { const f = hooks[name]; delete hooks[name]; await f(); }
    if (delay[name] && delay[name][0] === n) await sleep(delay[name][1]);
    if (hang[name] === true || hang[name] === n) await new Promise(() => {});
  };
  const need = (id) => { if (!st.containers.has(id)) throw dockerErr(404, `no such container - No such container: ${id}`); return st.containers.get(id); };
  const mkCtr = (id) => ({
    id,
    async putArchive() { await step('putArchive'); need(id); },
    async start() { await step('start'); need(id).running = true; },
    async pause() { await step('pause'); need(id); if (!pauseDoesNothing) st.paused = true; },
    async unpause() { await step('unpause'); need(id); if (!st.paused) throw dockerErr(500, 'server error - Container is not paused'); st.paused = false; },
    async inspect() { await step('inspect'); const c = need(id); return { State: { Running: notRunningUntilStarted ? !!c.running : true, Paused: st.paused }, NetworkSettings: { Ports: { '22/tcp': [{ HostIp: '127.0.0.1', HostPort: '2222' }] } } }; },
    async remove() { await step('remove'); need(id); st.containers.delete(id); },
  });
  let n = 0;
  const docker = {
    async createContainer(spec) {
      await step('create');
      const id = `ctr-${++n}`;
      st.specs.push(spec);
      const land = () => st.containers.set(id, { running: false, labels: { ...(spec.Labels || {}) } });
      if (createLandsLateMs) { setTimeout(land, createLandsLateMs); await new Promise(() => {}); }
      land();
      return mkCtr(id);
    },
    getContainer(id) { return mkCtr(id); },
    async listContainers(opts) {
      st.listFilters.push(opts && opts.filters);
      await step('list');
      return [...st.containers.entries()].map(([Id, c]) => ({ Id, Labels: c.labels }));
    },
    getNetwork(name) { return { async inspect() { await step('netInspect'); return { Name: name }; } }; },
    async createNetwork(spec) { await step('netCreate'); return { id: spec.Name }; },
  };
  if (listNetworks) docker.listNetworks = async () => { await step('netList'); return [{ Name: hg3.JAIL_NETWORK }]; };
  seq++;
  const name = `home${seq}`;
  const pcfg = { type: 'home-gpu', ssh_hostname: 'gpu.example.com', ssh_tunnel_port: 2222, device_index: 300 + seq, memory_mb: 8192, disk_gb: 40, usd_per_hour: 1, docker, docker_call_timeout_ms: TIMEOUT_MS, nvidia_copy_timeout_ms: TIMEOUT_MS, __probeSsh: async () => true, __nvidiaFiles: ['x'], __nvidiaDevices: [{ PathOnHost: '/dev/nvidia7', PathInContainer: '/dev/nvidia7', CgroupPermissions: 'rwm' }], __apparmorParser: () => {} };
  const cfg = { compute: { max_usd_per_hour: 5, providers: { [name]: pcfg } } };
  const ctrl = supply.createSupplyController({ cfg, agentConfigs: new Map(), now: () => Date.now() });
  // as resolveRentalProvider builds it: the provider's id (and so its lease id) is its config name
  const provider = new HomeGpuProvider({ id: name, ...pcfg });
  const { acquireRentalLease } = require('../src/rental-job.js');
  const start = (jobId = `job-jail-${seq}`) => acquireRentalLease({ controller: ctrl, provider, jobId, agentId: 'a', providerName: name });
  const labels = (leaseId = name) => hg3.jailLabels(leaseId);
  return { st, calls, hooks, docker, pcfg, cfg, ctrl, provider, start, name, labels };
}
const liveLease = (r) => r.ctrl.getLeases().find((l) => l.state !== 'released');

// ── N1 (probe Q): the capacity-queue drain ──
test('N1 (probe Q): a rental queued at capacity whose start is refused in the queue drain gives its agent back and is left unseen — once the payment mines, the next poll starts it', async () => {
  const a = vastJob({ status: 'in_progress' });
  assert.equal(a.payment.watchState, 'pending');
  const h = vastAgent([]);                 // this pass lists no jobs: only the queue runs
  h.state.seen.set(a.id, Date.now());      // the poll marks a job seen before it queues it
  h.state.queue.push({ ...a, assignedAgent: h.agentInfo });
  h.state.available.push(h.agentInfo);
  const l1 = await captureLogs(() => pollForJobs(h.state));
  assert.ok(l1.some((l) => l.includes(a.id) && /awaiting confirmation/.test(l)), l1.join('\n'));
  assert.equal(h.state.queue.length, 0, 'the stale copy is not re-queued');
  assert.equal(h.state.available.filter((x) => x.id === h.agentInfo.id).length, 1, 'the agent is back in the pool');
  assert.equal(h.state.seen.has(a.id), false, 'left unseen: the poll lists it again');
  assert.equal(h.state.active.has(a.id), false);
  // the payment mines; the job is listed again with fresh data, and it starts
  a.payment = { ...a.payment, watchState: null };
  h.jobs = [a];
  const started = [];
  h.state._testStartRentalJob = async (args) => { started.push(args.job.id); h.state.active.set(args.job.id, { kind: 'gpu-rental', agentInfo: h.agentInfo }); };
  const l2 = await captureLogs(() => pollForJobs(h.state));
  assert.deepEqual(started, [a.id], l2.join('\n'));
  assert.ok(h.state.active.has(a.id));
  assert.equal(h.state.seen.has(a.id), true);
  // nit: a start that went through after waiting says so, and is no longer a quiet retry
  assert.equal(l2.filter((l) => l.includes(a.id) && /New job/.test(l) && /it was waiting: VAST_PAYMENT_NOT_MINED/.test(l)).length, 1, l2.join('\n'));
  assert.equal(h.state._rentalStartSkips.has(a.id), false);
});

test('N1: a queued job that DID start keeps its agent out of the pool and stays seen', async () => {
  const a = vastJob({ status: 'in_progress', payment: { verified: true, watchState: null, hireDead: false } });
  const h = vastAgent([]);
  h.state.seen.set(a.id, Date.now());
  h.state.queue.push({ ...a, assignedAgent: h.agentInfo });
  h.state.available.push(h.agentInfo);
  h.state._testStartRentalJob = async (args) => { h.state.active.set(args.job.id, { kind: 'gpu-rental', agentInfo: h.agentInfo }); };
  await captureLogs(() => pollForJobs(h.state));
  assert.ok(h.state.active.has(a.id));
  assert.equal(h.state.available.length, 0);
  assert.equal(h.state.seen.has(a.id), true);
});

// ── P1 (probe C): a crash mid-start ──
test('P1 (probe C): the jail\'s id is on the lease file from the moment the jail exists; after a crash mid-start the next boot removes the jail and the lease, even if the job reads active', async () => {
  let snap = null;
  const r = jailHost({ hooks: { start: async () => { snap = JSON.parse(JSON.stringify(loadLeases())); } } });
  await captureLogs(() => r.start());
  const id = liveLease(r).id;
  assert.equal(snap[id].state, 'pending');
  assert.equal(snap[id].meta.containerId, 'ctr-1', 'on disk before the jail is started');
  // the crash: the process died at that point. A new one boots from that file; the jail is there.
  persistLeases(new Map(Object.entries(snap)));
  assert.ok(r.st.containers.has('ctr-1'));
  const boot = supply.createSupplyController({ cfg: r.cfg, agentConfigs: new Map() });
  await captureLogs(() => boot.releaseOrphansOnBoot(() => true)); // the job list says "active"
  assert.equal(r.st.containers.has('ctr-1'), false, 'the jail (and the tunnel port it held) is gone');
  assert.equal(boot.getLeases().filter((l) => l.state !== 'released').length, 0, 'a lease that was only being started is never kept as a live rental');
  assert.equal((loadLeases()[id] || { state: 'released' }).state, 'released');
});

test('P1: a live rental (ready, paid time left) is still kept at boot, with its jail', async () => {
  const r = jailHost();
  await captureLogs(() => r.start());
  const boot = supply.createSupplyController({ cfg: r.cfg, agentConfigs: new Map() });
  await captureLogs(() => boot.releaseOrphansOnBoot(() => false));
  assert.equal(boot.getLeases().filter((l) => l.state === 'ready').length, 1);
  assert.ok(r.st.containers.has('ctr-1'));
});

// ── M1: the NVIDIA userspace copy has its own bound ──
test('M1: the NVIDIA copy bound is the time its bytes take at 10 MB/s, at least 10 s, at most 120 s; config can only shorten it', async () => {
  const MB = 1024 * 1024;
  assert.equal(hg3.nvidiaCopyTimeoutMs(0), 10_000);
  assert.equal(hg3.nvidiaCopyTimeoutMs(50 * MB), 10_000);
  assert.equal(hg3.nvidiaCopyTimeoutMs(500 * MB), 50_000);
  assert.equal(hg3.nvidiaCopyTimeoutMs(5000 * MB), 120_000);
  assert.equal(hg3.NVIDIA_COPY_TIMEOUT_MAX_MS, 120_000);
  assert.equal(hg3.nvidiaCopyTimeoutMs(500 * MB, 80), 80);
  assert.equal(hg3.nvidiaCopyTimeoutMs(500 * MB, 999_999), 50_000, 'never lengthened by config');
  assert.equal(hg3.nvidiaCopyTimeoutMs(NaN), 10_000);
  // the provider sizes it from the files it will copy (a 300 MB sparse file here)
  const f = path.join(TEST_HOME, 'libnvidia-fake.so');
  fs.writeFileSync(f, '');
  fs.truncateSync(f, 300 * MB);
  const p = new HomeGpuProvider({ docker: fakeDocker() });
  assert.equal(p._nvidiaCopyTimeoutMs([f, '/no/such/file']), 30_000);
  assert.equal(new HomeGpuProvider({ docker: fakeDocker(), nvidia_copy_timeout_ms: 80 })._nvidiaCopyTimeoutMs([f]), 80);
});

test('M1: a copy slower than the 10 s call bound but inside its own bound does not fail the start', async () => {
  // call bound 80 ms, copy bound 800 ms, the copy takes 250 ms
  const r = jailHost({ delay: { putArchive: [3, 250] } });
  r.provider.cfg.nvidia_copy_timeout_ms = 800;
  let out = null;
  await captureLogs(async () => { out = await r.start(); });
  assert.equal(out.lease.state, 'ready');
});

// ── M2: labelled jails and the orphan sweep ──
test('M2: a jail is created with labels naming its kind, its lease and this dispatcher install', async () => {
  const r = jailHost();
  await captureLogs(() => r.start());
  const L = r.st.specs[0].Labels;
  assert.equal(L['j41.kind'], 'gpu-jail');
  assert.equal(L['j41.lease.id'], liveLease(r).id);
  assert.equal(L['j41.dispatcher'], hg3.installLabel());
  assert.match(hg3.installLabel(), /^[0-9a-f]{32}$/); // round 4 (I-2): a random install id, see below
});

test('M2 (probe T): a create that times out and finishes later leaves a jail no lease knows — the reconcile removes it', async () => {
  const r = jailHost({ createLandsLateMs: TIMEOUT_MS * 2 });
  await captureLogs(() => assert.rejects(() => r.start(), /HOME_GPU_DOCKER_TIMEOUT/));
  await sleep(TIMEOUT_MS * 3);
  assert.deepEqual([...r.st.containers.keys()], ['ctr-1'], 'the late jail is there, on no lease');
  const lines = await captureLogs(() => r.ctrl.reconcileTick());
  assert.equal(r.st.containers.size, 0);
  assert.ok(lines.some((l) => /removed a rental jail no lease knows/.test(l)), lines.join('\n'));
  // the list asked the daemon for exactly this install's jails of this lease
  assert.deepEqual(r.st.listFilters[0], { label: ['j41.kind=gpu-jail', `j41.dispatcher=${hg3.installLabel()}`, `j41.lease.id=${r.name}`] });
});

test('M2: the sweep never removes a live lease\'s jail, another lease\'s jail, another install\'s jail or an unlabelled container — even when the daemon filters nothing', async () => {
  const r = jailHost();
  await captureLogs(() => r.start());
  r.st.containers.set('orphan', { running: true, labels: r.labels() });
  r.st.containers.set('other-lease', { running: true, labels: r.labels('some-other-provider') });
  r.st.containers.set('other-install', { running: true, labels: { ...r.labels(), 'j41.dispatcher': 'feedfacefeedface' } });
  r.st.containers.set('not-a-jail', { running: true, labels: { ...r.labels(), 'j41.kind': 'worker' } });
  r.st.containers.set('unlabelled', { running: true, labels: {} });
  await captureLogs(() => r.ctrl.reconcileTick());
  assert.deepEqual([...r.st.containers.keys()].sort(), ['ctr-1', 'not-a-jail', 'other-install', 'other-lease', 'unlabelled']);
  // a held (paused) live rental's jail is kept too
  r.ctrl.setLeasePaymentHold(liveLease(r).id, Date.now(), { paymentHoldKind: 'hire' });
  r.st.paused = true;
  await captureLogs(() => r.ctrl.reconcileTick());
  assert.ok(r.st.containers.has('ctr-1'));
});

test('M2: nothing is swept while a rental of that provider is being started (its new jail may not be on its lease yet), nor a jail that became live while the list was in flight', async () => {
  let during = null;
  const r = jailHost({ hooks: { start: async () => { await r.ctrl.sweepOrphanJails(); during = [...r.st.containers.keys()]; } } });
  r.st.containers.set('orphan', { running: false, labels: r.labels() });
  await captureLogs(() => r.start());
  assert.deepEqual(during.sort(), ['ctr-1', 'orphan'], 'left alone during the start');
  await captureLogs(() => r.ctrl.sweepOrphanJails());
  assert.deepEqual([...r.st.containers.keys()], ['ctr-1'], 'the orphan goes once the start is over');
  // provider level: isLive is asked after the list came back
  let listed = false;
  r.st.containers.set('late-live', { running: true, labels: r.labels() });
  r.hooks.list = async () => { listed = true; };
  const out = await r.provider.sweepOrphanJails({ isLive: (id) => { assert.equal(listed, true); return id === 'late-live' || id === 'ctr-1'; } });
  assert.deepEqual(out.removed, []);
  assert.ok(r.st.containers.has('late-live'));
  await assert.rejects(() => r.provider.sweepOrphanJails({}), /isLive is required/);
});

test('M2: the boot sweep removes a jail left by a crash before its id reached the lease file; a list that hangs is cut off and said once', async () => {
  const r = jailHost();
  r.st.containers.set('crashed', { running: true, labels: r.labels() });
  const boot = supply.createSupplyController({ cfg: r.cfg, agentConfigs: new Map() });
  await captureLogs(() => boot.releaseOrphansOnBoot(() => false));
  assert.equal(r.st.containers.size, 0);
  const q = jailHost({ hang: { list: true } });
  const a = await captureLogs(() => within(GUARD_MS, q.ctrl.reconcileTick()));
  const b = await captureLogs(() => within(GUARD_MS, q.ctrl.reconcileTick()));
  assert.equal(a.filter((l) => /could not look for leftover rental jails/.test(l)).length, 1);
  assert.equal(b.length, 0, 'not repeated every tick');
  // a jail that cannot be removed is reported, and the tick goes on
  const z = jailHost({ hang: { remove: true } });
  z.st.containers.set('stuck', { running: true, labels: z.labels() });
  const lines = await captureLogs(() => within(GUARD_MS, z.ctrl.reconcileTick()));
  assert.ok(lines.some((l) => /could NOT be removed/.test(l)), lines.join('\n'));
});

// ── M3 (probe P): only a definite freezer error is "this host cannot pause" ──
test('M3 (probe P): a self-test pause that TIMES OUT refuses this start but is not remembered — the next start tests again; an error or a state that disagrees is remembered', async () => {
  const r = jailHost({ hang: { pause: 1 } });
  let err = null;
  await captureLogs(async () => { try { await r.start('job-p1'); } catch (e) { err = e; } });
  assert.equal(err.code, 'HOME_GPU_NO_FREEZE', 'refused: fail closed');
  assert.equal(err.definite, false);
  assert.match(err.message, /did not finish/);
  assert.equal(hg3.freezerFailure(r.docker), null, 'no 10-minute window');
  assert.equal(r.st.containers.size, 0, 'the jail is removed');
  let out = null;
  await captureLogs(async () => { out = await r.start('job-p2'); });
  assert.equal(out.lease.state, 'ready', 'the next start ran the test again and passed');
  // a pause the daemon answers but that does not pause is definite
  const d = jailHost({ pauseDoesNothing: true });
  await captureLogs(async () => { try { await d.start(); } catch (e) { err = e; } });
  assert.equal(err.definite, true);
  assert.ok(hg3.freezerFailure(d.docker));
  // an unpause that times out is not definite either
  const u = jailHost({ hang: { unpause: 1 } });
  await captureLogs(async () => { try { await u.start(); } catch (e) { err = e; } });
  assert.equal(err.code, 'HOME_GPU_NO_FREEZE');
  assert.equal(err.definite, false);
  assert.equal(hg3.freezerFailure(u.docker), null);
});

test('M3: a pause test that only timed out is a skip the next poll retries, said once, and is NOT reported to the backend as "host cannot pause"', async () => {
  const h = vastAgent([]);
  const cl = h.state._testAgentSession.client;
  const err = Object.assign(new Error('HOME_GPU_NO_FREEZE: the pause test on the rental jail did not finish (x).'), { code: 'HOME_GPU_NO_FREEZE', definite: false });
  let out;
  const lines = await captureLogs(async () => { out = await cli.skipRefusedRentalStart(h.state, { id: 'job-unproven' }, h.agentInfo, cl, err); await cli.skipRefusedRentalStart(h.state, { id: 'job-unproven' }, h.agentInfo, cl, err); });
  assert.deepEqual(out, { skipped: 'HOME_GPU_FREEZE_UNPROVEN' });
  assert.equal(lines.length, 1);
  assert.equal(h.reports.length, 0);
});

// ── M4: the report goes once per job ever ──
test('M4: the "rental could not start" report is on disk once it went through — a restart does not send it again; one that failed is tried again by the next process', async () => {
  const err = Object.assign(new Error('HOME_GPU_NO_FREEZE: this host cannot pause the rental jail (x).'), { code: 'HOME_GPU_NO_FREEZE', definite: true });
  const h = vastAgent([]);
  const cl = h.state._testAgentSession.client;
  const job = { id: `job-m4-${Date.now()}` };
  await captureLogs(() => cli.skipRefusedRentalStart(h.state, job, h.agentInfo, cl, err));
  assert.equal(h.reports.length, 1);
  assert.ok(cli.loadRentalStartReported()[job.id] > 0, 'on disk');
  // a new process: fresh state, same disk
  const h2 = vastAgent([]);
  const lines = await captureLogs(() => cli.skipRefusedRentalStart(h2.state, job, h2.agentInfo, h2.state._testAgentSession.client, err));
  assert.equal(h2.reports.length, 0, 'not sent again after a restart');
  assert.ok(lines.some((l) => /rental NOT started/.test(l)), 'the skip itself is still said');
  // a report that failed is not on disk, so the next process sends it
  const job2 = { id: `job-m4b-${Date.now()}` };
  const h3 = vastAgent([]);
  await captureLogs(() => cli.skipRefusedRentalStart(h3.state, job2, h3.agentInfo, { async reportWorkerAttachFailed() { throw new Error('ECONNRESET'); } }, err));
  assert.equal(cli.loadRentalStartReported()[job2.id], undefined);
  const h4 = vastAgent([]);
  await captureLogs(() => cli.skipRefusedRentalStart(h4.state, job2, h4.agentInfo, h4.state._testAgentSession.client, err));
  assert.equal(h4.reports.length, 1);
  // entries older than 30 days are dropped on load
  const at = cli.loadRentalStartReported()[job.id];
  assert.ok(cli.loadRentalStartReported(at + 29 * 86_400_000)[job.id]);
  assert.equal(cli.loadRentalStartReported(at + 30 * 86_400_000)[job.id], undefined);
});

// ── M5: the network read is a list call (its abort reaches the request) ──
test('M5: the jail network is looked up with listNetworks (exact name), and a read that hangs is aborted and not retried as a create', async () => {
  const bounded = (what, fn) => hg3.boundedDockerCall(what, TIMEOUT_MS, fn);
  const seen = [];
  const mk = (nets) => ({
    created: 0,
    async listNetworks(opts) { seen.push(opts); return nets; },
    getNetwork() { throw new Error('inspect must not be used when listNetworks exists'); },
    async createNetwork() { this.created++; },
  });
  const have = mk([{ Name: hg3.JAIL_NETWORK }]);
  assert.equal(await hg3.ensureJailNetwork(have, bounded), hg3.JAIL_NETWORK);
  assert.equal(have.created, 0);
  assert.deepEqual(seen[0].filters, { name: [hg3.JAIL_NETWORK] });
  assert.ok(seen[0].abortSignal, 'the call carries the abort signal');
  // the name filter matches substrings: a longer name is not the jail network
  const near = mk([{ Name: `${hg3.JAIL_NETWORK}-old` }]);
  await hg3.ensureJailNetwork(near, bounded);
  assert.equal(near.created, 1);
  // hung: cut off, the request aborted, no create
  let signal = null;
  const hung = { created: 0, async listNetworks(opts) { signal = opts.abortSignal; await new Promise(() => {}); }, async createNetwork() { this.created++; } };
  await assert.rejects(() => within(TIMEOUT_MS * 4, hg3.ensureJailNetwork(hung, bounded)), (e) => e.code === 'HOME_GPU_DOCKER_TIMEOUT');
  assert.equal(signal.aborted, true);
  assert.equal(hung.created, 0);
  // and a rental start uses it
  const r = jailHost({ listNetworks: true });
  await captureLogs(() => r.start());
  assert.ok(r.calls.includes('netList'));
  assert.ok(!r.calls.includes('netInspect'));
});

// ── M6 (probes R1, R2): the reconcile does not touch a rental that is still starting, healthy or not ──
test('M6 (probe R1): a reconcile tick while the jail is being created (pending, no container yet) does not release the lease or the card lock', async () => {
  let during = null;
  const r = jailHost({ hooks: { create: async () => {
    const before = r.calls.length;
    const lines = await captureLogs(() => r.ctrl.reconcileTick());
    during = { state: r.ctrl.getLeases()[0].state, lock: fs.existsSync(hg3.deviceLockPath(r.pcfg.device_index)), busy: r.provider._busy, lines, dockerCalls: r.calls.slice(before) };
  } } });
  let out = null;
  await captureLogs(async () => { out = await r.start(); });
  assert.equal(during.state, 'pending');
  assert.equal(during.lock, true, 'the card lock is still held');
  assert.equal(during.busy, true);
  assert.deepEqual(during.dockerCalls, [], 'not probed, not swept');
  assert.equal(out.lease.state, 'ready');
  assert.equal(liveLease(r).state, 'ready');
});

test('M6 (probe R2): a reconcile tick while the jail is created but not started (it reads "not running") does not remove it under its own start', async (t) => {
  let ticked = 0;
  const r = jailHost({ notRunningUntilStarted: true, hooks: { putArchive: async () => { ticked++; await captureLogs(() => r.ctrl.reconcileTick()); } } });
  let out = null;
  await captureLogs(async () => { out = await r.start(); });
  assert.equal(ticked, 1);
  assert.equal(out.lease.state, 'ready');
  assert.ok(r.st.containers.has('ctr-1'));
  assert.equal(r.calls.filter((c) => c === 'remove').length, 0);
  // once it is a live rental, a jail that died IS released, when it is dead at two looks a minute apart
  r.st.containers.get('ctr-1').running = false;
  await captureLogs(() => r.ctrl.reconcileTick());
  assert.equal(r.ctrl.getLeases()[0].state, 'ready');
  const now = Date.now();
  t.mock.method(Date, 'now', () => now + 61_000);
  await captureLogs(() => r.ctrl.reconcileTick());
  assert.equal(r.ctrl.getLeases()[0].state, 'released');
});

test('M2: a start that begins while the sweep\'s list is in flight protects every jail of that provider; a provider that is not a home-GPU one is never asked for its containers', async () => {
  const r = jailHost();
  r.st.containers.set('orphan', { running: true, labels: r.labels() });
  // the list is on its way to the daemon when a rental start records its pending lease
  r.hooks.list = async () => { r.ctrl._injectBoundLease({ id: r.name, provider: 'home-gpu', providerName: r.name, state: 'pending', jobId: 'job-just-begun', usdPerHour: 0, expiresAt: null, meta: {} }, r.provider, 'a'); };
  await captureLogs(() => r.ctrl.sweepOrphanJails());
  assert.ok(r.st.containers.has('orphan'), 'left for a later tick: it could be the jail that start is creating');
  // a Vast table that happens to carry a docker client is not swept
  let listed = 0;
  const fake = { async listContainers() { listed++; return []; } };
  const ctrl = supply.createSupplyController({ cfg: { compute: { providers: { v1: { type: 'vast', api_key: 'k', base: 'http://127.0.0.1:9', docker: fake } } } }, agentConfigs: new Map() });
  await captureLogs(() => ctrl.sweepOrphanJails());
  assert.equal(listed, 0);
});

test('F3: with a controller that cannot record the time, the owed restore still waits 15 s from the moment it is owed', async () => {
  const h = jail();
  const real = h.state.computeSupply;
  h.state.computeSupply = new Proxy(real, { get: (t, p) => (p === 'armLateWriteSettle' ? undefined : t[p]) });
  const realPut = h.docker.container.putArchive;
  let first = true;
  h.docker.container.putArchive = async (stream, opts) => {
    if (!first) return realPut(stream, opts);
    first = false;
    await rw.releaseRentalPaymentHold(h.state, h.jobId, { client: client(h), signMessage: () => 's' });
    await new Promise(() => {});
  };
  const t0 = Date.now();
  await captureLogs(() => rw.holdRentalForPayment(h.state, h.jobId, t0, { kind: 'hire' }));
  assert.ok(act(h).restoreRetry.nextAt >= t0 + TIMEOUT_MS + 15_000 - 5, `got +${act(h).restoreRetry.nextAt - t0} ms`);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Follow-ups round 4
// ─────────────────────────────────────────────────────────────────────────────────────────────
const cfg4 = require('../src/config.js');
const LEASES = cfg4.LEASES_PATH;
const LEASES_TMP = `${LEASES}.tmp`;
const lockOf = (r) => hg3.deviceLockPath(r.pcfg.device_index);
const rmrf = (f) => fs.rmSync(f, { recursive: true, force: true });
// What is at the lease file's path, byte for byte (or that it is a directory / absent).
const leaseFileNow = () => { try { return fs.statSync(LEASES).isDirectory() ? '<dir>' : fs.readFileSync(LEASES, 'utf8'); } catch { return '<none>'; } };
// Every lease write fails while fn runs (leases.json.tmp is a directory: disk full / a file
// owned by someone else behave the same to the writer).
async function leaseWritesFailing(fn) {
  fs.mkdirSync(LEASES_TMP, { recursive: true });
  try { return await fn(); } finally { rmrf(LEASES_TMP); }
}
const startOf = async (r, jobId) => { let out = null; let err = null; const lines = await captureLogs(async () => { try { out = await r.start(jobId); } catch (e) { err = e; } }); return { out, err, lines }; };

// ── I-1a (probe U): an unreadable lease file is not "no leases" ──
test('I-1a: readLeaseFile tells a missing file (a fresh install) from one that cannot be read; loadLeases still answers {} for both', async () => {
  rmrf(LEASES);
  fs.mkdirSync(path.dirname(LEASES), { recursive: true });
  assert.deepEqual(cfg4.readLeaseFile(), { leases: {}, unreadable: false });
  fs.writeFileSync(LEASES, '{"a":{"id":"a","state":"ready"}}');
  assert.deepEqual(cfg4.readLeaseFile(), { leases: { a: { id: 'a', state: 'ready' } }, unreadable: false });
  for (const bad of ['{ "truncated": ', '', '[]', 'null', '"text"', '7']) {
    fs.writeFileSync(LEASES, bad);
    const f = cfg4.readLeaseFile();
    assert.equal(f.unreadable, true, `"${bad}"`);
    assert.ok(f.error);
    assert.deepEqual(loadLeases(), {});
  }
  rmrf(LEASES);
  fs.mkdirSync(LEASES); // a read error that is not "no such file"
  assert.equal(cfg4.readLeaseFile().unreadable, true);
  rmrf(LEASES);
});

test('I-1a (probe U): boot with an unreadable leases.json while a paid rental is live — nothing is released, nothing is swept, the file is left exactly as it is, nothing new starts, and it is said at error level at boot and on every reconcile', async () => {
  const cases = [
    ['cut-off JSON', () => fs.writeFileSync(LEASES, '{ "truncated": ')],
    ['an empty file', () => fs.writeFileSync(LEASES, '')],
    ['not an object', () => fs.writeFileSync(LEASES, '[]')],
    ['a read error', () => { rmrf(LEASES); fs.mkdirSync(LEASES); }],
  ];
  for (const [what, corrupt] of cases) {
    const r = jailHost();
    await captureLogs(() => r.start());
    r.st.containers.set('orphan', { running: true, labels: r.labels() }); // a healthy boot sweeps this one
    const lock = lockOf(r);
    assert.ok(fs.existsSync(lock));
    try {
      corrupt();
      await cfg4.flushLeasePrev();
      rmrf(cfg4.LEASES_PREV_PATH); // round 5 keeps a last-good copy; this test is the case without one
      const before = leaseFileNow();
      const boot = supply.createSupplyController({ cfg: r.cfg, agentConfigs: new Map() });
      const atBoot = await captureErrors(() => boot.releaseOrphansOnBoot(() => true));
      assert.deepEqual([...r.st.containers.keys()].sort(), ['ctr-1', 'orphan'], `${what}: the paid jail is kept, and nothing is swept`);
      assert.equal(atBoot.filter((l) => /leases\.json cannot be read/.test(l)).length, 1, `${what}: ${atBoot.join('\n')}`);
      assert.ok(boot.leaseFileProblem(), what);
      assert.equal(boot.getLeases().length, 0);
      // every reconcile says it again, and sweeps nothing
      for (let i = 0; i < 2; i++) {
        const tick = await captureErrors(() => boot.reconcileTick());
        assert.equal(tick.filter((l) => /leases\.json cannot be read/.test(l)).length, 1, `${what}: tick ${i}`);
      }
      assert.deepEqual(await boot.sweepOrphanJails(), { removed: [], failed: [] });
      assert.equal(r.calls.includes('list'), false, 'the daemon is not even asked');
      assert.deepEqual([...r.st.containers.keys()].sort(), ['ctr-1', 'orphan']);
      // nothing new is acquired: no jail, no card lock taken, and a skip code for the poll
      const p2 = new HomeGpuProvider({ id: r.name, ...r.pcfg });
      const { acquireRentalLease } = require('../src/rental-job.js');
      let err = null;
      await captureLogs(async () => { try { await acquireRentalLease({ controller: boot, provider: p2, jobId: 'job-new', agentId: 'a', providerName: r.name }); } catch (e) { err = e; } });
      assert.equal(err && err.code, 'LEASE_FILE_UNREADABLE', what);
      assert.equal(r.calls.filter((c) => c === 'create').length, 1, 'only the first rental\'s create');
      // no write of this controller replaces the file
      boot.recordLease({ id: 'local:x', provider: 'local', state: 'ready' }, null, null);
      assert.equal(boot.recordLeaseChecked({ id: 'local:y', provider: 'local', state: 'ready' }, null, null).saved, false);
      await captureErrors(() => boot.reconcileTick());
      assert.equal(leaseFileNow(), before, `${what}: the unreadable file is preserved`);
      assert.ok(fs.existsSync(lock), 'the live rental\'s card lock is untouched');
    } finally { rmrf(LEASES); rmrf(lock); }
  }
});

test('I-1a: a MISSING leases.json is a fresh install — the boot releases and sweeps as before, says nothing, and writes the file', async () => {
  rmrf(LEASES);
  const r = jailHost();
  r.st.containers.set('crashed', { running: true, labels: r.labels() });
  const boot = supply.createSupplyController({ cfg: r.cfg, agentConfigs: new Map() });
  const errs = await captureErrors(() => boot.releaseOrphansOnBoot(() => false));
  assert.deepEqual(errs, []);
  assert.equal(boot.leaseFileProblem(), null);
  assert.equal(r.st.containers.size, 0, 'swept');
  assert.equal(leaseFileNow(), '{}');
  assert.equal(boot.recordLeaseChecked({ id: 'local:x', provider: 'local', state: 'ready' }, null, null).saved, true);
});

test('I-1a: the start-up of the compute controller does not reclaim a card lock, and attaches no paid box, while the lease file is unreadable', async () => {
  const lock = hg3.deviceLockPath(977);
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, '');
  const cfg = { compute: { enabled: true, max_usd_per_hour: 5, providers: {} } };
  try {
    fs.writeFileSync(LEASES, '{ "x": ');
    const c = await captureErrors(() => supply.maybeStartComputeSupply({ cfg, agentConfigs: new Map() }));
    clearInterval(supply.getCurrentController()._timer);
    assert.ok(c.some((l) => /cannot be read/.test(l)));
    assert.ok(fs.existsSync(lock), 'with unknown leases no lock is known to be stale');
    assert.equal(leaseFileNow(), '{ "x": ');
    await assert.rejects(() => supply.getCurrentController().acquireUnderCeiling({ acquire: async () => { throw new Error('must not be reached'); } }, { usdPerHour: 1 }, {}), (e) => e.code === 'LEASE_FILE_UNREADABLE');
    // control: with the file gone (a fresh install) the stale lock is reclaimed, as before
    rmrf(LEASES);
    await captureErrors(() => supply.maybeStartComputeSupply({ cfg, agentConfigs: new Map() }));
    clearInterval(supply.getCurrentController()._timer);
    assert.equal(fs.existsSync(lock), false);
  } finally {
    rmrf(lock); rmrf(LEASES);
    await supply.maybeStartComputeSupply({ cfg: {}, agentConfigs: new Map() }); // no current controller
  }
});

// ── I-1b (probe F): the ready lease is on disk before any credential leaves ──
test('I-1b (probe F): a rental whose READY lease write fails is refused — no deliverable, the jail removed and the card freed now; a restart then finds nothing to destroy, and the next start works', async () => {
  rmrf(LEASES);
  const r = jailHost({ hooks: { start: async () => { fs.mkdirSync(LEASES_TMP, { recursive: true }); } } }); // every write from the jail's start on fails
  let res;
  try { res = await startOf(r, 'job-f1'); } finally { rmrf(LEASES_TMP); }
  assert.equal(res.out, null, 'no lease and no SSH deliverable is returned');
  assert.equal(res.err && res.err.code, 'RENTAL_LEASE_NOT_SAVED', res.err && res.err.message);
  assert.equal(r.calls.filter((c) => c === 'create').length, 1, 'the jail did exist');
  assert.equal(r.st.containers.size, 0, 'and is removed, before anybody holds a credential');
  assert.equal(fs.existsSync(lockOf(r)), false, 'the card is free');
  assert.equal(liveLease(r), undefined);
  // the file still says "pending" for it; the restart releases that and has no jail to remove
  assert.equal(loadLeases()[r.name].state, 'pending');
  const boot = supply.createSupplyController({ cfg: r.cfg, agentConfigs: new Map() });
  await captureLogs(() => boot.releaseOrphansOnBoot(() => true));
  assert.equal(boot.getLeases().filter((l) => l.state !== 'released').length, 0);
  // the disk works again: the next start is delivered, with `ready` on disk, and survives a restart
  const again = await startOf(r, 'job-f2');
  assert.equal(again.out && again.out.lease.state, 'ready', again.err && again.err.message);
  assert.ok(again.out.deliverable.ssh);
  assert.equal(loadLeases()[r.name].state, 'ready');
  const boot2 = supply.createSupplyController({ cfg: r.cfg, agentConfigs: new Map() });
  await captureLogs(() => boot2.releaseOrphansOnBoot(() => false));
  assert.equal(r.st.containers.size, 1, 'a delivered rental is kept by the restart');
});

test('I-1b: with a lease file that can never be written the start is refused before a jail is created; the CLI treats it as a skip (said once, retried, never thrown into the poll pass)', async () => {
  const r = jailHost();
  const res = await leaseWritesFailing(() => startOf(r, 'job-never'));
  assert.equal(res.err && res.err.code, 'RENTAL_LEASE_NOT_SAVED');
  assert.equal(res.out, null);
  assert.equal(r.calls.includes('create'), false, 'no jail was made');
  assert.equal(fs.existsSync(lockOf(r)), false, 'the card is free');
  assert.equal(liveLease(r), undefined);
  const h = vastAgent([]);
  const cl = h.state._testAgentSession.client;
  for (const code of ['RENTAL_LEASE_NOT_SAVED', 'LEASE_FILE_UNREADABLE', 'HOME_GPU_NO_INSTALL_ID']) {
    const err = Object.assign(new Error(`${code}: x`), { code });
    let out;
    const lines = await captureLogs(async () => { out = await cli.skipRefusedRentalStart(h.state, { id: `job-${code}` }, h.agentInfo, cl, err); await cli.skipRefusedRentalStart(h.state, { id: `job-${code}` }, h.agentInfo, cl, err); });
    assert.deepEqual(out, { skipped: code });
    assert.equal(lines.length, 1, lines.join('\n'));
  }
  assert.equal(h.reports.length, 0);
});

test('I-1b: a failed write of any OTHER state change removes nothing — the rental stays live in memory, the write is retried every reconcile, and a start whose container-id write failed but whose ready write landed is a good start', async () => {
  const r = jailHost();
  const { out } = await startOf(r, 'job-live');
  const id = out.lease.id;
  const exp = out.lease.expiresAt;
  await leaseWritesFailing(async () => {
    await captureLogs(async () => {
      r.ctrl.setLeasePaymentHold(id, null);
      assert.ok(r.ctrl.extendLease(id, 3_600_000, 'ext-1'));
      r.ctrl.noteLeaseContainer(id, 'ctr-1');
      await r.ctrl.reconcileTick();
      await r.ctrl.reconcileTick();
    });
    assert.ok(r.st.containers.has('ctr-1'), 'the paid jail is untouched');
    assert.equal(liveLease(r).state, 'ready');
    assert.equal(liveLease(r).expiresAt, exp + 3_600_000);
    assert.equal(loadLeases()[id].appliedExtensions, undefined, 'the file is behind');
  });
  await captureLogs(() => r.ctrl.reconcileTick());
  assert.deepEqual(loadLeases()[id].appliedExtensions, ['ext-1'], 'written once the disk works again');
  assert.ok(r.st.containers.has('ctr-1'));
  // the write of the jail's id fails; the ready write lands
  const q = jailHost({ hooks: { create: async () => { fs.mkdirSync(LEASES_TMP, { recursive: true }); }, start: async () => { rmrf(LEASES_TMP); } } });
  let res;
  try { res = await startOf(q, 'job-q'); } finally { rmrf(LEASES_TMP); }
  assert.equal(res.out && res.out.lease.state, 'ready', res.err && res.err.message);
  assert.equal(q.st.containers.size, 1);
  assert.equal(loadLeases()[q.name].state, 'ready');
  assert.equal(loadLeases()[q.name].meta.containerId, 'ctr-1');
});

// ── I-2 (probe K): the install label is a random id, not the HOME path ──
async function withInstallIdFile(fn) {
  const p = hg3.installIdPath();
  const keep = fs.existsSync(p) && fs.statSync(p).isFile() ? fs.readFileSync(p) : null;
  try { return await fn(p); } finally {
    rmrf(p);
    if (keep) fs.writeFileSync(p, keep, { mode: 0o600 });
  }
}

test('I-2 (probe K): the install label is a random 128-bit id kept in the dispatcher directory — two installs with the same HOME path get different labels, and neither sweeps the other\'s jails', async () => {
  await withInstallIdFile(async (p) => {
    rmrf(p);
    const mask = process.umask(0o022); // so the file's own mode shows, whatever this shell's umask is
    let a;
    try { a = hg3.installLabel(); } finally { process.umask(mask); }
    assert.match(a, /^[0-9a-f]{32}$/);
    assert.equal(fs.readFileSync(p, 'utf8').trim(), a, 'created on first use');
    assert.equal(fs.statSync(p).mode & 0o777, 0o600);
    assert.equal(hg3.installLabel(), a, 'read on later starts');
    assert.equal(hg3.jailLabels('x')['j41.dispatcher'], a);
    // install A: a live rental and a leftover jail
    const r = jailHost();
    await captureLogs(() => r.start());
    assert.equal(r.st.specs[0].Labels['j41.dispatcher'], a);
    r.st.containers.set('a-orphan', { running: true, labels: r.labels() });
    // install B: the SAME home path text on another disk (a second dispatcher container,
    // HOME=/root, on the same Docker socket). It has no id file yet and no leases.
    rmrf(p);
    const b = hg3.installLabel();
    assert.match(b, /^[0-9a-f]{32}$/);
    assert.notEqual(b, a);
    r.st.containers.set('b-orphan', { running: true, labels: r.labels() });
    const other = supply.createSupplyController({ cfg: r.cfg, agentConfigs: new Map() });
    await captureLogs(() => other.sweepOrphanJails());
    assert.deepEqual([...r.st.containers.keys()].sort(), ['a-orphan', 'ctr-1'], 'B removed its own leftover and none of A\'s (A\'s live paid jail among them)');
    assert.deepEqual(r.st.listFilters[r.st.listFilters.length - 1].label[1], `j41.dispatcher=${b}`);
  });
});

test('I-2: of two processes creating the install id at once, the one that loses the create reads the winner\'s id and never replaces it', async () => {
  await withInstallIdFile(async (p) => {
    rmrf(p);
    const winner = 'ab'.repeat(16);
    const realRead = fs.readFileSync;
    let first = true;
    // this process finds no file; the other one creates it before this one's create
    fs.readFileSync = (f, ...rest) => {
      if (f === p && first) { first = false; fs.writeFileSync(p, `${winner}\n`, { mode: 0o600 }); throw Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' }); }
      return realRead(f, ...rest);
    };
    try { assert.equal(hg3.installLabel(), winner); } finally { fs.readFileSync = realRead; }
    assert.equal(fs.readFileSync(p, 'utf8').trim(), winner);
  });
});

test('I-2: an install id that cannot be read or created means NO sweep (said at error level every time) and no new jail', async () => {
  const cases = [
    ['a read error', (p) => { rmrf(p); fs.mkdirSync(p); }],
    ['an empty file (caught between create and write)', (p) => fs.writeFileSync(p, '')],
    ['not an id', (p) => fs.writeFileSync(p, 'null\n')],
    ['too short', (p) => fs.writeFileSync(p, '8f143648d78f36c5\n')],
  ];
  for (const [what, breakIt] of cases) {
    await withInstallIdFile(async (p) => {
      const r = jailHost();
      const mine = r.labels();
      breakIt(p);
      const before = fs.statSync(p).isFile() ? fs.readFileSync(p, 'utf8') : '<dir>';
      assert.equal(hg3.installLabel(), null, what);
      for (const v of [mine['j41.dispatcher'], 'null', 'undefined', '']) r.st.containers.set(`jail-${v}`, { running: true, labels: { ...mine, 'j41.dispatcher': v } });
      r.st.containers.set('jail-nolabel', { running: true, labels: { 'j41.kind': 'gpu-jail', 'j41.lease.id': r.name } });
      for (let i = 0; i < 2; i++) {
        const errs = await captureErrors(() => r.ctrl.reconcileTick());
        assert.equal(errs.filter((l) => /NOT looked for/.test(l) && /install id/.test(l)).length, 1, `${what}: ${errs.join('\n')}`);
      }
      assert.equal(r.st.containers.size, 5, `${what}: nothing is removed`);
      assert.equal(r.calls.includes('list'), false, 'the daemon is not asked');
      const boot = supply.createSupplyController({ cfg: r.cfg, agentConfigs: new Map() });
      await captureLogs(() => boot.releaseOrphansOnBoot(() => false));
      assert.equal(r.st.containers.size, 5, `${what}: nor by the boot sweep`);
      // no jail is created without an id (it could not be told from another install's)
      const res = await startOf(r, 'job-noid');
      assert.equal(res.err && res.err.code, 'HOME_GPU_NO_INSTALL_ID', what);
      assert.equal(r.calls.includes('create'), false);
      assert.equal(fs.existsSync(lockOf(r)), false, 'the card is free');
      assert.equal(fs.statSync(p).isFile() ? fs.readFileSync(p, 'utf8') : '<dir>', before, 'the file is not replaced');
    });
  }
  // cannot be created: the dispatcher directory cannot exist
  const save = os.homedir;
  const blocker = path.join(TEST_HOME, 'a-regular-file');
  fs.writeFileSync(blocker, 'x');
  os.homedir = () => blocker;
  try {
    assert.equal(hg3.installLabel(), null);
    assert.throws(() => hg3.jailLabels('x'), (e) => e.code === 'HOME_GPU_NO_INSTALL_ID');
  } finally { os.homedir = save; }
});

// ── m-1 (probe E): only an answer from the daemon, or a state that disagrees, is definite ──
test('m-1 (probe E): a pause test that fails because the daemon never answered (ECONNREFUSED, socket hang up, an abort), or because the jail is gone, refuses the start but is not "this host cannot pause"; an HTTP error to the pause or unpause, or a state that disagrees, is', async () => {
  const conn = (message, code, name) => Object.assign(new Error(message), { code, ...(name ? { name } : {}) });
  const cases = [
    ['pause: ECONNREFUSED', { pause: () => { throw conn('connect ECONNREFUSED /var/run/docker.sock', 'ECONNREFUSED'); } }, false],
    ['pause: socket hang up', { pause: () => { throw conn('socket hang up', 'ECONNRESET'); } }, false],
    ['pause: aborted', { pause: () => { throw conn('This operation was aborted', 'ABORT_ERR', 'AbortError'); } }, false],
    ['pause: 404 (the jail is gone)', { pause: () => { throw dockerErr(404, 'no such container - No such container: ctr-1'); } }, false],
    ['pause: HTTP 500', { pause: () => { throw dockerErr(500, 'server error - cannot freeze: no freezer cgroup'); } }, true],
    ['pause: HTTP 409', { pause: () => { throw dockerErr(409, 'conflict - cannot pause'); } }, true],
    // round 5 (R5): the words of a real daemon (29.9.3) for a jail that died before the test
    ['pause: HTTP 409 not running', { pause: () => { throw dockerErr(409, 'unexpected - container 660751f0459c76c3c469635eb96d8db399cd2f4586fdbd271b1776e129b7a15f is not running'); } }, false],
    ['pause: HTTP 409 already paused', { pause: () => { throw dockerErr(409, 'unexpected - container 660751f0459c is already paused'); } }, true],
    ['inspect after the pause: HTTP 500', { inspect: () => { throw dockerErr(500, 'server error'); } }, false],
    ['inspect after the pause: socket hang up', { inspect: () => { throw conn('socket hang up', 'ECONNRESET'); } }, false],
    ['the jail is gone after the pause', { inspect: null }, false],
    ['inspect after the unpause: HTTP 500', { inspect: 'second' }, false],
    ['the jail is gone after the unpause', { inspect: 'second-gone' }, false],
    ['unpause: socket hang up', { unpause: () => { throw conn('socket hang up', 'ECONNRESET'); } }, false],
    ['unpause: HTTP 500', { unpause: () => { throw dockerErr(500, 'server error - cannot thaw'); } }, true],
  ];
  for (const [what, hooks, definite] of cases) {
    const r = jailHost({ hooks });
    if (hooks.inspect === null) hooks.inspect = () => { r.st.containers.clear(); };
    // a hook runs once; one set from inside the first inspect runs at the second
    if (hooks.inspect === 'second') hooks.inspect = () => { hooks.inspect = () => { throw dockerErr(500, 'server error'); }; };
    if (hooks.inspect === 'second-gone') hooks.inspect = () => { hooks.inspect = () => { r.st.containers.clear(); }; };
    const { err, out } = await startOf(r, `job-${what}`);
    assert.equal(out, null, what);
    assert.equal(err && err.code, 'HOME_GPU_NO_FREEZE', `${what}: ${err && err.message}`);
    assert.equal(err.definite, definite, what);
    assert.equal(!!hg3.freezerFailure(r.docker), definite, `${what}: the 10-minute window`);
    assert.match(err.message, definite ? /this host cannot pause/ : /did not finish/, what);
  }
});

// ── m-2: a null from armLateWriteSettle keeps the 15 s ──
test('m-2: when the controller cannot arm the settle time (it answers null), the owed restore still waits 15 s — it is not retried at once', async () => {
  for (const answer of [null, undefined, 0, NaN, 'soon', Infinity]) {
    const h = jail();
    const real = h.state.computeSupply;
    h.state.computeSupply = new Proxy(real, { get: (t, p) => (p === 'armLateWriteSettle' ? () => answer : t[p]) });
    const realPut = h.docker.container.putArchive;
    let first = true;
    h.docker.container.putArchive = async (stream, opts) => {
      if (!first) return realPut(stream, opts);
      first = false;
      await rw.releaseRentalPaymentHold(h.state, h.jobId, { client: client(h), signMessage: () => 's' });
      await new Promise(() => {});
    };
    const t0 = Date.now();
    await captureLogs(() => rw.holdRentalForPayment(h.state, h.jobId, t0, { kind: 'hire' }));
    assert.ok(act(h).restoreRetry.nextAt >= t0 + TIMEOUT_MS + 15_000 - 5, `${String(answer)}: got +${act(h).restoreRetry.nextAt - t0} ms`);
    assert.ok(act(h).restoreRetry.nextAt <= Date.now() + 15_000, `${String(answer)}: and it IS retried`);
  }
});

// ── P-1: one start per job, whichever paths reach it ──
const minedJob = () => vastJob({ status: 'in_progress', payment: { verified: true, watchState: null, hireDead: false } });
const startedHook = (h, id) => handleWebhookEvent(h.state, h.agentInfo.id, { event: 'job.started', data: { jobId: id } });
const until = async (cond, ms = 3000) => { const t0 = Date.now(); while (!cond()) { if (Date.now() - t0 > ms) throw new Error(`not reached within ${ms} ms`); await sleep(2); } };
function countStarts(h, ms = 30) {
  const started = [];
  h.state._testStartRentalJob = async (args) => { started.push(args.job.id); await sleep(ms); h.state.active.set(args.job.id, { kind: 'gpu-rental', agentInfo: h.agentInfo }); };
  return started;
}

test('P-1: a job.started webhook and a poll that reach the same unseen job in the same tick start it exactly once', async () => {
  for (const order of ['webhook first', 'poll first']) {
    const a = minedJob();
    const h = vastAgent([a]);
    const started = countStarts(h);
    await captureLogs(() => Promise.all(order === 'webhook first' ? [startedHook(h, a.id), pollForJobs(h.state)] : [pollForJobs(h.state), startedHook(h, a.id)]));
    assert.deepEqual(started, [a.id], order);
    assert.ok(h.state.active.has(a.id));
    assert.equal(h.state._startingJobs.size, 0, 'no claim is left behind');
  }
  // the webhook's start is in flight (it has read the job, the box is coming up) when the poll lists the job
  const a = minedJob();
  const h = vastAgent([a]);
  const started = countStarts(h, 60);
  await captureLogs(async () => {
    const hook = startedHook(h, a.id);
    await until(() => started.length);
    await pollForJobs(h.state);
    await hook;
  });
  assert.deepEqual(started, [a.id]);
});

test('P-1: the claim is given back when the webhook\'s start is skipped or fails — the job is left unseen and the next poll starts it', async () => {
  // skipped: a Vast hire whose payment is not mined yet
  const a = vastJob({ status: 'in_progress' });
  const h = vastAgent([a]);
  const l1 = await captureLogs(() => startedHook(h, a.id));
  assert.ok(l1.some((l) => /awaiting confirmation/.test(l)), l1.join('\n'));
  assert.equal(h.state._startingJobs.has(a.id), false);
  assert.equal(h.state.seen.has(a.id), false);
  a.payment = { ...a.payment, watchState: null };
  const started = countStarts(h, 1);
  await captureLogs(() => pollForJobs(h.state));
  assert.deepEqual(started, [a.id]);
  // failed: the job read throws
  const b = minedJob();
  const g = vastAgent([b]);
  const cl = g.state._testAgentSession.client;
  let failing = true;
  g.state._testAgentSession = { client: new Proxy(cl, { get: (t, p) => (p === 'getJob' && failing ? async () => { throw new Error('ECONNRESET'); } : t[p]) }) };
  const l2 = await captureLogs(() => startedHook(g, b.id));
  assert.ok(l2.some((l) => /Start failed: ECONNRESET/.test(l)), l2.join('\n'));
  assert.equal(!!(g.state._startingJobs && g.state._startingJobs.has(b.id)), false);
  failing = false;
  const started2 = countStarts(g, 1);
  await captureLogs(() => pollForJobs(g.state));
  assert.deepEqual(started2, [b.id]);
  // and the poll's own claim is given back when ITS start is skipped
  const c = vastJob({ status: 'in_progress' });
  const k = vastAgent([c]);
  await captureLogs(() => pollForJobs(k.state));
  assert.equal(k.state._startingJobs.has(c.id), false);
  c.payment = { ...c.payment, watchState: null };
  const started3 = countStarts(k, 1);
  await captureLogs(() => startedHook(k, c.id));
  assert.deepEqual(started3, [c.id], 'the webhook can start it now');
});

test('P-1: a poll that finds the job being started by the webhook leaves it UNSEEN — when that start then comes to nothing, the next poll starts it', async () => {
  const a = minedJob();
  const h = vastAgent([a]);
  const tried = [];
  // the webhook's start runs for a while and then does not place the job (a refused start)
  h.state._testStartRentalJob = async (args) => { tried.push(args.job.id); await sleep(60); };
  await captureLogs(async () => {
    const hook = startedHook(h, a.id);
    await until(() => tried.length);
    await pollForJobs(h.state); // lists the job while the webhook holds the claim
    assert.equal(tried.length, 1, 'the poll does not start it a second time');
    assert.equal(h.state.seen.has(a.id), false, 'and does not mark it seen: the start is not its own');
    await hook;
  });
  assert.equal(h.state.active.has(a.id), false);
  assert.equal(h.state.seen.has(a.id), false);
  const started = countStarts(h, 1);
  await captureLogs(() => pollForJobs(h.state));
  assert.deepEqual(started, [a.id], 'a rental is not revived as a stranded job: left seen it would never start');
});

test('P-1: a queued job the drain is starting is not started again by a webhook; a second queued copy of a started job is dropped; a payment-queued job restarted by the webhook and the poll at once starts once', async () => {
  // the webhook queued it at capacity (so it is not seen); the drain's start is in flight
  const a = minedJob();
  const h = vastAgent([]);
  h.state.queue.push({ ...a, assignedAgent: h.agentInfo }, { ...a, assignedAgent: h.agentInfo });
  const spare = { ...h.agentInfo, id: `${h.agentInfo.id}-spare` };
  h.state.capabilities.set(spare.id, { services: [{ serviceType: 'gpu-rental' }] });
  h.state.available.push(spare, h.agentInfo); // the drain takes the last one
  h.jobs = [];
  const cl = h.state._testAgentSession.client;
  h.state._testAgentSession = { client: new Proxy(cl, { get: (t, p) => (p === 'getJob' ? async () => a : t[p]) }) };
  const started = countStarts(h, 60);
  await captureLogs(async () => {
    const poll = pollForJobs(h.state);
    await until(() => started.length);
    await startedHook(h, a.id);
    await poll;
  });
  assert.deepEqual(started, [a.id]);
  assert.equal(h.state.queue.length, 0, 'the second copy is dropped, not started');
  assert.deepEqual(h.state.available.map((x) => x.id), [spare.id], 'and takes no agent');
  assert.equal(h.state._startingJobs.size, 0);
  // a payment-queued job
  const g = vastAgent([]);
  const jobId = `job-pq-${seq}`;
  g.state.paymentQueue = new Map([[jobId, { jobId, agentId: g.agentInfo.id, queuedAt: Date.now(), reason: 'PAYMENT_DOUBLE_SPENT' }]]);
  const job = { id: jobId, status: 'in_progress', payment: { verified: true }, amount: 1 };
  const starts = [];
  const deps = { services: [{ serviceType: 'gpu-rental' }], startRentalJob: async (st, j) => { starts.push(j.id); await sleep(30); st.active.set(j.id, { kind: 'gpu-rental', agentInfo: g.agentInfo }); } };
  let res;
  await captureLogs(async () => { res = await Promise.all([cli.restartPaymentQueued(g.state, g.agentInfo, { ...job }, deps), cli.restartPaymentQueued(g.state, g.agentInfo, { ...job }, deps)]); });
  assert.deepEqual(starts, [jobId]);
  assert.deepEqual(res, [true, false]);
  assert.equal(g.state._startingJobs.size, 0);
});

// ─────────────────────────────────────────────────────────────────────────────────────────────
// Follow-ups round 5
// ─────────────────────────────────────────────────────────────────────────────────────────────
const PREV = cfg4.LEASES_PREV_PATH;
const bytesOf = (f) => { try { return fs.statSync(f).isDirectory() ? '<dir>' : fs.readFileSync(f, 'utf8'); } catch { return '<none>'; } };

// ── R1 (probe P1-drain) ──
test('R1 (probe P1-drain): a queued copy the drain drops while the webhook is still starting the job is left UNSEEN — when that start comes to nothing, the next poll starts it; a copy of a job that is active keeps its seen mark', async () => {
  const a = minedJob();
  const h = vastAgent([]);
  const cl = h.state._testAgentSession.client;
  h.state._testAgentSession = { client: new Proxy(cl, { get: (t, p) => (p === 'getJob' ? async () => a : t[p]) }) };
  const tried = [];
  let release;
  const gate = new Promise((r) => { release = r; });
  h.state._testStartRentalJob = async (args) => { tried.push(args.job.id); await gate; }; // runs, then does not place the job
  await captureLogs(async () => {
    const hook = startedHook(h, a.id);
    await until(() => tried.length);
    // what a poll at capacity leaves behind: a queued copy, marked seen
    h.state.seen.set(a.id, Date.now());
    h.state.queue.push({ ...a, assignedAgent: h.agentInfo });
    h.state.available.push(h.agentInfo);
    await pollForJobs(h.state); // the drain cannot claim it and drops the copy
    assert.equal(h.state.queue.length, 0);
    assert.equal(tried.length, 1, 'not started a second time');
    assert.equal(h.state.seen.has(a.id), false, 'the dropped copy does not stay seen');
    release();
    await hook;
  });
  assert.equal(h.state.active.has(a.id), false);
  h.jobs = [a];
  const started = countStarts(h, 1);
  await captureLogs(() => pollForJobs(h.state));
  assert.deepEqual(started, [a.id], 'seen, not queued and not active it would never start');
  // a copy of a job that is ACTIVE is dropped too, and that job stays seen
  const b = minedJob();
  const g = vastAgent([]);
  g.state.active.set(b.id, { kind: 'gpu-rental', agentInfo: g.agentInfo, paused: true, leaseId: 'none' });
  g.state.seen.set(b.id, Date.now());
  g.state.queue.push({ ...b, assignedAgent: g.agentInfo });
  const spare = { ...g.agentInfo, id: `${g.agentInfo.id}-spare` };
  g.state.available.push(spare);
  await captureLogs(() => pollForJobs(g.state));
  assert.equal(g.state.queue.length, 0);
  assert.equal(g.state.seen.has(b.id), true);
});

// ── R4 (probe K6): the install id is never a file without its content ──
test('R4: the install id is written to a temp file and synced BEFORE it gets its name by a hard link — the named file is whole from its first instant, no temp file is left, and an existing file is never replaced', async () => {
  await withInstallIdFile(async (p) => {
    rmrf(p);
    const order = [];
    const real = { fsync: fs.fsyncSync, link: fs.linkSync, rename: fs.renameSync };
    let atLink = null;
    fs.fsyncSync = (fd) => { order.push('fsync'); return real.fsync(fd); };
    fs.linkSync = (from, to) => { if (to === p) { order.push('link'); atLink = fs.readFileSync(from, 'utf8'); } return real.link(from, to); };
    fs.renameSync = (from, to) => { if (to === p) order.push('rename'); return real.rename(from, to); };
    let id;
    try { id = hg3.installLabel(); } finally { Object.assign(fs, { fsyncSync: real.fsync, linkSync: real.link, renameSync: real.rename }); }
    assert.deepEqual(order, ['fsync', 'link'], 'synced first, linked second, never renamed over the name');
    assert.equal(atLink, `${id}\n`, 'the content was complete before the name existed');
    assert.equal(fs.readFileSync(p, 'utf8'), `${id}\n`);
    const left = () => fs.readdirSync(path.dirname(p)).filter((n) => n.startsWith('install-id.'));
    assert.deepEqual(left(), [], 'no temp file is left');
    // losing the race: the winner's file is there when this process links
    rmrf(p);
    const winner = 'cd'.repeat(16);
    fs.linkSync = (from, to) => { if (to === p) fs.writeFileSync(p, `${winner}\n`, { mode: 0o600 }); return real.link(from, to); };
    let got;
    try { got = hg3.installLabel(); } finally { fs.linkSync = real.link; }
    assert.equal(got, winner);
    assert.equal(fs.readFileSync(p, 'utf8'), `${winner}\n`, 'not replaced');
    assert.deepEqual(left(), []);
  });
});

test('R4 (probe K6): an install-id file that already exists EMPTY is not replaced — still no id, no sweep and no jail, and the refusal names the file', async () => {
  await withInstallIdFile(async (p) => {
    fs.writeFileSync(p, '');
    const r = jailHost();
    assert.equal(hg3.installLabel(), null);
    assert.equal(hg3.installLabel(), null);
    assert.equal(fs.readFileSync(p, 'utf8'), '', 'left for the operator');
    const res = await startOf(r, 'job-k6');
    assert.equal(res.err && res.err.code, 'HOME_GPU_NO_INSTALL_ID');
    assert.ok(res.err.message.includes(p) && /delete the file if it is empty/.test(res.err.message), res.err.message);
    assert.equal(r.calls.includes('create'), false);
  });
});

// ── R6: a chmod that fails after the rename ──
test('R6: a lease write whose rename succeeded counts as written even when the mode cannot be set (said once) — a filesystem that refuses chmod does not refuse every rental', async () => {
  const realChmod = fs.chmodSync;
  fs.chmodSync = (f, ...rest) => { if (f === LEASES) throw Object.assign(new Error('EPERM: operation not permitted, chmod'), { code: 'EPERM' }); return realChmod(f, ...rest); };
  try {
    const r = jailHost();
    const res = await startOf(r, 'job-r6');
    assert.equal(res.out && res.out.lease.state, 'ready', res.err && res.err.message);
    assert.equal(loadLeases()[r.name].state, 'ready');
    const more = await captureErrors(async () => { assert.equal(cfg4.persistLeases({ x: { id: 'x', state: 'ready' } }), true); assert.equal(cfg4.persistLeases({ y: { id: 'y', state: 'ready' } }), true); });
    const said = [...res.lines, ...more].filter((l) => /mode could not be set/.test(l)).length;
    assert.ok(said <= 1, `said ${said} times`);
    assert.deepEqual(Object.keys(loadLeases()), ['y']);
  } finally { fs.chmodSync = realChmod; }
});

// ── R3a: what is only in memory is said, every tick ──
test('R3a: a paid extension or a hold change whose write fails is said at error level — it exists only in memory and the dispatcher must not be restarted — at once and on every tick, until a write goes through', async () => {
  const r = jailHost();
  const { out } = await startOf(r, 'job-r3a');
  const id = out.lease.id;
  const notOnDisk = (lines) => lines.filter((l) => /NOT ON DISK/.test(l));
  await leaseWritesFailing(async () => {
    // another failed write (not an extension, not a hold) is not one of these
    assert.equal(notOnDisk(await captureErrors(() => r.ctrl.noteLeaseContainer(id, 'ctr-1'))).length, 0);
    const e1 = notOnDisk(await captureErrors(() => r.ctrl.extendLease(id, 3_600_000, 'ext-9')));
    assert.equal(e1.length, 1);
    assert.ok(/paid extension ext-9/.test(e1[0]) && /Do NOT restart/.test(e1[0]) && e1[0].includes(id), e1[0]);
    const e2 = notOnDisk(await captureErrors(() => r.ctrl.setLeasePaymentHold(id, Date.now(), { paymentHoldKind: 'hire' })));
    assert.ok(e2.length === 1 && /payment hold/.test(e2[0]) && /paid extension ext-9/.test(e2[0]), e2.join('\n'));
    r.st.paused = true; // (the hold's freeze, so the tick has nothing to heal)
    for (let i = 0; i < 2; i++) assert.equal(notOnDisk(await captureErrors(() => r.ctrl.reconcileTick())).length, 1, `tick ${i}`);
  });
  assert.equal(notOnDisk(await captureErrors(() => r.ctrl.reconcileTick())).length, 0, 'written: nothing left to say');
  assert.deepEqual(loadLeases()[id].appliedExtensions, ['ext-9']);
  assert.equal(notOnDisk(await captureErrors(() => r.ctrl.reconcileTick())).length, 0);
  // a lift that cannot be written is one too
  await leaseWritesFailing(async () => {
    const e3 = notOnDisk(await captureErrors(() => r.ctrl.setLeasePaymentHold(id, null)));
    assert.ok(e3.length === 1 && /payment hold lifted/.test(e3[0]), e3.join('\n'));
  });
});

// ── R3b (probe C2): paid extensions are re-applied before an expired lease is released ──
// A delivered rental whose paid extension never reached the lease file, and the clock past its
// old expiry. `ask` is the platform: the job's paid extensions as lease time, or a throw.
async function lostExtension(jobId) {
  const r = jailHost();
  const { out } = await startOf(r, jobId);
  const exp = out.lease.expiresAt;
  await leaseWritesFailing(() => captureLogs(async () => { r.ctrl.extendLease(out.lease.id, 3_600_000, 'ext-1'); await r.ctrl.reconcileTick(); }));
  assert.equal(loadLeases()[out.lease.id].expiresAt, exp, 'the extension is not on disk');
  const clock = { t: exp + 60_000 };
  const boot = (opts) => supply.createSupplyController({ cfg: r.cfg, agentConfigs: new Map(), now: () => clock.t, ...opts });
  return { r, id: out.lease.id, exp, clock, boot };
}
const PAID = [{ extensionId: 'ext-1', ms: 3_600_000 }];

test('R3b (probe C2): a lost paid extension plus a restart after the old expiry keeps the jail — the boot asks the platform, re-applies the extension and writes it; a rental with nothing more paid is released as before', async () => {
  const x = await lostExtension('job-c2');
  const asked = [];
  const boot = x.boot({ lookAtEnd: saidPaid(async (lease) => { asked.push(lease.jobId); return PAID; }) });
  const lines = await captureLogs(() => boot.releaseOrphansOnBoot(() => false));
  assert.deepEqual(asked, ['job-c2']);
  assert.ok(x.r.st.containers.has('ctr-1'), 'the paid jail is kept');
  const kept = boot.getLeases().find((l) => l.id === x.id);
  assert.equal(kept.state, 'ready');
  assert.equal(kept.expiresAt, x.exp + 3_600_000, 'extended from the old expiry, not from now');
  assert.deepEqual(loadLeases()[x.id].appliedExtensions, ['ext-1'], 'and on disk now');
  assert.ok(lines.some((l) => /paid time this dispatcher had not recorded/.test(l)), lines.join('\n'));
  // the tick does not ask again for a lease that is not expired, and applies nothing twice
  await captureLogs(() => boot.reconcileTick());
  assert.deepEqual(asked, ['job-c2']);
  assert.equal(boot.getLeases().find((l) => l.id === x.id).expiresAt, x.exp + 3_600_000);
  // nothing more paid: released at boot, as before
  for (const answer of [[], [{ extensionId: 'ext-0', ms: 0 }], [{ ms: 3_600_000 }], [null]]) {
    const y = await lostExtension('job-c2-unpaid');
    const b = y.boot({ lookAtEnd: saidPaid(async () => answer) });
    await captureLogs(() => b.releaseOrphansOnBoot(() => false));
    assert.equal(y.r.st.containers.size, 0, JSON.stringify(answer));
    assert.equal(b.getLeases().filter((l) => l.state !== 'released').length, 0);
  }
  // an extension the lease already carries buys nothing a second time
  const z = await lostExtension('job-c2-applied');
  const snap = loadLeases();
  snap[z.id] = { ...snap[z.id], appliedExtensions: ['ext-1'] };
  persistLeases(new Map(Object.entries(snap)));
  const b2 = z.boot({ lookAtEnd: saidPaid(async () => PAID) });
  await captureLogs(() => b2.releaseOrphansOnBoot(() => false));
  assert.equal(z.r.st.containers.size, 0, 'expired with every paid extension applied: released');
  // with nobody to ask (no hook) the local expiry stands, as before
  const w = await lostExtension('job-c2-nohook');
  await captureLogs(() => w.boot({}).releaseOrphansOnBoot(() => false));
  assert.equal(w.r.st.containers.size, 0);
});

test('R3b: when the platform cannot be reached an expired rental is not released on that tick — asked again every tick; kept once the platform shows paid time (and handed back for adoption), released once it shows none, and released on the local expiry after 10 minutes without an answer', async () => {
  assert.equal(NO_ANSWER_WAIT_MS, 10 * 60_000);
  const down = async () => { throw new Error('ECONNREFUSED'); };
  // 1. unreachable for the whole grace
  const a = await lostExtension('job-grace');
  const ba = a.boot({ lookAtEnd: saidPaid(down) });
  const l0 = await captureLogs(() => ba.releaseOrphansOnBoot(() => false));
  assert.ok(a.r.st.containers.has('ctr-1'), 'not released at boot');
  assert.ok(l0.some((l) => /could not be asked/.test(l) && /not released yet/.test(l)), l0.join('\n'));
  assert.equal(loadLeases()[a.id].state, 'ready', 'still on the lease file');
  a.clock.t += 8 * 60_000 + 59_000; // it began a minute after the end
  await captureLogs(() => ba.reconcileTick());
  assert.ok(a.r.st.containers.has('ctr-1'), 'still inside the grace');
  a.clock.t += 1_000;
  const l1 = await captureErrors(() => ba.reconcileTick());
  assert.equal(a.r.st.containers.size, 0, 'the grace is over: the local expiry stands');
  assert.ok(l1.some((l) => /releasing it on the local expiry/.test(l)), l1.join('\n'));
  // 2. unreachable, then reachable with the paid extension
  const b = await lostExtension('job-back-paid');
  let answer = down;
  const keptCalls = [];
  const bb = b.boot({ lookAtEnd: saidPaid((l) => answer(l)), onExpiredLeaseKept: async (lease) => { keptCalls.push(lease.expiresAt); } });
  await captureLogs(() => bb.releaseOrphansOnBoot(() => false));
  b.clock.t += 60_000;
  await captureLogs(() => bb.reconcileTick());
  assert.ok(b.r.st.containers.has('ctr-1'));
  assert.deepEqual(keptCalls, []);
  answer = async () => PAID;
  b.clock.t += 60_000;
  await captureLogs(() => bb.reconcileTick());
  assert.ok(b.r.st.containers.has('ctr-1'));
  assert.deepEqual(keptCalls, [b.exp + 3_600_000], 'handed back for adoption once, with the extended lease');
  b.clock.t += 20 * 60_000; // well past the grace, inside the paid hour: nothing is asked or released
  await captureLogs(() => bb.reconcileTick());
  assert.ok(b.r.st.containers.has('ctr-1'));
  assert.equal(keptCalls.length, 1);
  // 3. unreachable, then reachable with nothing paid
  const c = await lostExtension('job-back-unpaid');
  let ans2 = down;
  const bc = c.boot({ lookAtEnd: saidPaid((l) => ans2(l)) });
  await captureLogs(() => bc.releaseOrphansOnBoot(() => false));
  assert.ok(c.r.st.containers.has('ctr-1'));
  ans2 = async () => [];
  await captureLogs(() => bc.reconcileTick());
  assert.equal(c.r.st.containers.size, 0, 'the platform answered: no grace is owed');
  // 4. an answer that never comes, or is not a list, is "not reached"
  for (const ask of [() => new Promise(() => {}), async () => ({ data: [] }), async () => null]) {
    const d = await lostExtension('job-noanswer');
    const bd = d.boot({ lookAtEnd: saidPaid(ask), expiryVerifyTimeoutMs: 40 });
    await captureLogs(() => within(2000, bd.releaseOrphansOnBoot(() => false)));
    assert.ok(d.r.st.containers.has('ctr-1'));
    d.clock.t += 10 * 60_000;
    await captureLogs(() => within(2000, bd.reconcileTick()));
    assert.equal(d.r.st.containers.size, 0);
  }
  // 5. a failed question starts the grace over only after an answer: one answer in between resets it
  const e = await lostExtension('job-reset');
  let ans3 = down;
  const be = e.boot({ lookAtEnd: saidPaid((l) => ans3(l)) });
  await captureLogs(() => be.releaseOrphansOnBoot(() => false));
  e.clock.t += 9 * 60_000;
  ans3 = async () => PAID;
  await captureLogs(() => be.reconcileTick()); // kept: until exp + 1 h
  e.clock.t = e.exp + 3_600_000 + 1_000;     // that hour is over too
  ans3 = down;
  await captureLogs(() => be.reconcileTick());
  assert.ok(e.r.st.containers.has('ctr-1'), 'a new grace: the earlier unanswered question does not count against it');
});

test('R3b: without a restart too — a rental that reaches its local expiry is released only after the platform was asked; extendLease still refuses an expired lease for everything else', async () => {
  let clock = Date.now();
  const mk = (ask) => {
    const r = jailHost();
    const ctrl = supply.createSupplyController({ cfg: r.cfg, agentConfigs: new Map(), now: () => clock, lookAtEnd: saidPaid(ask) });
    const { acquireRentalLease } = require('../src/rental-job.js');
    return { r, ctrl, start: (jobId) => acquireRentalLease({ controller: ctrl, provider: r.provider, jobId, agentId: 'a', providerName: r.name, now: clock }) };
  };
  // the webhook and the poll both missed a paid extension
  const a = mk(async () => PAID);
  let out;
  await captureLogs(async () => { out = await a.start('job-live-paid'); });
  clock = out.lease.expiresAt + 1_000;
  assert.equal(a.ctrl.extendLease(out.lease.id, 3_600_000, 'ext-late', clock), null, 'an ordinary extension of an expired lease is still refused');
  await captureLogs(() => a.ctrl.reconcileTick());
  assert.ok(a.r.st.containers.has('ctr-1'));
  assert.equal(a.ctrl.getLeases()[0].expiresAt, out.lease.expiresAt + 3_600_000);
  // nothing paid: released on that tick
  clock = Date.now();
  const b = mk(async () => []);
  await captureLogs(async () => { out = await b.start('job-live-unpaid'); });
  clock = out.lease.expiresAt + 1_000;
  await captureLogs(() => b.ctrl.reconcileTick());
  assert.equal(b.r.st.containers.size, 0);
  // a lease whose release already failed is not asked about again
  clock = Date.now();
  let asked = 0;
  const c = mk(async () => { asked++; return []; });
  await captureLogs(async () => { out = await c.start('job-live-pending'); });
  clock = out.lease.expiresAt + 1_000;
  c.r.hooks.remove = async () => { throw dockerErr(500, 'server error'); };
  await captureLogs(() => c.ctrl.reconcileTick());
  assert.equal(c.ctrl.getLeases()[0].state, 'release-pending');
  await captureLogs(() => c.ctrl.reconcileTick());
  assert.equal(asked, 1);
  assert.equal(c.r.st.containers.size, 0);
  clock = Date.now();
});

test('R3b: the CLI\'s hooks — paid extensions come from the platform\'s extension list priced as at hire; anything else throws (so the controller waits); a kept lease is adopted; the hooks are set before the first controller boots', async () => {
  const h = jail();
  const lease = { ...leaseOf(h), rentalPeriodMin: 60, rentalPeriodAmount: 5 };
  const hooks = cli.rentalLeaseHooks(h.state);
  const cl = h.state._testAgentSession.client;
  let list = [
    { id: 'e-paid', status: 'paid', amount: 5 },
    { id: 'e-two', status: 'paid', amount: 10 },
    { id: 'e-pending', status: 'pending', amount: 5 },
    { id: 'e-unpaid', status: 'unpaid', amount: 5 },
    { id: 'e-rework', status: 'paid', amount: 5, kind: 'rework' },
    { id: 'e-small', status: 'paid', amount: 1 },
    { status: 'paid', amount: 5 },
    null,
  ];
  const asked = [];
  h.state._testAgentSession = { client: new Proxy(cl, { get: (t, p) => (p === 'getExtensions' ? async (jobId) => { asked.push(jobId); if (list instanceof Error) throw list; return list; } : t[p]) }) };
  assert.deepEqual(await hooks.lookAtEnd(lease), { status: 'delivered', endsAt: NaN, paid: [{ extensionId: 'e-paid', ms: 3_600_000 }, { extensionId: 'e-two', ms: 7_200_000 }], isMoreOpen: false });
  assert.deepEqual(asked, [h.jobId]);
  list = { data: [] };
  await assert.rejects(() => hooks.lookAtEnd(lease), /did not answer/);
  list = new Error('ECONNRESET');
  await assert.rejects(() => hooks.lookAtEnd(lease), /ECONNRESET/);
  await assert.rejects(() => hooks.lookAtEnd({ ...lease, boundAgentId: 'someone-else' }), /not on this dispatcher/);
  // a kept lease is adopted
  h.state.active = new Map();
  await captureLogs(() => hooks.onExpiredLeaseKept(lease));
  assert.ok(h.state.active.has(h.jobId));
  // the registry: a controller made without its own hook asks through the CLI's
  const x = await lostExtension('job-registry');
  supply.setRentalLeaseHooks({ lookAtEnd: saidPaid(async () => PAID) });
  try { await captureLogs(() => x.boot({}).releaseOrphansOnBoot(() => false)); } finally { supply.setRentalLeaseHooks(null); }
  assert.ok(x.r.st.containers.has('ctr-1'));
  // wiring: set in the start command before its first controller boots (a start cannot run here)
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8');
  const set = src.indexOf('setRentalLeaseHooks(rentalLeaseHooks(state));');
  // (final review, ledger 169/173: the first boot release now carries the boot's one expiry budget)
  const firstBoot = src.indexOf('await createSupplyController({ cfg, agentConfigs: new Map() }).releaseOrphansOnBoot(undefined, { expiryBudget: state._bootExpiryBudget });');
  assert.ok(set > 0 && firstBoot > set && firstBoot - set < 500, 'set immediately before the first boot release');
  assert.ok(src.indexOf('maybeStartComputeSupply({ cfg: cfgForHealth') > firstBoot && src.indexOf('await ensureComputeController(state, cfg);') > firstBoot, 'and every other controller is created after it');
});

// ── Item 24a: adoptLiveRentals is single-flight ──
// onExpiredLeaseKept → adopt could overlap the boot adoption: both passed the "not active yet"
// check for the same lease across their awaits, and the edge was attached twice.
test('item 24a: an adoption asked for while one runs (an expired lease kept during the boot adoption) runs once after it — a rental is adopted and its edge attached once, and a lease that became adoptable meanwhile is adopted too', async () => {
  const h = jail({ edge: true });
  h.state.active = new Map(); // a fresh process: nothing adopted yet
  let release;
  const gate = new Promise((r) => { release = r; });
  let sessions = 0;
  const getSession = async () => { sessions++; await gate; return h.state._testAgentSession; };
  const opts = { state: h.state, getSession, persist() {}, attachEdge: h.state._paymentDeps.attachEdge, signMessage: () => 's', outboundSshV1: true };
  let res = null;
  await captureLogs(async () => {
    const first = rw.adoptLiveRentals(opts);
    await until(() => sessions === 1);
    // kept by the expiry check while the first adoption waits on the platform
    h.ctrl._injectBoundLease({ ...leaseOf(h), id: `${h.leaseId}-kept`, jobId: `${h.jobId}-kept`, expiresAt: Date.now() + 3_600_000 }, new HomeGpuProvider(h.cfg.compute.providers.home), h.agentInfo.id);
    const second = rw.adoptLiveRentals(opts);
    await sleep(20);
    assert.equal(sessions, 1, 'the second adoption does not run beside the first');
    release();
    res = await Promise.all([first, second]);
  });
  assert.equal(h.attaches.filter((a) => a.jobId === h.jobId).length, 1, 'one edge for the rental, not two');
  assert.equal(h.attaches.filter((a) => a.jobId === `${h.jobId}-kept`).length, 1, 'the kept lease is adopted by the run after');
  assert.ok(h.state.active.has(h.jobId) && h.state.active.has(`${h.jobId}-kept`));
  assert.deepEqual(res, [2, 2], 'both callers see the whole adoption');
  // idle again: the next call runs at once
  const n = await captureLogs(() => rw.adoptLiveRentals(opts));
  assert.ok(Array.isArray(n));
});

// ── Item 24b: the 10-second cleanup asks too ──
// _cleanupCompletedJobs released an active rental at its LOCAL expiry without asking the platform
// about paid extensions (the reconcile tick asks; R3b). It now goes through the same check.
function expiredActiveRental(ask) {
  const h = jail();
  const clock = { t: Date.now() };
  const ctrl = supply.createSupplyController({ cfg: h.cfg, agentConfigs: new Map(), now: () => clock.t, lookAtEnd: saidPaid(ask) });
  const lease = { ...leaseOf(h), expiresAt: Date.now() - 1_000, rentalPeriodMin: 60, rentalPeriodAmount: 5 };
  ctrl._injectBoundLease(lease, new HomeGpuProvider(h.cfg.compute.providers.home), h.agentInfo.id);
  h.state.computeSupply = ctrl;
  return { h, ctrl, lease, clock };
}
test('item 24b: the cleanup does not tear down a rental at its local expiry before the platform was asked — paid time keeps it, nothing paid releases it, an unreachable platform keeps it for the 10-minute grace only; a cancelled rental is torn down without asking', async (t) => {
  const paid = expiredActiveRental(async () => [{ extensionId: 'ext-late', ms: 3_600_000 }]);
  await captureLogs(() => cli._cleanupCompletedJobs(paid.h.state));
  assert.ok(paid.h.state.active.has(paid.h.jobId), 'kept: the platform shows paid time');
  assert.equal(paid.ctrl.getLeases()[0].expiresAt, paid.lease.expiresAt + 3_600_000);
  const none = expiredActiveRental(async () => []);
  await captureLogs(() => cli._cleanupCompletedJobs(none.h.state));
  assert.equal(none.h.state.active.has(none.h.jobId), false, 'nothing more paid: torn down');
  assert.equal(none.ctrl.getLeases()[0].state, 'released');
  const down = expiredActiveRental(async () => { throw new Error('ECONNRESET'); });
  await captureLogs(() => cli._cleanupCompletedJobs(down.h.state));
  assert.ok(down.h.state.active.has(down.h.jobId), 'the platform could not be asked: not yet');
  down.clock.t += NO_ANSWER_WAIT_MS;
  const real = t.mock.method(Date, 'now', () => down.clock.t); // the pass counts its time too
  await captureLogs(() => cli._cleanupCompletedJobs(down.h.state));
  real.mock.restore();
  assert.equal(down.h.state.active.has(down.h.jobId), false, 'after the grace the local expiry stands');
  let asked = 0;
  const yank = expiredActiveRental(async () => { asked++; return [{ extensionId: 'ext-late', ms: 3_600_000 }]; });
  yank.h.be.db.status = 'cancelled';
  await captureLogs(() => cli._cleanupCompletedJobs(yank.h.state));
  assert.equal(yank.h.state.active.has(yank.h.jobId), false);
  assert.equal(asked, 0, 'a cancelled rental is not a question of paid time');
  // a lease the reconcile already released is not asked about either
  const gone = expiredActiveRental(async () => { asked++; return [{ extensionId: 'ext-late', ms: 3_600_000 }]; });
  await captureLogs(() => gone.ctrl.releaseLease(gone.ctrl.getLeases()[0]));
  await captureLogs(() => cli._cleanupCompletedJobs(gone.h.state));
  assert.equal(gone.h.state.active.has(gone.h.jobId), false);
  assert.equal(asked, 0, 'released: nothing to ask');
});

// ── Item 23 (Task 4c review, probe DC): a re-created rental lease starts with the paid extensions
// its length already counts. The lease length is job.leaseHours, which the platform grows with
// every paid extension; the new lease used to start with no appliedExtensions, so after a restart
// of a rental whose extension was paid (a payment-queued restart, say) the poll fallback and the
// R3b expiry check both added that extension again: free time for the renter, lost by the seller.
const EXT1 = { id: 'ext-1', status: 'paid', amount: 5 };
function restartedRental({ leaseHours = 2, list = [EXT1], jobAt = null } = {}) {
  const r = jailHost();
  const agentInfo = { id: `agent-23-${seq}`, identity: `agent23x${seq}@`, iAddress: `iAgent23x${seq}`, address: 'Ragent' };
  const jobId = `job-23-${seq}`;
  // 1 h hire at 5 per hour + ext-1 (5, paid) = lease_hours 2
  const job = { id: jobId, jobHash: 'a'.repeat(64), serviceType: 'gpu-rental', status: 'delivered', amount: 10, pricing: { servicePrice: 5 }, payment: { verified: true }, ...(leaseHours == null ? {} : { leaseHours }) };
  const be = { list, job, gets: 0, extReads: 0 };
  const cl = new Proxy({
    async getJob() { be.gets++; return jobAt ? jobAt(be) : { ...be.job }; },
    async getExtensions() { be.extReads++; if (be.list instanceof Error) throw be.list; return be.list; },
    async postRentalSecret() { return { ok: true }; },
    async deliverJob() { return {}; },
  }, { get(t, p) { if (p in t) return t[p]; if (p === 'then') return undefined; return async () => ({ data: [], jobs: [], pending: 0 }); } });
  const state = {
    hireChecks: AS_SIGNED, paymentLook: AS_PAID, agents: [agentInfo], active: new Map(), reactivationQueue: [], available: [], queue: [],
    seen: new Map(), retries: new Map(), pendingPayment: new Map(), agentSessions: new Map(),
    _lastSentStatus: new Map(), _lastExtensionCheck: new Map(), _pendingWorkspace: new Map(), emitEvent() {},
    computeSupply: r.ctrl, _testAgentSession: { client: cl },
  };
  const start = async () => {
    let out = null;
    const lines = await captureLogs(async () => {
      out = await rw.startRentalJob({ state, job: { ...job }, agentInfo, controller: r.ctrl, provider: r.provider, client: cl, signDeliver: ({ hash }) => ({ signature: 's', timestamp: 1, hash }), jobTimeoutMin: 60, periodPrice: 5, providerName: r.name });
    });
    return { lease: r.ctrl.getLeases().find((l) => l.id === out.lease.id), lines }; // as it is after the delivery, which its time counts from
  };
  return { r, state, be, job, jobId, agentInfo, start, now: () => r.ctrl.getLeases().find((l) => l.jobId === jobId) };
}

test('item 23: a rental started from lease hours that already count a paid extension records that extension as applied (on disk too); a rework invoice or an unpaid one is not', async () => {
  const x = restartedRental({ list: [EXT1, { id: 'ext-rw', status: 'paid', amount: 5, kind: 'rework' }, { id: 'ext-p', status: 'pending', amount: 5 }, { id: 'ext-u', status: 'unpaid', amount: 5 }, { id: 'ext-small', status: 'paid', amount: 1 }] });
  const t0 = Date.now();
  const { lease } = await x.start();
  assert.ok(Math.abs(lease.expiresAt - (t0 + 120 * 60_000)) < 5_000, 'two hours: the hire and the paid extension');
  assert.deepEqual(lease.appliedExtensions, ['ext-1']);
  assert.deepEqual(lease.extensionMs, { 'ext-1': 3_600_000 });
  assert.deepEqual(loadLeases()[lease.id].appliedExtensions, ['ext-1']);
  // a later reversal of that extension takes its hour back off this lease
  const back = x.r.ctrl.revertLeaseExtension(lease.id, 'ext-1');
  assert.equal(back.expiresAt, lease.expiresAt - 3_600_000);
});

test('item 23: the poll fallback does not add an extension the re-created lease already counts; one paid after the start is still added', async () => {
  const x = restartedRental();
  const { lease } = await x.start();
  const exp = lease.expiresAt;
  await captureLogs(() => pollForJobs(x.state));
  assert.ok(x.be.extReads >= 2, 'the poll read the extension list (the start read it once)');
  assert.equal(x.now().expiresAt, exp, 'ext-1 is not added a second time');
  // the path is live: an extension paid after the start is added once
  x.be.list = [EXT1, { id: 'ext-2', status: 'paid', amount: 5 }];
  await captureLogs(() => pollForJobs(x.state));
  assert.equal(x.now().expiresAt, exp + 3_600_000);
  assert.deepEqual(x.now().appliedExtensions, ['ext-1', 'ext-2']);
});

test('item 23: the boot\'s expiry check does not keep a re-created lease for an extension it already counts; one it does not carry still keeps it', async () => {
  const x = restartedRental();
  const { lease } = await x.start();
  const boot = supply.createSupplyController({ cfg: x.r.cfg, agentConfigs: new Map(), now: () => lease.expiresAt + 30_000, lookAtEnd: saidPaid(async () => [{ extensionId: 'ext-1', ms: 3_600_000 }]) });
  await captureLogs(() => boot.releaseOrphansOnBoot(() => false));
  assert.equal(x.r.st.containers.size, 0, 'expired with nothing more paid: released, its jail removed');
  assert.ok(!boot.getLeases().some((l) => l.id === lease.id && l.state !== 'released'), 'no live lease left');
  const y = restartedRental();
  const { lease: l2 } = await y.start();
  const boot2 = supply.createSupplyController({ cfg: y.r.cfg, agentConfigs: new Map(), now: () => l2.expiresAt + 30_000, lookAtEnd: saidPaid(async () => [{ extensionId: 'ext-1', ms: 3_600_000 }, { extensionId: 'ext-2', ms: 3_600_000 }]) });
  await captureLogs(() => boot2.releaseOrphansOnBoot(() => false));
  const kept = boot2.getLeases().find((l) => l.id === l2.id);
  assert.equal(kept.state, 'ready');
  assert.equal(kept.expiresAt, l2.expiresAt + 3_600_000, 'only ext-2 is added');
});

test('item 23: the paid list and the lease hours come from one reading — a job whose hours move while they are read is read again, and its newer hours and list are used together; an unreadable list starts the lease as before and says so', async () => {
  // ext-2 is paid between the start's job read and its extension read
  const x = restartedRental({ list: [EXT1, { id: 'ext-2', status: 'paid', amount: 5 }], jobAt: (be) => ({ ...be.job, leaseHours: 3 }) });
  const t0 = Date.now();
  const { lease } = await x.start();
  assert.ok(Math.abs(lease.expiresAt - (t0 + 180 * 60_000)) < 5_000, 'three hours');
  assert.deepEqual(lease.appliedExtensions, ['ext-1', 'ext-2']);
  assert.ok(x.be.gets >= 2 && x.be.extReads >= 2, 'read again after the hours moved');
  // the list cannot be read: the lease is the job's hours, nothing recorded as applied, said once
  const y = restartedRental({ list: new Error('ECONNRESET') });
  const t1 = Date.now();
  const { lease: l2, lines } = await y.start();
  assert.ok(Math.abs(l2.expiresAt - (t1 + 120 * 60_000)) < 5_000);
  assert.ok(!(l2.appliedExtensions || []).length);
  assert.equal(lines.filter((l) => /could not be read/.test(l) && l.includes(y.jobId)).length, 1, lines.join('\n'));
  // hours that never settle: as before, said
  let n = 0;
  const z = restartedRental({ jobAt: (be) => ({ ...be.job, leaseHours: 3 + (n++) }) });
  const { lease: l3, lines: zl } = await z.start();
  assert.ok(!(l3.appliedExtensions || []).length);
  assert.equal(z.be.gets, 3, 'three tries, then the start goes on');
  assert.ok(zl.some((l) => /kept moving/.test(l)), zl.join('\n'));
});

test('item 23: a job with no lease hours (the listed period is the whole lease) reads nothing at its start, and a paid extension is added by the poll as before', async () => {
  const x = restartedRental({ leaseHours: null });
  const t0 = Date.now();
  const { lease } = await x.start();
  assert.ok(Math.abs(lease.expiresAt - (t0 + 60 * 60_000)) < 5_000);
  assert.equal(x.be.extReads, 0);
  assert.ok(!(lease.appliedExtensions || []).length);
  await captureLogs(() => pollForJobs(x.state));
  assert.equal(x.now().expiresAt, lease.expiresAt + 3_600_000);
});

// ── R2 (probe C1): a last-good copy, for reversible actions only ──
// Item 22 (Task 4c review): the copy is written OFF the caller's path. It used to be written and
// fsynced synchronously inside persistLeases, on every lease write whose bytes changed: every lease
// change blocked the whole dispatcher for one fsync (p99 450–711 ms measured on this box under
// writeback), without bound on a hanging disk. Now one serialized async writer: one write in
// flight, at most one pending, the latest wins; the caller never waits for it. The rules stay:
// written after leases.json, with leases.json's bytes, synced, then renamed.
test('R2: every successful lease write is followed by a last-good copy (synced, then renamed) written off the caller\'s path; an unchanged map is not copied again; a copy that cannot be written does not fail the write (said once)', async () => {
  await cfg4.flushLeasePrev();
  rmrf(PREV);
  const order = [];
  const real = { fsyncSync: fs.fsyncSync, renameSync: fs.renameSync, fsync: fs.fsync, rename: fs.rename };
  fs.fsyncSync = (fd) => { order.push('fsyncSync'); return real.fsyncSync(fd); };
  fs.fsync = (fd, cb) => { order.push('fsync'); return real.fsync(fd, cb); };
  const tag = (to) => (to === PREV ? 'rename-prev' : (to === LEASES ? 'rename-main' : 'rename-other'));
  fs.renameSync = (from, to) => { order.push(`${tag(to)}(sync)`); return real.renameSync(from, to); };
  fs.rename = (from, to, cb) => { order.push(tag(to)); return real.rename(from, to, cb); };
  const mask = process.umask(0o022); // so the copy's own mode shows, whatever this shell's umask is
  try {
    try { assert.equal(cfg4.persistLeases({ a: { id: 'a', state: 'ready', ssh: { privateKey: 'SECRET' } } }), true); } finally { process.umask(mask); }
    assert.deepEqual(order, ['rename-main(sync)'], 'the caller waits for leases.json only: no copy, no sync to disk on its path');
    await cfg4.flushLeasePrev();
    assert.deepEqual(order, ['rename-main(sync)', 'fsync', 'rename-prev'], 'then the copy: synced, then renamed');
    assert.equal(bytesOf(PREV), bytesOf(LEASES));
    assert.ok(!bytesOf(PREV).includes('SECRET'), 'redacted like the lease file');
    assert.equal(fs.statSync(PREV).mode & 0o077, 0, 'not readable by others');
    order.length = 0;
    assert.equal(cfg4.persistLeases({ a: { id: 'a', state: 'ready', ssh: { privateKey: 'SECRET' } } }), true);
    await cfg4.flushLeasePrev();
    assert.deepEqual(order, ['rename-main(sync)'], 'same bytes: the copy is not written again');
    assert.equal(cfg4.persistLeases({ a: { id: 'a', state: 'degraded' } }), true);
    await cfg4.flushLeasePrev();
    assert.equal(bytesOf(PREV), bytesOf(LEASES));
    // the copy is checked against the FILE, not a memory of it: one changed by hand is rewritten
    fs.writeFileSync(PREV, '{}');
    order.length = 0;
    assert.equal(cfg4.persistLeases({ a: { id: 'a', state: 'degraded' } }), true);
    await cfg4.flushLeasePrev();
    assert.deepEqual(order, ['rename-main(sync)', 'fsync', 'rename-prev']);
    assert.equal(bytesOf(PREV), bytesOf(LEASES));
  } finally { Object.assign(fs, real); }
  // a failed lease write leaves the copy as it was
  const before = bytesOf(PREV);
  await leaseWritesFailing(() => captureErrors(async () => { assert.equal(cfg4.persistLeases({ b: { id: 'b', state: 'ready' } }), false); await cfg4.flushLeasePrev(); }));
  assert.equal(bytesOf(PREV), before);
  // the copy cannot be written: the lease write still counts
  fs.mkdirSync(`${PREV}.tmp`, { recursive: true });
  try {
    const errs = await captureErrors(async () => {
      assert.equal(cfg4.persistLeases({ c: { id: 'c', state: 'ready' } }), true);
      await cfg4.flushLeasePrev();
      assert.equal(cfg4.persistLeases({ d: { id: 'd', state: 'ready' } }), true);
      await cfg4.flushLeasePrev();
    });
    assert.equal(errs.filter((l) => /last-good copy/.test(l)).length, 1, errs.join('\n'));
    assert.deepEqual(Object.keys(loadLeases()), ['d']);
    assert.equal(bytesOf(PREV), before);
  } finally { rmrf(`${PREV}.tmp`); }
  // it works again: written, and a later failure is said again
  assert.equal(cfg4.persistLeases({ e: { id: 'e', state: 'ready' } }), true);
  await cfg4.flushLeasePrev();
  assert.equal(bytesOf(PREV), bytesOf(LEASES));
  fs.mkdirSync(`${PREV}.tmp`, { recursive: true });
  try {
    const again = await captureErrors(async () => { cfg4.persistLeases({ f: { id: 'f', state: 'ready' } }); await cfg4.flushLeasePrev(); });
    assert.equal(again.filter((l) => /last-good copy/.test(l)).length, 1, 'said again once it had worked in between');
  } finally { rmrf(`${PREV}.tmp`); }
});

test('item 22: a copy whose sync to disk hangs never blocks a lease write — one copy write in flight, at most one pending, the latest wins; once the disk answers, the copy is the latest leases.json', async () => {
  await cfg4.flushLeasePrev();
  rmrf(PREV);
  const real = { fsync: fs.fsync, open: fs.open };
  const held = [];
  let opens = 0;
  fs.fsync = (fd, cb) => { held.push(() => real.fsync(fd, cb)); }; // the disk does not answer
  fs.open = (...args) => { if (String(args[0]).startsWith(`${PREV}.tmp`)) opens++; return real.open(...args); };
  try {
    const t0 = Date.now();
    assert.equal(cfg4.persistLeases({ a: { id: 'a', state: 'ready' } }), true);
    await until(() => held.length === 1);
    for (const st of ['b1', 'b2', 'b3']) assert.equal(cfg4.persistLeases({ a: { id: 'a', state: st } }), true);
    assert.ok(Date.now() - t0 < GUARD_MS);
    assert.equal(JSON.parse(bytesOf(LEASES)).a.state, 'b3', 'every lease write went through');
    await sleep(50);
    assert.equal(opens, 1, 'one copy write in flight, never two');
    assert.equal(held.length, 1);
    assert.equal(bytesOf(PREV), '<none>', 'nothing renamed while the sync hangs');
    // the disk answers: the in-flight copy lands, then the latest pending one (b1 and b2 are dropped)
    held.shift()();
    await until(() => held.length === 1);
    assert.equal(JSON.parse(bytesOf(PREV)).a.state, 'ready', 'the first copy, after leases.json, never an older one after a newer');
    held.shift()();
    await cfg4.flushLeasePrev();
    assert.equal(opens, 2, 'the latest wins: two copy writes for four lease writes');
    assert.equal(bytesOf(PREV), bytesOf(LEASES));
    assert.equal(JSON.parse(bytesOf(PREV)).a.state, 'b3');
  } finally { Object.assign(fs, real); while (held.length) held.shift()(); await cfg4.flushLeasePrev(); }
});

// A delivered rental on a jailHost, then leases.json made unreadable. `prevEdit` changes the
// lease as the last-good copy holds it.
async function unreadableWithCopy(jobId, prevEdit = null) {
  const r = jailHost();
  const { out } = await startOf(r, jobId);
  await cfg4.flushLeasePrev(); // the copy is written off the start's path
  if (prevEdit) {
    const copy = JSON.parse(fs.readFileSync(PREV, 'utf8'));
    copy[out.lease.id] = prevEdit(copy[out.lease.id]);
    fs.writeFileSync(PREV, JSON.stringify(copy, null, 2));
  }
  fs.writeFileSync(LEASES, '{ "truncated": ');
  return { r, id: out.lease.id, exp: out.lease.expiresAt, files: { main: bytesOf(LEASES), prev: bytesOf(PREV) }, done: () => { rmrf(LEASES); rmrf(PREV); rmrf(lockOf(r)); } };
}

test('R2 (probe C1): a restart with leases.json unreadable still knows the rental from the last-good copy — it is adopted and a payment hold pauses it — and still removes NOTHING: no expiry, no release, no sweep, no new start, and neither file is written', async () => {
  const x = await unreadableWithCopy('job-c1');
  try {
    x.r.st.containers.set('orphan', { running: true, labels: x.r.labels() });
    const later = { t: x.exp + 3_600_000 }; // an hour past the paid expiry
    const boot = supply.createSupplyController({ cfg: x.r.cfg, agentConfigs: new Map(), now: () => later.t, lookAtEnd: saidPaid(async () => []) });
    const said = await captureErrors(() => boot.releaseOrphansOnBoot(() => false));
    assert.ok(said.some((l) => /cannot be read/.test(l) && /1 rental\(s\) from the last-good copy/.test(l)), said.join('\n'));
    assert.ok(boot.leaseFileProblem());
    assert.deepEqual(boot.getLeases().map((l) => [l.id, l.jobId, l.state]), [[x.id, 'job-c1', 'ready']]);
    const ticks = [...await captureLogs(() => boot.reconcileTick()), ...await captureLogs(() => boot.reconcileTick())];
    assert.equal(ticks.filter((l) => /is NOT released|could not be asked|degraded/.test(l)).length, 0, `the tick does not even try: ${ticks.join('\n')}`);
    assert.equal(boot.getLeases()[0].state, 'ready');
    assert.deepEqual([...x.r.st.containers.keys()].sort(), ['ctr-1', 'orphan'], 'expired by an hour on the copy\'s word: not released; nothing swept');
    assert.equal(x.r.calls.includes('list'), false);
    // adoption and a payment hold (reversible) work
    const agentInfo = { id: 'a', identity: 'a@', iAddress: 'iA', address: 'Ra' };
    const state = { agents: [agentInfo], active: new Map(), available: [], computeSupply: boot, emitEvent() {} };
    await captureLogs(() => rw.adoptLiveRentals({ state, getSession: async () => ({ client: { getJob: async () => ({ status: 'delivered' }) } }), persist() {}, attachEdge: async () => ({}), signMessage: () => 's' }));
    assert.ok(state.active.has('job-c1'), 'adopted');
    let held;
    const holdLines = await captureLogs(async () => { held = await rw.holdRentalForPayment(state, 'job-c1', Date.now(), { kind: 'hire' }); });
    assert.equal(held, true);
    assert.equal(holdLines.filter((l) => /NOT ON DISK/.test(l)).length, 0, 'the unreadable-file line covers it; "do not restart" would contradict "repair and restart"');
    assert.equal(x.r.st.paused, true, 'an unpaid renter\'s box is paused');
    assert.ok(boot.getLeases()[0].paymentHoldAt);
    // a release is refused, whoever asks
    const errs = await captureErrors(async () => { assert.equal(await boot.releaseLease(boot.getLeases()[0]), false); });
    assert.ok(errs.some((l) => /is NOT released/.test(l)), errs.join('\n'));
    assert.ok(x.r.st.containers.has('ctr-1'));
    assert.equal(boot.getLeases()[0].state, 'ready');
    assert.deepEqual(await boot.sweepOrphanJails(), { removed: [], failed: [] });
    await assert.rejects(() => boot.acquireUnderCeiling(x.r.provider, { usdPerHour: 0 }, {}), (e) => e.code === 'LEASE_FILE_UNREADABLE');
    // the lift unpauses it again
    await captureLogs(() => rw.releaseRentalPaymentHold(state, 'job-c1', { client: { postRentalSecret: async () => ({}) }, signMessage: () => 's' }));
    assert.equal(x.r.st.paused, false);
    assert.equal(bytesOf(LEASES), x.files.main, 'leases.json is never overwritten');
    assert.equal(bytesOf(PREV), x.files.prev, 'nor is the copy');
    assert.deepEqual([...x.r.st.containers.keys()].sort(), ['ctr-1', 'orphan']);
  } finally { x.done(); }
});

test('R2: with leases.json unreadable the reconcile tick still pauses a held rental that runs and unpauses one that is not held; only delivered rentals are taken from the copy; without a readable copy nothing is known (as before)', async () => {
  // held on the copy, running: paused by the tick
  const a = await unreadableWithCopy('job-held', (l) => ({ ...l, paymentHoldAt: Date.now(), paymentHoldKind: 'hire' }));
  try {
    const boot = supply.createSupplyController({ cfg: a.r.cfg, agentConfigs: new Map() });
    await captureLogs(() => boot.releaseOrphansOnBoot(() => false));
    assert.equal(a.r.st.paused, false);
    await captureLogs(() => boot.reconcileTick());
    assert.equal(a.r.st.paused, true);
    assert.equal(bytesOf(PREV), a.files.prev);
  } finally { a.done(); }
  // not held on the copy, paused: unpaused by the tick
  const b = await unreadableWithCopy('job-paused');
  try {
    b.r.st.paused = true;
    const boot = supply.createSupplyController({ cfg: b.r.cfg, agentConfigs: new Map() });
    await captureLogs(() => boot.releaseOrphansOnBoot(() => false));
    await captureLogs(() => boot.reconcileTick());
    assert.equal(b.r.st.paused, false);
  } finally { b.done(); }
  // what is not a delivered rental is not taken
  for (const edit of [(l) => ({ ...l, state: 'pending' }), (l) => ({ ...l, state: 'release-pending' }), (l) => ({ ...l, state: 'released' }), (l) => ({ ...l, jobId: null })]) {
    const c = await unreadableWithCopy('job-nottaken', edit);
    try {
      const boot = supply.createSupplyController({ cfg: c.r.cfg, agentConfigs: new Map() });
      await captureLogs(() => boot.releaseOrphansOnBoot(() => false));
      assert.equal(boot.getLeases().length, 0);
      await captureLogs(() => boot.reconcileTick());
      assert.ok(c.r.st.containers.has('ctr-1'));
    } finally { c.done(); }
  }
  // no copy, or an unreadable one
  for (const breakCopy of [() => rmrf(PREV), () => fs.writeFileSync(PREV, '{ "cut": '), () => fs.writeFileSync(PREV, '[]')]) {
    const d = await unreadableWithCopy('job-nocopy');
    try {
      breakCopy();
      const boot = supply.createSupplyController({ cfg: d.r.cfg, agentConfigs: new Map() });
      const said = await captureErrors(() => boot.releaseOrphansOnBoot(() => false));
      assert.equal(boot.getLeases().length, 0);
      assert.ok(said.some((l) => /cannot be read/.test(l)) && !said.some((l) => /last-good copy/.test(l)), said.join('\n'));
      assert.ok(d.r.st.containers.has('ctr-1'));
    } finally { d.done(); }
  }
  // a readable leases.json never looks at the copy
  const e = jailHost();
  await startOf(e, 'job-readable');
  await cfg4.flushLeasePrev();
  fs.writeFileSync(PREV, JSON.stringify({ ghost: { id: 'ghost', provider: 'home-gpu', providerName: e.name, state: 'ready', jobId: 'job-ghost', expiresAt: Date.now() + 3_600_000, meta: {} } }));
  const boot = supply.createSupplyController({ cfg: e.cfg, agentConfigs: new Map() });
  await captureLogs(() => boot.releaseOrphansOnBoot(() => false));
  assert.deepEqual(boot.getLeases().map((l) => l.jobId), ['job-readable']);
});
