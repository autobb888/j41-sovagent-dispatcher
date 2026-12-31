'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const net = require('net');
const { ComputeProvider } = require('./base');
const { HOST_KEY, lineIn, lineOf, newSshKey, noHostKey } = require('./ssh-keys');

function assertTunnelHostname(host) {
  const h = String(host || '').trim().toLowerCase();
  if (!h) throw new Error('HOME_GPU_NO_TUNNEL: ssh_hostname is required (TCP tunnel to 127.0.0.1:ssh, not the webhook URL)');
  if (h === '127.0.0.1' || h === 'localhost' || h === '0.0.0.0' || h === '::' || h === '[::]') {
    throw new Error('HOME_GPU_NO_TUNNEL: ssh_hostname must not be loopback or 0.0.0.0');
  }
  if (h.startsWith('http://') || h.startsWith('https://')) {
    throw new Error('HOME_GPU_NO_TUNNEL: webhook URL is HTTP, not SSH');
  }
  // RFC1918 is warn-only here so rental-setup / TUI can still write config.
  // Accept and deliverSealed refuse unless J41_ALLOW_LAN_RENTAL=1.
  try {
    const { isLanSshHost } = require('../ssh-host');
    if (isLanSshHost(host)) {
      console.warn(`HOME_GPU_LAN_HOST: ssh_hostname ${host.trim()} is RFC1918/LAN — gpu-rental jobs will not be accepted without compute.outbound-ssh-v1`);
    }
  } catch { /* warn is best-effort */ }
  return host.trim();
}

// Alice's TCP tunnel targets this loopback port. Never HostPort 0 (ephemeral) —
// the deliverable port would miss the jail.
function assertTunnelPort(port) {
  const n = Number(port);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    throw new Error('HOME_GPU_NO_TUNNEL: ssh_tunnel_port must be an integer 1-65535');
  }
  return n;
}

function assertJailResources(cfg) {
  const memoryMb = Number(cfg.memory_mb);
  const diskGb = Number(cfg.disk_gb);
  if (!Number.isFinite(memoryMb) || memoryMb < 256) throw new Error('HOME_GPU_NO_RAM: memory_mb must be >= 256');
  if (!Number.isFinite(diskGb) || diskGb < 1) throw new Error('HOME_GPU_NO_DISK: disk_gb must be >= 1');
  return { memoryMb, diskGb };
}

function generateRenterKeypair(execFileSync) {
  const run = execFileSync || require('child_process').execFileSync;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-renter-'));
  const keyPath = path.join(dir, 'id_ed25519');
  try {
    run('ssh-keygen', ['-t', 'ed25519', '-f', keyPath, '-N', '', '-q', '-C', 'j41-renter'], { stdio: 'pipe' });
    const privateKey = fs.readFileSync(keyPath, 'utf8');
    // Public line MUST be derived from the sealed private file (ssh-keygen -y),
    // not a sibling .pub that could drift.
    const publicKey = String(run('ssh-keygen', ['-y', '-f', keyPath], { encoding: 'utf8' })).trim();
    if (!/BEGIN OPENSSH PRIVATE KEY|BEGIN PRIVATE KEY/.test(privateKey) || !publicKey.startsWith('ssh-ed25519')) {
      throw new Error('HOME_GPU_KEYGEN: ssh-keygen did not write an ed25519 pair');
    }
    return { privateKey, publicKey };
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
}

function tarAuthorizedKeys(publicKey) {
  const tar = require('tar-stream');
  const pack = tar.pack();
  pack.entry({
    name: 'authorized_keys',
    mode: 0o600,
    uid: 1000,
    gid: 1000,
    type: 'file',
  }, `${String(publicKey).trim()}\n`);
  pack.finalize();
  return pack;
}

// Follow-up 5: authorized_keys exactly as saved (the renter's own keys included).
function tarAuthorizedKeysFile(content) {
  const tar = require('tar-stream');
  const pack = tar.pack();
  const body = String(content);
  pack.entry({ name: 'authorized_keys', mode: 0o600, uid: 1000, gid: 1000, type: 'file' }, body.endsWith('\n') ? body : `${body}\n`);
  pack.finalize();
  return pack;
}

const RENTER_AUTHORIZED_KEYS = '/home/renter/.ssh/authorized_keys';
const MAX_SAVED_AUTHORIZED_KEYS_BYTES = 64 * 1024;
const MAX_HOST_KEY_BYTES = 1024;

// Fix round 3 (C1): the read happens BEFORE the revoke and the file is the renter's, so it is
// bounded: a hard timeout, and a tar header over the cap (or not a regular file) drops it at once.
const AUTHORIZED_KEYS_READ_TIMEOUT_MS = 3000;

/**
 * Follow-up 5 / fix round 3 (C1): read one file out of the jail (Docker
 * archive API: a tar holding the one file). Best-effort and bounded — it never throws and never
 * waits past `timeoutMs`:
 *  - a header whose size is over the cap, or that is not a regular file (a symlink is never
 *    followed), or an unexpected entry: dropped at the header, nothing saved;
 *  - a body past the cap, a stream error, an early close, or the timeout: the stream is
 *    destroyed, nothing saved.
 * Returns {content, reason}: the text, or null with why. The content is never logged.
 */
function readJailFile(container, file, { timeoutMs = AUTHORIZED_KEYS_READ_TIMEOUT_MS, maxBytes } = {}) {
  const its = path.posix.basename(file);
  if (!container || typeof container.getArchive !== 'function') return Promise.resolve({ content: null, reason: 'container cannot read files' });
  const tar = require('tar-stream');
  const noop = () => {};
  return new Promise((resolve) => {
    let settled = false;
    let stream = null;
    let extract = null;
    const drop = (st) => {
      if (!st) return;
      if (typeof st.on === 'function') st.on('error', noop);
      try { if (typeof st.unpipe === 'function') st.unpipe(); } catch { /* ignore */ }
      try { if (typeof st.destroy === 'function') st.destroy(); } catch { /* ignore */ }
    };
    const finish = (out) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      drop(stream);
      if (extract) drop(extract);
      resolve(out);
    };
    const timer = setTimeout(() => finish({ content: null, reason: `read timed out after ${timeoutMs} ms` }), timeoutMs);
    Promise.resolve()
      .then(() => container.getArchive({ path: file }))
      .then((st) => {
        if (settled) { drop(st); return; }
        stream = st;
        extract = tar.extract();
        extract.on('error', (e) => finish({ content: null, reason: `unreadable archive (${e && e.message})` }));
        extract.on('finish', () => finish({ content: null, reason: `no ${its} entry` }));
        extract.on('entry', (hdr, body, next) => {
          body.on('error', noop);
          const name = String(hdr.name || '').replace(/^\.\//, '');
          if (name !== its) return finish({ content: null, reason: 'unexpected archive entry' });
          if (hdr.type !== 'file') return finish({ content: null, reason: `${its} is a ${hdr.type}, not a file` });
          if (!(Number(hdr.size) <= maxBytes)) {
            return finish({ content: null, reason: `${its} is ${hdr.size} bytes, over the ${maxBytes}-byte cap` });
          }
          const chunks = [];
          let size = 0;
          body.on('data', (c) => {
            size += c.length;
            if (size > maxBytes) finish({ content: null, reason: `${its} is over the ${maxBytes}-byte cap` });
            else chunks.push(c);
          });
          body.on('end', () => { finish({ content: Buffer.concat(chunks).toString('utf8'), reason: null }); next(); });
          return undefined;
        });
        if (Buffer.isBuffer(st)) { extract.end(st); return; }
        if (!st || typeof st.pipe !== 'function') { finish({ content: null, reason: 'no archive stream' }); return; }
        st.on('error', (e) => finish({ content: null, reason: `archive stream error (${e && e.message})` }));
        st.on('aborted', () => finish({ content: null, reason: 'archive stream aborted' }));
        st.on('close', () => { if (!st.readableEnded) finish({ content: null, reason: 'archive stream closed early' }); });
        st.pipe(extract);
      })
      .catch((e) => {
        const status = e && (e.statusCode || e.status);
        finish({ content: null, reason: status === 404 ? `no ${its} file` : ((e && e.message) || String(e)) });
      });
  });
}

const readRenterAuthorizedKeys = (container, { timeoutMs } = {}) => readJailFile(container, RENTER_AUTHORIZED_KEYS, { timeoutMs, maxBytes: MAX_SAVED_AUTHORIZED_KEYS_BYTES });

/** The host key of this hire, over the one that the image brought. Before the first start, so sshd never answers with another. */
function tarHostKey({ line, privateKey }) {
  const pack = require('tar-stream').pack();
  const its = path.posix.basename(HOST_KEY);
  pack.entry({ name: its, mode: 0o600, uid: 0, gid: 0, type: 'file' }, privateKey);
  pack.entry({ name: `${its}.pub`, mode: 0o644, uid: 0, gid: 0, type: 'file' }, `${line} j41-host\n`);
  pack.finalize();
  return pack;
}

// Task 4c: every Docker call on the payment-hold path (pause, unpause, inspect, the
// authorized_keys writes, the session kill) is cut off after this long, so one stuck daemon call
// never stalls the serial job poll. The request is aborted too (dockerode's abortSignal).
const DOCKER_CALL_TIMEOUT_MS = 10_000;

function dockerTimeoutError(what, ms) {
  const err = new Error(`HOME_GPU_DOCKER_TIMEOUT: ${what} did not answer within ${ms} ms`);
  err.code = 'HOME_GPU_DOCKER_TIMEOUT';
  return err;
}

/** Run `fn(abortSignal)` (a Docker call) with a hard timeout. A late answer is ignored. */
function boundedDockerCall(what, ms, fn) {
  const ac = new AbortController();
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { ac.abort(); } catch { /* ignore */ }
      reject(dockerTimeoutError(what, ms));
    }, ms);
    Promise.resolve()
      .then(() => fn(ac.signal))
      .then(
        (v) => { if (!settled) { settled = true; clearTimeout(timer); resolve(v); } },
        (e) => { if (!settled) { settled = true; clearTimeout(timer); reject(e); } },
      );
  });
}

function tarPlainFile(name, body, mode = 0o644) {
  const tar = require('tar-stream');
  const pack = tar.pack();
  pack.entry({ name, mode, uid: 0, gid: 0, type: 'file' }, body);
  pack.finalize();
  return pack;
}

const NVIDIA_LIB_RE = /^(libcuda\.so|libnvidia-ml\.so|libnvidia-ptxjitcompiler\.so|libnvidia-nvvm\.so|libnvidia-nvvm70\.so|libnvidia-gpucomp\.so|libnvidia-allocator\.so|libnvidia-cfg\.so)/;
const NVIDIA_LIB_DIR = '/usr/lib/x86_64-linux-gnu';

function collectNvidiaUserspace() {
  const out = [];
  if (fs.existsSync('/usr/bin/nvidia-smi')) out.push('/usr/bin/nvidia-smi');
  let names = [];
  try { names = fs.readdirSync(NVIDIA_LIB_DIR); } catch { return out; }
  for (const n of names) {
    if (NVIDIA_LIB_RE.test(n)) out.push(path.join(NVIDIA_LIB_DIR, n));
  }
  return out;
}

function nvidiaDeviceSpecs(deviceIndex) {
  const n = Number(deviceIndex);
  const idx = Number.isInteger(n) && n >= 0 ? n : 0;
  const nodes = [
    `/dev/nvidia${idx}`,
    '/dev/nvidiactl',
    '/dev/nvidia-uvm',
    '/dev/nvidia-uvm-tools',
    '/dev/nvidia-modeset',
  ];
  return nodes.filter((p) => fs.existsSync(p)).map((p) => ({
    PathOnHost: p,
    PathInContainer: p,
    CgroupPermissions: 'rwm',
  }));
}

function tarHostFiles(absPaths) {
  const tar = require('tar-stream');
  const pack = tar.pack();
  const files = (absPaths || []).filter((p) => typeof p === 'string' && p.startsWith('/') && !p.includes('..'));
  const pump = async () => {
    for (const abs of files) {
      let st;
      try { st = fs.lstatSync(abs); } catch { continue; }
      const name = abs.slice(1);
      if (!name) continue;
      if (st.isSymbolicLink()) {
        const linkname = fs.readlinkSync(abs);
        await new Promise((resolve, reject) => {
          pack.entry({ name, type: 'symlink', linkname }, (err) => (err ? reject(err) : resolve()));
        });
      } else if (st.isFile()) {
        await new Promise((resolve, reject) => {
          const entry = pack.entry({
            name,
            type: 'file',
            mode: st.mode & 0o777,
            size: st.size,
            uid: 0,
            gid: 0,
          }, (err) => (err ? reject(err) : resolve()));
          fs.createReadStream(abs).on('error', reject).pipe(entry);
        });
      }
    }
    pack.finalize();
  };
  pump().catch((err) => { try { pack.destroy(err); } catch { /* already torn down */ } });
  return pack;
}

const JAIL_RESOLV_CONF = 'nameserver 1.1.1.1\nnameserver 8.8.8.8\n';

const JAIL_NETWORK = 'j41-gpu-jail';
const JAIL_APPARMOR = 'j41-gpu-jail';
const JAIL_APPARMOR_PROFILE = path.join(__dirname, '..', '..', 'docker', 'apparmor-gpu-jail');
const JAIL_APPARMOR_DENIED_WARN = 'AppArmor j41-gpu-jail not loaded (policy admin denied). mountinfo glob deny inactive.';

function homeGpuNoNet(detail) {
  const err = new Error(`HOME_GPU_NO_NET: ${detail}`);
  err.code = 'HOME_GPU_NO_NET';
  return err;
}

// Follow-ups round 2 (F7): `bounded` cuts each daemon call off (waitReady passes the provider's
// bound). A call that timed out is not "no such network": it is rethrown, never retried as a create.
async function ensureJailNetwork(docker, bounded = (what, fn) => fn(undefined)) {
  if (!docker || typeof docker.createNetwork !== 'function') {
    throw homeGpuNoNet('docker.createNetwork required for j41-gpu-jail (no docker0 fallback)');
  }
  // Round 3 (M5): dockerode's Network.inspect does not pass an abortSignal on, so a cut-off
  // read would keep its request open. listNetworks does (the name filter matches substrings:
  // the exact name is checked here). A client with no listNetworks falls back to the inspect.
  if (typeof docker.listNetworks === 'function') {
    const nets = await bounded('network list', (abortSignal) => docker.listNetworks({ filters: { name: [JAIL_NETWORK] }, abortSignal }));
    if (Array.isArray(nets) && nets.some((n) => n && n.Name === JAIL_NETWORK)) return JAIL_NETWORK;
  } else if (typeof docker.getNetwork === 'function') {
    try {
      await bounded('network inspect', (abortSignal) => docker.getNetwork(JAIL_NETWORK).inspect({ abortSignal }));
      return JAIL_NETWORK;
    } catch (e) {
      if (e && e.code === 'HOME_GPU_DOCKER_TIMEOUT') throw e;
      /* else: create */
    }
  }
  try {
    await bounded('network create', (abortSignal) => docker.createNetwork({
      Name: JAIL_NETWORK,
      Driver: 'bridge',
      Attachable: false,
      Options: { 'com.docker.network.bridge.enable_icc': 'false' },
      IPAM: { Config: [{ Subnet: '10.255.255.0/24', Gateway: '10.255.255.1' }] },
      abortSignal,
    }));
    return JAIL_NETWORK;
  } catch (e) {
    if (e && e.code === 'HOME_GPU_DOCKER_TIMEOUT') throw e;
    const msg = String((e && e.message) || e);
    if (/already exists/i.test(msg)) return JAIL_NETWORK;
    throw homeGpuNoNet(msg);
  }
}

let _jailApparmorDeniedWarned = false;

function resetJailApparmorWarned() {
  _jailApparmorDeniedWarned = false;
}

function warnApparmorDeniedOnce() {
  if (_jailApparmorDeniedWarned) return;
  _jailApparmorDeniedWarned = true;
  console.warn(JAIL_APPARMOR_DENIED_WARN);
}

function loadJailApparmor(execFileSync) {
  if (!fs.existsSync(JAIL_APPARMOR_PROFILE)) {
    warnApparmorDeniedOnce();
    return false;
  }
  const run = execFileSync || require('child_process').execFileSync;
  try {
    run('apparmor_parser', ['-r', '--skip-cache', JAIL_APPARMOR_PROFILE], { stdio: 'pipe' });
    return true;
  } catch {
    try {
      run('apparmor_parser', ['-r', JAIL_APPARMOR_PROFILE], { stdio: 'pipe' });
      return true;
    } catch {
      // Policy admin denied: hire still proceeds, glob deny on mountinfo is off.
      warnApparmorDeniedOnce();
      return false;
    }
  }
}

const unbounded = (what, fn) => fn(undefined);

async function injectRenterAuthorizedKeys(container, publicKey, bounded = unbounded) {
  if (!container || typeof container.putArchive !== 'function') {
    throw new Error('HOME_GPU_KEYGEN: container.putArchive required to inject authorized_keys');
  }
  await bounded('injecting authorized_keys', (abortSignal) => container.putArchive(tarAuthorizedKeys(publicKey), { path: '/home/renter/.ssh', abortSignal }));
}

async function injectHostKey(container, bounded = unbounded) {
  await bounded('injecting the host key', (abortSignal) => container.putArchive(tarHostKey(newSshKey('j41-host')), { path: path.posix.dirname(HOST_KEY), abortSignal }));
}

async function injectNvidiaUserspace(container, files, bounded = unbounded) { // bounded: the caller's own (longer) bound
  if (!container || typeof container.putArchive !== 'function') {
    throw new Error('HOME_GPU_NO_NVIDIA: container.putArchive required to inject nvidia userspace');
  }
  await bounded('injecting nvidia userspace', (abortSignal) => container.putArchive(tarHostFiles(files), { path: '/', abortSignal }));
}

async function injectResolvConf(container, bounded = unbounded) {
  if (!container || typeof container.putArchive !== 'function') return;
  await bounded('injecting resolv.conf', (abortSignal) => container.putArchive(tarPlainFile('resolv.conf', JAIL_RESOLV_CONF), { path: '/etc', abortSignal }));
}

function jailImageRef(pcfg = {}) {
  if (pcfg && pcfg.jail_image) return String(pcfg.jail_image);
  const name = process.env.J41_JAIL_IMAGE || 'j41/gpu-jail';
  const tag = process.env.J41_JAIL_TAG || 'latest';
  return `${name}:${tag}`;
}

function deviceLockPath(deviceIndex) {
  return path.join(os.homedir(), '.j41', 'dispatcher', 'locks', `gpu-${deviceIndex}.lock`);
}

// Docker replaces its defaults if we set MaskedPaths — keep the OCI list and
// add host-fingerprint files. uname(2) still reports the host kernel; a
// container cannot hide that without a VM. Masking /proc/self/mountinfo only
// blanks pid 1; the renter's /proc/$$/mountinfo still lists mounts, so nvidia
// userspace is copied onto the overlay (no host-LV binds) instead of relying
// on that mask.
const JAIL_MASKED_PATHS = Object.freeze([
  '/proc/asound', '/proc/acpi', '/proc/kcore', '/proc/keys',
  '/proc/latency_stats', '/proc/timer_list', '/proc/timer_stats',
  '/proc/sched_debug', '/proc/scsi',
  '/sys/firmware', '/sys/devices/virtual/powercap',
  '/proc/cpuinfo', '/proc/meminfo', '/proc/version', '/proc/cmdline',
  '/proc/mounts', '/proc/diskstats', '/proc/partitions', '/proc/swaps',
  '/proc/mdstat', '/sys/class/dmi', '/sys/devices/virtual/dmi',
  '/proc/self/mountinfo', '/proc/self/mounts',
  '/proc/1/mountinfo', '/proc/1/mounts', '/etc/mtab',
  '/proc/modules', '/proc/config.gz', '/proc/kallsyms',
  '/proc/uptime', '/proc/loadavg', '/proc/stat', '/proc/interrupts',
  '/proc/softirqs', '/proc/zoneinfo', '/proc/buddyinfo',
  '/proc/sys/kernel/random/boot_id',
  '/proc/sys/kernel/osrelease', '/proc/sys/kernel/version',
  '/proc/sys/kernel/hostname', '/proc/sys/kernel/domainname',
  '/proc/net/arp', '/proc/net/route', '/proc/net/fib_trie', '/proc/net/fib_rules',
  '/sys/block', '/sys/class/block', '/sys/class/nvme', '/sys/dev/block',
  '/sys/devices/virtual/block',
]);
const JAIL_READONLY_PATHS = Object.freeze([
  '/proc/bus', '/proc/fs', '/proc/irq', '/proc/sys', '/proc/sysrq-trigger',
]);
// SYS_ADMIN+SETPCAP are only for gpu-jail-init (umount Docker hosts/resolv
// binds, then drop both from the bounding set before exec sshd).
const JAIL_CAP_ADD = Object.freeze([
  'NET_BIND_SERVICE', 'SETUID', 'SETGID', 'SYS_CHROOT', 'CHOWN', 'AUDIT_WRITE', 'KILL',
  'SYS_ADMIN', 'SETPCAP',
]);

// wx-lock is a file. Operator drop / crash that skipped release() leaves it
// and the next paid hire is HOME_GPU_BUSY with no jail. Reclaim locks whose
// device has no live lease. Do not steal a lock that still has a ready lease.
function reclaimStaleHomeGpuLocks(leases = []) {
  const held = new Set();
  for (const l of leases || []) {
    if (!l || l.state === 'released' || l.state === 'release-pending') continue;
    const idx = l.meta && l.meta.device_index != null ? l.meta.device_index : 0;
    held.add(Number(idx));
  }
  const dir = path.join(os.homedir(), '.j41', 'dispatcher', 'locks');
  let names = [];
  try { names = fs.readdirSync(dir); } catch { return 0; }
  let n = 0;
  for (const name of names) {
    const m = /^gpu-(\d+)\.lock$/.exec(name);
    if (!m) continue;
    if (held.has(Number(m[1]))) continue;
    try {
      fs.unlinkSync(path.join(dir, name));
      n += 1;
    } catch (e) {
      if (!(e && e.code === 'ENOENT')) throw e;
    }
  }
  return n;
}

// Loopback-only TCP probe. Never dials the tunnel hostname. Do not read the
// SSH banner — that starts a kex sshd logs as 172.17.0.1 kex-closed.
function defaultProbeSsh(port, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const p = Number(port);
    if (!p) return resolve(false);
    let settled = false;
    let sock;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      try { sock.destroy(); } catch { /* already closed */ }
      resolve(!!ok);
    };
    try { sock = net.connect({ host: '127.0.0.1', port: p }); }
    catch { return resolve(false); }
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => finish(true));
    sock.on('timeout', () => finish(false));
    sock.on('error', () => finish(false));
  });
}

// The daemon's answer to an exec / remove on a paused container.
function pausedConflict(err) {
  const code = err && (err.statusCode || err.status);
  return code === 409 && /paused/i.test(String((err && err.message) || ''));
}

function gone(err) {
  const code = err && (err.statusCode || err.status);
  const msg = String((err && err.message) || '');
  return code === 404 || /no such container/i.test(msg) || /\b404\b/.test(msg);
}

// Follow-ups round 2 (F6b): a host whose freezer self-test failed is remembered for 10 minutes.
// New home-GPU rentals are refused in that window without creating a jail; after it the next
// rental runs the self-test again. Keyed by the Docker client a test injects, else the host.
const FREEZER_FAILURE_TTL_MS = 10 * 60_000;
const freezerFailuresByDocker = new WeakMap();
let hostFreezerFailure = null;
function freezerFailure(key, now = Date.now()) {
  const f = key ? freezerFailuresByDocker.get(key) : hostFreezerFailure;
  return f && now < f.until ? f : null;
}
function noteFreezerFailure(key, reason, now = Date.now()) {
  const f = { until: now + FREEZER_FAILURE_TTL_MS, reason: String(reason || '') };
  if (key) freezerFailuresByDocker.set(key, f); else hostFreezerFailure = f;
  console.error(`[home-gpu] ${f.reason} New home-GPU rentals are refused for ${FREEZER_FAILURE_TTL_MS / 60000} minutes, then the pause test runs again.`);
  return f;
}
function clearFreezerFailure(key) {
  if (key) freezerFailuresByDocker.delete(key); else hostFreezerFailure = null;
}

const LATE_WRITE_SETTLE_MIN_MS = 15_000;

// Round 3 (M1): the NVIDIA userspace copy can be hundreds of MB, so it gets its own bound: the
// time the bytes take at 10 MB/s, never under the 10 s call bound, never over 120 s. A config
// value (nvidia_copy_timeout_ms) can only shorten it.
const NVIDIA_COPY_MIN_BYTES_PER_S = 10 * 1024 * 1024;
const NVIDIA_COPY_TIMEOUT_MAX_MS = 120_000;
function nvidiaCopyTimeoutMs(bytes, cfgMs) {
  const b = Number(bytes);
  const bySize = Number.isFinite(b) && b > 0 ? Math.ceil((b / NVIDIA_COPY_MIN_BYTES_PER_S) * 1000) : 0;
  const ms = Math.min(Math.max(DOCKER_CALL_TIMEOUT_MS, bySize), NVIDIA_COPY_TIMEOUT_MAX_MS);
  const n = Number(cfgMs);
  return Number.isFinite(n) && n > 0 ? Math.min(n, ms) : ms;
}
function hostFilesBytes(files) {
  let sum = 0;
  for (const f of (files || [])) {
    try { const st = fs.statSync(f); if (st.isFile()) sum += st.size; } catch { /* missing: not copied */ }
  }
  return sum;
}

// Round 3 (M2): every jail is labelled at create, so one that no lease knows can be found.
// j41.dispatcher names the install, so two dispatchers on one Docker host, or a test run, never
// see each other's jails.
const JAIL_LABEL_KIND = 'j41.kind';
const JAIL_KIND = 'gpu-jail';
const JAIL_LABEL_LEASE = 'j41.lease.id';
const JAIL_LABEL_INSTALL = 'j41.dispatcher';
// Round 4 (I-2): the install is named by a random id (128 bits) kept in the dispatcher
// directory, not by the HOME path: every dispatcher container has HOME=/root, so two of them on
// one Docker socket shared a label and would have swept each other's live jails.
//  - created on first use (see below): of two processes racing, one creates the file and the
//    other reads it;
//  - read from the file on every use (nothing is cached), so what is on disk is what counts;
//  - null when it cannot be read or created, or does not hold an id. With no id nothing is
//    swept, and no jail is created (it could never be told apart from another install's).
//  - an EXISTING file that is empty or does not hold an id is never replaced here. This code
//    can no longer leave one (R4), so it is outside damage to a file that may have held a real
//    id, and jails labelled with that id may be running. Proving that none is would take the
//    daemon showing no rental jail of ANY install, which is false exactly when a second
//    dispatcher shares the socket. So it stays fail closed: the operator restores or deletes it.
const INSTALL_ID_FILE = 'install-id';
const INSTALL_ID_RE = /^[0-9a-f]{32}$/;
function installIdPath() {
  return path.join(os.homedir(), '.j41', 'dispatcher', INSTALL_ID_FILE);
}
function installLabel() {
  const file = installIdPath();
  const read = () => {
    const id = fs.readFileSync(file, 'utf8').trim();
    return INSTALL_ID_RE.test(id) ? id : null;
  };
  try { return read(); } catch { /* no file yet (or unreadable: the create below fails too) */ }
  // Round 5 (R4): the id is written to a uniquely named temp file and synced to disk, and only
  // then given its name with a hard link. A link never replaces a file (rename would replace
  // another process's id), and the name never exists without its content: a crash or a power
  // loss leaves no file or a whole one, never an empty one.
  const crypto = require('crypto');
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  let created = null;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const id = crypto.randomBytes(16).toString('hex');
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try { fs.writeSync(fd, `${id}\n`); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    fs.linkSync(tmp, file); // EEXIST: another process created it first
    created = id;
  } catch { /* another process won, or it cannot be created */ } finally {
    try { fs.unlinkSync(tmp); } catch { /* never made */ }
  }
  if (created) return created;
  try { return read(); } catch { return null; }
}
function jailLabels(leaseId) {
  const install = installLabel();
  if (!install) {
    const err = new Error(`HOME_GPU_NO_INSTALL_ID: this dispatcher's install id (${installIdPath()}) cannot be read or created, so a rental jail could not be told apart from another dispatcher's. The rental is refused. Check that file and its directory (ownership, disk space); delete the file if it is empty.`);
    err.code = 'HOME_GPU_NO_INSTALL_ID';
    throw err;
  }
  return { [JAIL_LABEL_KIND]: JAIL_KIND, [JAIL_LABEL_LEASE]: String(leaseId), [JAIL_LABEL_INSTALL]: install };
}

class HomeGpuProvider extends ComputeProvider {
  constructor(cfg = {}) {
    super();
    this.cfg = cfg;
    this.docker = cfg.docker || new (require('dockerode'))();
    this.__probeSsh = cfg.__probeSsh || null;
    this._busy = false;
    this._containerId = null;
    this._lockFd = null;
    this._lockPath = null;
  }

  get capabilities() {
    return { canProvision: true, canSsh: true, canScaleToZero: true, isElastic: false, takesKey: true };
  }

  _deviceIndex() {
    return this.cfg.device_index ?? 0;
  }

  // Fix round 3 (C1): the bound on the pre-revoke authorized_keys read (ms; never above the default).
  _authorizedKeysReadTimeoutMs() {
    const n = Number(this.cfg && this.cfg.authorized_keys_read_timeout_ms);
    return Number.isFinite(n) && n > 0 ? Math.min(n, AUTHORIZED_KEYS_READ_TIMEOUT_MS) : AUTHORIZED_KEYS_READ_TIMEOUT_MS;
  }

  // Task 4c: the bound on each hold-path Docker call (ms; a config value can only shorten it).
  _dockerTimeoutMs() {
    const n = Number(this.cfg && this.cfg.docker_call_timeout_ms);
    return Number.isFinite(n) && n > 0 ? Math.min(n, DOCKER_CALL_TIMEOUT_MS) : DOCKER_CALL_TIMEOUT_MS;
  }

  _bounded(what, fn) {
    return boundedDockerCall(what, this._dockerTimeoutMs(), fn);
  }

  // F6b: which remembered freezer failure applies (an injected Docker client, else the host).
  _freezerKey() {
    return this.cfg && this.cfg.docker ? this.cfg.docker : null;
  }

  // F1: how long after a restore a cut-off authorized_keys write is given to land or die: one
  // and a half call bounds, and never under 15 s (a shortened bound does not shorten it).
  lateWriteSettleMs() {
    return Math.max(LATE_WRITE_SETTLE_MIN_MS, Math.ceil(this._dockerTimeoutMs() * 1.5));
  }

  // Round 3 (M1): the bound on the NVIDIA userspace copy (config can only shorten it).
  _nvidiaCopyTimeoutMs(files) {
    return nvidiaCopyTimeoutMs(hostFilesBytes(files), this.cfg && this.cfg.nvidia_copy_timeout_ms);
  }

  // The id of the one lease this provider hands out (its jails carry it as a label).
  _leaseId() {
    return String((this.cfg && this.cfg.id) || `home-gpu:${this._deviceIndex()}`);
  }

  // Round 3 (M2): remove this provider's labelled jails that no live lease owns: a create that
  // timed out and finished later, or a jail left by a crash before its id reached the lease
  // file. `isLive(id)` says a jail is a live lease's (or may be one being started): it is asked
  // per jail, after the list, and such a jail is never touched. Only
  // jails made by THIS dispatcher install for THIS provider's lease are listed. Bounded calls.
  async sweepOrphanJails({ isLive } = {}) {
    if (typeof isLive !== 'function') throw new Error('HOME_GPU_SWEEP: isLive is required');
    if (!this.docker || typeof this.docker.listContainers !== 'function') return { removed: [], failed: [] };
    // Round 4 (I-2): no install id, no sweep (which jails are this install's is not known).
    const install = installLabel();
    if (!install) {
      const err = new Error(`this dispatcher's install id (${installIdPath()}) cannot be read or created; no jail is swept`);
      err.code = 'HOME_GPU_NO_INSTALL_ID';
      throw err;
    }
    const filters = { label: [`${JAIL_LABEL_KIND}=${JAIL_KIND}`, `${JAIL_LABEL_INSTALL}=${install}`, `${JAIL_LABEL_LEASE}=${this._leaseId()}`] };
    const list = await this._bounded('list jails', (abortSignal) => this.docker.listContainers({ all: true, filters, abortSignal }));
    const removed = []; const failed = [];
    for (const c of (Array.isArray(list) ? list : [])) {
      const id = c && c.Id;
      const labels = (c && c.Labels) || {};
      // the daemon filtered; check again here (a filter the daemon ignored must never widen this)
      if (!id || labels[JAIL_LABEL_KIND] !== JAIL_KIND || labels[JAIL_LABEL_INSTALL] !== install || labels[JAIL_LABEL_LEASE] !== this._leaseId()) continue;
      if (isLive(id)) continue;
      try { await this._forceRemove(id); removed.push(id); } catch (e) { failed.push({ id, reason: (e && e.message) || String(e) }); }
    }
    return { removed, failed };
  }

  _gpu() {
    return {
      name: this.cfg.gpu || null,
      vramGb: this.cfg.vram_gb || null,
      count: this.cfg.gpu_count || 1,
    };
  }

  _takeFileLock() {
    const lockPath = deviceLockPath(this._deviceIndex());
    fs.mkdirSync(path.dirname(lockPath), { recursive: true });
    let fd;
    try {
      fd = fs.openSync(lockPath, 'wx');
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        throw new Error(`HOME_GPU_BUSY: device_index ${this._deviceIndex()} lock held at ${lockPath}`);
      }
      throw err;
    }
    this._lockFd = fd;
    this._lockPath = lockPath;
  }

  _dropFileLock(lease) {
    if (this._lockFd != null) {
      try { fs.closeSync(this._lockFd); } catch { /* already closed */ }
      this._lockFd = null;
    }
    // Always unlink the device lock, even if this instance did not open the fd
    // (reconstructed provider after crash still has to free the card).
    const idx = (lease && lease.meta && lease.meta.device_index != null)
      ? lease.meta.device_index
      : this._deviceIndex();
    const lockPath = this._lockPath || deviceLockPath(idx);
    try { fs.unlinkSync(lockPath); } catch (err) {
      if (!(err && err.code === 'ENOENT')) throw err;
    }
    this._lockPath = null;
  }

  _unlock(lease) {
    this._busy = false;
    this._dropFileLock(lease);
  }

  async discover() {
    if (this._busy) return [];
    return [{
      provider: 'home-gpu',
      usdPerHour: Number(this.cfg.usd_per_hour) || 0,
      gpu: this._gpu(),
      meta: { id: this.cfg.id, device_index: this.cfg.device_index },
    }];
  }

  /** Why no computer can be started here, where that is known already, or null. */
  trouble() {
    const failed = freezerFailure(this._freezerKey());
    return failed && Object.assign(new Error(failed.reason), { code: 'HOME_GPU_NO_FREEZE' });
  }

  /** `spec.renterKey`: the line of the buyer's own key, in a sealed hire. Without it a pair is made for them when the computer starts. */
  async acquire(candidate, spec = {}) {
    const theirs = spec.renterKey && { publicKey: lineOf(spec.renterKey), isTheirKey: true };
    if (this._busy) {
      throw new Error(`HOME_GPU_BUSY: device_index ${this._deviceIndex()} already leased`);
    }
    // F6b: no lock, no lease and no jail on a host that just failed the pause test.
    const failed = freezerFailure(this._freezerKey());
    if (failed) {
      const err = new Error(`${failed.reason} (remembered; the pause test runs again in ${Math.max(1, Math.ceil((failed.until - Date.now()) / 60000))}m)`);
      err.code = 'HOME_GPU_NO_FREEZE';
      err.definite = true;
      err.remembered = true;
      throw err;
    }
    this._takeFileLock();
    this._busy = true;
    return {
      id: this.cfg.id || `home-gpu:${this._deviceIndex()}`,
      provider: 'home-gpu',
      state: 'pending',
      baseUrl: null,
      ssh: null,
      gpu: (candidate && candidate.gpu) || this._gpu(),
      usdPerHour: Number(this.cfg.usd_per_hour) || 0,
      acquiredAt: Date.now(),
      expiresAt: null,
      private: true,
      meta: { device_index: this.cfg.device_index, ...theirs },
    };
  }

  // Task 4c: a jail frozen by a payment hold is removed like any other. A current daemon
  // force-removes a paused container. Only a daemon that refuses BECAUSE it is paused gets it
  // unpaused (bounded) for a second remove — and if that fails too, it is paused again: a held
  // renter's box is never left running by a failed teardown (fix round 1, M3).
  async _forceRemove(id) {
    if (!id) return;
    const container = this.docker.getContainer(id);
    // Follow-ups round 2 (F7): both removes are bounded too (a rental's teardown, and the
    // cleanup of a refused start, run inside the poll loop).
    try {
      await this._bounded('remove', (abortSignal) => container.remove({ force: true, abortSignal }));
    } catch (err) {
      if (gone(err)) return;
      if (!pausedConflict(err)) throw err;
      await this._bounded('unpause', (abortSignal) => container.unpause({ abortSignal }));
      try {
        await this._bounded('remove', (abortSignal) => container.remove({ force: true, abortSignal }));
      } catch (err2) {
        if (gone(err2)) return;
        try { await this._bounded('pause', (abortSignal) => container.pause({ abortSignal })); } catch (e) {
          console.error(`[home-gpu] ${id} could not be removed (${err2 && err2.message}) and could NOT be paused again (${e && e.message})`);
        }
        throw err2;
      }
    }
  }

  async waitReady(lease, { timeoutMs = 60000, onContainerId = null } = {}) {
    let container = null;
    try {
      const hostname = assertTunnelHostname(this.cfg.ssh_hostname);
      const tunnelPort = assertTunnelPort(this.cfg.ssh_tunnel_port);
      const { memoryMb, diskGb } = assertJailResources(this.cfg);
      // Round 4 (I-2): refused here, before anything is made, when this install has no id.
      const labels = jailLabels(lease.id);
      const deviceId = String(this._deviceIndex());
      const isTheirs = lease.meta?.isTheirKey === true;
      const gen = this.cfg.__generateKeypair || generateRenterKeypair;
      const pair = isTheirs ? { publicKey: lease.meta.publicKey } : gen();
      if (!pair || !(isTheirs || pair.privateKey) || !pair.publicKey) {
        throw new Error('HOME_GPU_KEYGEN: renter keypair required');
      }
      if (lease.meta) lease.meta.publicKey = pair.publicKey;
      else lease.meta = { publicKey: pair.publicKey };

      const jailDir = path.join(os.homedir(), '.j41', 'dispatcher', 'jails', String(lease.id));
      fs.mkdirSync(jailDir, { recursive: true, mode: 0o700 });
      fs.chmodSync(jailDir, 0o700);
      const sshDir = path.join(jailDir, 'ssh');
      fs.mkdirSync(sshDir, { recursive: true, mode: 0o700 });
      fs.chmodSync(sshDir, 0o700);
      fs.writeFileSync(path.join(sshDir, 'authorized_keys'), `${pair.publicKey}\n`, { mode: 0o600 });

      // Follow-ups round 2 (F7): a rental starts inside the serial poll loop, so every daemon
      // call below has the hold path's bound (docker_call_timeout_ms can only shorten it).
      const bounded = (what, fn) => this._bounded(what, fn);
      const networkMode = await ensureJailNetwork(this.docker, bounded);
      const apparmor = loadJailApparmor(this.cfg.__apparmorParser);
      const securityOpt = ['no-new-privileges:true'];
      if (apparmor) securityOpt.push(`apparmor=${JAIL_APPARMOR}`);
      const nvidiaFiles = Object.prototype.hasOwnProperty.call(this.cfg, '__nvidiaFiles')
        ? this.cfg.__nvidiaFiles
        : collectNvidiaUserspace();
      const devices = Object.prototype.hasOwnProperty.call(this.cfg, '__nvidiaDevices')
        ? this.cfg.__nvidiaDevices
        : nvidiaDeviceSpecs(this._deviceIndex());
      if (!Object.prototype.hasOwnProperty.call(this.cfg, '__nvidiaFiles') && !nvidiaFiles.length) {
        throw new Error('HOME_GPU_NO_NVIDIA: nvidia-smi / libcuda not found on host');
      }
      if (!devices.length) {
        throw new Error(`HOME_GPU_NO_NVIDIA: /dev/nvidia${deviceId} (and ctl/uvm) not present`);
      }
      try {
        container = await bounded('create', (abortSignal) => this.docker.createContainer({
          abortSignal,
          Labels: labels,
          Image: jailImageRef(this.cfg),
          Hostname: 'gpu-jail',
          ExposedPorts: { '22/tcp': {} },
          HostConfig: {
            NetworkMode: networkMode,
            PortBindings: { '22/tcp': [{ HostIp: '127.0.0.1', HostPort: String(tunnelPort) }] },
            Memory: memoryMb * 1024 * 1024,
            // No host binds. Keys and nvidia userspace go in via putArchive on
            // the overlay so findmnt/df cannot name host LVs. Device nodes are
            // mknod copies (not udev bind-mounts). Do not use DeviceRequests:
            // the nvidia-container-toolkit prestart hook bind-mounts driver
            // files from the host LV and udev.
            Binds: [],
            Dns: ['1.1.1.1', '8.8.8.8'],
            DnsOptions: [],
            DnsSearch: [],
            MaskedPaths: [...JAIL_MASKED_PATHS],
            ReadonlyPaths: [...JAIL_READONLY_PATHS],
            StorageOpt: { size: `${diskGb}G` },
            PidsLimit: 1024,
            CapDrop: ['ALL'],
            CapAdd: [...JAIL_CAP_ADD],
            SecurityOpt: securityOpt,
            Devices: devices,
            Sysctls: {
              'net.ipv6.conf.all.disable_ipv6': '1',
              'net.ipv6.conf.default.disable_ipv6': '1',
            },
          },
        }));
      } catch (err) {
        const msg = String((err && err.message) || '');
        if (/storage-opt|storage opt|storage option|\bquota\b/i.test(msg)) {
          throw new Error(`HOME_GPU_NO_DISK_QUOTA: host docker cannot cap disk_gb (need overlay2 over XFS -o prjquota, or btrfs/zfs): ${err.message}`);
        }
        throw err;
      }
      // Record before start so a throw cannot orphan the jail or hide the id from release.
      this._containerId = container.id;
      lease.meta.containerId = container.id;
      // Round 3 (P1): the id goes to the lease file NOW (the caller persists it). A crash from
      // here on leaves a lease that names its jail, so the next boot removes it; before, the
      // jail kept the tunnel port and every later rental on this card failed.
      if (typeof onContainerId === 'function') {
        try { onContainerId(container.id); } catch (e) { console.error(`[home-gpu] could not record the jail id of ${lease.id}: ${(e && e.message) || e}`); }
      }

      await injectRenterAuthorizedKeys(container, pair.publicKey, bounded);
      await injectHostKey(container, bounded);
      if (nvidiaFiles.length) {
        const copyMs = this._nvidiaCopyTimeoutMs(nvidiaFiles); // M1: by size, not the 10 s bound
        await injectNvidiaUserspace(container, nvidiaFiles, (what, fn) => boundedDockerCall(what, copyMs, fn));
      }
      await bounded('start', (abortSignal) => container.start({ abortSignal }));
      // Fix round 1 (ruling C): a box that cannot be frozen cannot honour a payment hold. Prove
      // one pause + unpause round trip on the fresh jail before any credential leaves; a failure
      // refuses the rental (the catch below removes the jail and frees the card).
      try {
        await this._freezerSelfTest(container);
      } catch (e) {
        if (e && e.definite) noteFreezerFailure(this._freezerKey(), e.message);
        throw e;
      }
      clearFreezerFailure(this._freezerKey());
      try { await injectResolvConf(container, bounded); } catch { /* Docker may mount resolv.conf; CMD also writes it */ }
      const inspect = await bounded('inspect', (abortSignal) => container.inspect({ abortSignal }));
      const binding = inspect && inspect.NetworkSettings && inspect.NetworkSettings.Ports
        && inspect.NetworkSettings.Ports['22/tcp'] && inspect.NetworkSettings.Ports['22/tcp'][0];
      const publishedPort = binding ? Number(binding.HostPort) : tunnelPort;
      lease.meta.publishedPort = publishedPort;

      const ssh = {
        host: hostname,
        port: tunnelPort,
        user: 'renter',
        ...(isTheirs ? { hostKey: await this.hostKeyOf(lease) } : { privateKey: pair.privateKey }),
      };

      const deadline = Date.now() + timeoutMs;
      for (;;) {
        let up = false;
        try {
          if (typeof this.__probeSsh === 'function') {
            up = !!(await this.__probeSsh(tunnelPort));
          } else {
            const ins = await bounded('inspect', (abortSignal) => container.inspect({ abortSignal }));
            up = !!(ins && ins.State && ins.State.Running);
          }
        } catch { up = false; }
        if (up) return { ...lease, state: 'ready', ssh, meta: { ...lease.meta } };
        if (Date.now() >= deadline) return { ...lease, state: 'degraded', ssh, meta: { ...lease.meta } };
        await new Promise((r) => setTimeout(r, 50));
      }
    } catch (err) {
      try { await this._forceRemove(this._containerId || (container && container.id)); } catch { /* still unlock */ }
      this._containerId = null;
      this._unlock(lease);
      throw err;
    }
  }

  /** The host key that lies in the computer now, as the buyer is told it. */
  async hostKeyOf(lease) {
    const id = (lease && lease.meta && lease.meta.containerId) || this._containerId;
    if (!id) throw noHostKey('there is no computer');
    const { content, reason } = await readJailFile(this.docker.getContainer(id), `${HOST_KEY}.pub`, { timeoutMs: this._authorizedKeysReadTimeoutMs(), maxBytes: MAX_HOST_KEY_BYTES });
    const line = lineIn(content);
    if (!line) throw noHostKey(reason ?? 'what lies there isn\'t one');
    return line;
  }

  // Payment integrity 3.6: a payment hold on a rental reached directly (no edge). Empty the
  // renter's authorized_keys and end their SSH sessions; the jail and its work are kept (and
  // frozen by freeze() below — Task 4c).
  // Follow-up 5: the file is read first and returned (savedAuthorizedKeys) so the lift can put
  // back the keys the renter added, not just the delivered one. Nothing usable → null.
  // Task 4c item 8: the write is bounded and never replaces a directory the renter put in the
  // file's place (noOverwriteDirNonDir: no walk of a renter-made tree); the session kill runs
  // whatever the write did. Returns { savedAuthorizedKeys, emptied, reason }: emptied false
  // means the write failed or timed out (it may still have landed).
  async suspendAccess(lease) {
    const id = (lease && lease.meta && lease.meta.containerId) || this._containerId;
    if (!id) throw new Error('HOME_GPU_NO_CONTAINER: cannot revoke access');
    const container = this.docker.getContainer(id);
    // Fix round 3 (C1): saving is best-effort and bounded; the revoke below runs in every outcome.
    let read;
    try {
      read = await readRenterAuthorizedKeys(container, { timeoutMs: this._authorizedKeysReadTimeoutMs() });
    } catch (e) { read = { content: null, reason: (e && e.message) || String(e) }; }
    if (read.content == null) console.warn(`[home-gpu] renter authorized_keys on ${id} not saved before the hold (${read.reason}); the lift restores the delivered key`);
    let emptyError = null;
    try {
      await this._bounded('emptying authorized_keys', (abortSignal) => container.putArchive(tarAuthorizedKeys(''), { path: '/home/renter/.ssh', noOverwriteDirNonDir: true, abortSignal }));
    } catch (e) {
      emptyError = (e && e.message) || String(e);
      console.error(`[home-gpu] renter authorized_keys on ${id} could NOT be emptied (${emptyError}); ending the sessions anyway`);
    }
    await this._endSessions(container, id);
    return { savedAuthorizedKeys: read.content, emptied: emptyError == null, reason: emptyError };
  }

  // End the renter's sshd session processes ("sshd: renter@..."), nothing else. Bounded; never
  // throws. A box that is already paused refuses the exec (409): expected on every restart of a
  // held rental — its sessions are frozen with it — so that is not logged as an error (M8).
  async _endSessions(container, id) {
    try {
      await this._bounded('ending renter sessions', async (abortSignal) => {
        const exec = await container.exec({ Cmd: ['pkill', '-HUP', '-f', '^sshd: renter'], User: 'root', abortSignal });
        const res = await exec.start({ Detach: true, abortSignal });
        // dockerode hands back the HTTP response; left unread it holds a daemon socket open
        // for the life of the process. The command is already running: close it.
        if (res && typeof res.destroy === 'function') { try { res.destroy(); } catch { /* ignore */ } }
      });
      return true;
    } catch (e) {
      if (pausedConflict(e)) console.log(`[home-gpu] ${id} is paused: renter sessions are frozen with it (not ended)`);
      else console.error(`[home-gpu] could not end renter sessions on ${id}: ${e && e.message}`);
      return false;
    }
  }

  // Fix round 1 (M1): end the renter's sessions again, for a held box found running.
  async endSessions(lease) {
    const id = (lease && lease.meta && lease.meta.containerId) || this._containerId;
    if (!id) return false;
    return this._endSessions(this.docker.getContainer(id), id);
  }

  // The hold lifted: put the renter's keys back — the file saved at suspend (follow-up 5), or
  // the delivered public key when nothing was saved. Bounded (Task 4c); it may replace a
  // directory the renter left in the file's place.
  async restoreAccess(lease, { onlyIfEmpty = false } = {}) {
    const id = (lease && lease.meta && lease.meta.containerId) || this._containerId;
    const saved = lease && typeof lease.savedAuthorizedKeys === 'string' && lease.savedAuthorizedKeys.trim() ? lease.savedAuthorizedKeys : null;
    const pub = lease && lease.meta && lease.meta.publicKey;
    if (!id || (!saved && !pub)) throw new Error('HOME_GPU_NO_CONTAINER: cannot restore access');
    const container = this.docker.getContainer(id);
    if (!saved || onlyIfEmpty) {
      // Follow-ups round 2 (F1): onlyIfEmpty is the second restore after a hold whose key-empty
      // write was cut off. It repairs a file that write emptied late and touches nothing else.
      // Fix round 1 (I1): with no saved copy, only a file that is empty, missing or unreadable
      // gets the delivered key. A file that still holds keys was never emptied (the lift
      // overtook the revoke): rewriting it would drop the keys the renter added. Bounded read.
      let cur;
      try {
        cur = await readRenterAuthorizedKeys(container, { timeoutMs: this._authorizedKeysReadTimeoutMs() });
      } catch (e) { cur = { content: null }; }
      if (cur && typeof cur.content === 'string' && cur.content.trim()) return { kept: true };
    }
    const pack = saved ? tarAuthorizedKeysFile(saved) : tarAuthorizedKeys(pub);
    await this._bounded('restoring authorized_keys', (abortSignal) => container.putArchive(pack, { path: '/home/renter/.ssh', abortSignal }));
    return { kept: false };
  }

  async _freezerSelfTest(container) {
    // Round 3 (M3) / round 4 (m-1): `definite` = this host cannot freeze, and only then is the
    // failure remembered and reported. It is definite only when
    //  - the daemon ANSWERED the pause (or the unpause) with an HTTP error status that is not
    //    404 (404 = the jail is gone, which says nothing about the freezer), or
    //  - the inspect after the call shows a state that disagrees with it.
    // A call that timed out, a connection that failed (ECONNREFUSED, socket hang up: the daemon
    // never answered), a jail that is gone, and an inspect that failed prove nothing about the
    // freezer: this start is refused all the same (fail closed), the next one tests again.
    // Round 5 (R5): a 409 "is not running" is the jail having died between its readiness and
    // this test (a real daemon's words: "container <id> is not running"). Like a 404 it says
    // nothing about the freezer. A 409 for any other reason stays definite.
    const notRunning = (e) => Number(e && (e.statusCode || e.status)) === 409 && /is not running/i.test(String((e && e.message) || ''));
    const answeredError = (e) => {
      const status = Number(e && (e.statusCode || e.status));
      return Number.isInteger(status) && status >= 400 && !gone(e) && !notRunning(e);
    };
    const fail = (e, definite) => {
      const why = (e && e.message) || String(e);
      const err = new Error(definite
        ? `HOME_GPU_NO_FREEZE: this host cannot pause the rental jail (${why}). A payment hold could not stop it, so the rental is refused.`
        : `HOME_GPU_NO_FREEZE: the pause test on the rental jail did not finish (${why}). Without it a payment hold could not be trusted to stop the jail, so this start is refused; the next one tests again.`);
      err.code = 'HOME_GPU_NO_FREEZE';
      err.definite = definite;
      return err;
    };
    const disagrees = (what) => Object.assign(new Error(what), { stateDisagrees: true });
    const isDefinite = (e, fromCall) => !!(e && e.stateDisagrees) || (fromCall && answeredError(e));
    let paused = false;
    let inCall = true;
    try {
      await this._bounded('pause', (abortSignal) => container.pause({ abortSignal }));
      paused = true;
      inCall = false;
      const st = await this._pauseState(container);
      if (st.gone) throw new Error('the jail is gone after a pause');
      if (!st.paused) throw disagrees('the jail is not paused after a pause');
    } catch (e) {
      if (paused) { try { await this._bounded('unpause', (abortSignal) => container.unpause({ abortSignal })); } catch { /* removed by the caller */ } }
      throw fail(e, isDefinite(e, inCall));
    }
    inCall = true;
    try {
      await this._bounded('unpause', (abortSignal) => container.unpause({ abortSignal }));
      inCall = false;
      const st = await this._pauseState(container);
      if (st.gone) throw new Error('the jail is gone after an unpause');
      if (st.paused) throw disagrees('the jail is still paused after an unpause');
    } catch (e) { throw fail(e, isDefinite(e, inCall)); }
  }

  // Task 4c: is the jail paused? Bounded. { gone } when there is no such container.
  async _pauseState(container) {
    try {
      const info = await this._bounded('inspect', (abortSignal) => container.inspect({ abortSignal }));
      const st = (info && info.State) || {};
      return { gone: false, running: !!st.Running, paused: !!st.Paused };
    } catch (err) {
      if (gone(err)) return { gone: true, running: false, paused: false };
      throw err;
    }
  }

  // Task 4c: a payment hold FREEZES the rental — docker pause (the cgroup freezer): every
  // process in the jail stops, so nothing the renter left running can re-add a key, hold a
  // tunnel open or use the GPU while the lease clock is stopped. Memory and disk are kept: the
  // lift resumes it where it was. Idempotent. Throws when the jail is (or may be) still running.
  async freeze(lease) {
    const id = (lease && lease.meta && lease.meta.containerId) || this._containerId;
    if (!id) throw new Error('HOME_GPU_NO_CONTAINER: cannot pause the jail');
    const container = this.docker.getContainer(id);
    try {
      await this._bounded('pause', (abortSignal) => container.pause({ abortSignal }));
      return { paused: true };
    } catch (err) {
      if (gone(err)) return { paused: false, gone: true };
      if (err && err.code === 'HOME_GPU_DOCKER_TIMEOUT') throw err;
      // "already paused" and "not running" are answered as errors: ask the daemon which it is.
      let st;
      try { st = await this._pauseState(container); } catch { throw err; }
      if (st.gone || st.paused || !st.running) return { paused: st.paused, gone: st.gone };
      throw err;
    }
  }

  // Task 4c: undo freeze(). Idempotent: a jail that is not paused (or gone) is left alone.
  // Throws when the jail is (or may be) still paused — the caller must not give access back.
  async unfreeze(lease) {
    const id = (lease && lease.meta && lease.meta.containerId) || this._containerId;
    if (!id) return { paused: false, gone: true };
    const container = this.docker.getContainer(id);
    const before = await this._pauseState(container);
    if (before.gone || !before.paused) return { paused: false, gone: before.gone };
    try {
      await this._bounded('unpause', (abortSignal) => container.unpause({ abortSignal }));
    } catch (err) {
      if (gone(err)) return { paused: false, gone: true };
      if (err && err.code === 'HOME_GPU_DOCKER_TIMEOUT') throw err;
      let st;
      try { st = await this._pauseState(container); } catch { throw err; }
      if (st.gone || !st.paused) return { paused: false, gone: st.gone };
      throw err;
    }
    return { paused: false };
  }

  async probe(lease) {
    const id = (lease.meta && lease.meta.containerId) || this._containerId;
    if (!id) return { healthy: false, reason: 'no container' };
    try {
      const info = await this.docker.getContainer(id).inspect();
      if (!info.State || !info.State.Running) {
        return { healthy: false, reason: 'container not running' };
      }
      const port = Number.isInteger(Number(this.cfg.ssh_tunnel_port))
        ? Number(this.cfg.ssh_tunnel_port)
        : ((lease.meta && lease.meta.publishedPort) || 0);
      void port;
      // Task 4c: a jail frozen by a payment hold is Running and Paused: healthy, and reported.
      return { healthy: true, paused: !!info.State.Paused };
    } catch (err) {
      const status = err && (err.statusCode || err.status);
      const msg = (err && err.message) || '';
      if (status === 404 || /no such container/i.test(msg)) {
        return { healthy: false, reason: 'container not found' };
      }
      return { healthy: false, uncertain: true, reason: msg || 'inspect failed' };
    }
  }

  async release(lease) {
    const id = (lease && lease.meta && lease.meta.containerId) || this._containerId;
    await this._forceRemove(id);
    this._containerId = null;
    // Host jail dir holds only the per-job key material (workspace is overlay and
    // dies with the container). Best-effort: a failure here must never block freeing the card.
    if (lease && lease.id) {
      const jailDir = path.join(os.homedir(), '.j41', 'dispatcher', 'jails', String(lease.id));
      try { fs.rmSync(jailDir, { recursive: true, force: true }); }
      catch (e) { console.error(`[home-gpu] could not remove jail dir ${jailDir}: ${e && e.message}`); }
    }
    this._unlock(lease);
    return { ...lease, state: 'released' };
  }

  describeCost(lease) {
    const usd = Number(lease && lease.usdPerHour);
    return { usdPerHour: Number.isFinite(usd) ? usd : (Number(this.cfg.usd_per_hour) || 0), source: 'declared' };
  }
}

module.exports = {
  FREEZER_FAILURE_TTL_MS, freezerFailure, noteFreezerFailure, clearFreezerFailure,
  nvidiaCopyTimeoutMs, NVIDIA_COPY_TIMEOUT_MAX_MS, jailLabels, installLabel, installIdPath, LATE_WRITE_SETTLE_MIN_MS,
  HomeGpuProvider, assertTunnelHostname, assertTunnelPort, assertJailResources,
  jailImageRef, deviceLockPath, generateRenterKeypair, reclaimStaleHomeGpuLocks,
  JAIL_MASKED_PATHS, JAIL_READONLY_PATHS, JAIL_CAP_ADD, tarAuthorizedKeys, injectRenterAuthorizedKeys,
  AUTHORIZED_KEYS_READ_TIMEOUT_MS, readRenterAuthorizedKeys, DOCKER_CALL_TIMEOUT_MS, boundedDockerCall,
  ensureJailNetwork, JAIL_NETWORK, collectNvidiaUserspace, nvidiaDeviceSpecs,
  tarHostFiles, injectNvidiaUserspace, injectResolvConf, JAIL_RESOLV_CONF,
  loadJailApparmor, JAIL_APPARMOR_PROFILE, JAIL_APPARMOR_DENIED_WARN, resetJailApparmorWarned,
};
