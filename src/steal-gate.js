'use strict';
/**
 * Who owns a lock file, is that owner still running, and how a stale lock is taken over by
 * exactly one process. Shared by the refund send lock (cli.js acquireSendLock), the
 * send-history lock (spend-policy.js) and file-lock.js (credit meter, deposit watcher).
 *
 * Owner token, written into every lock and gate file:  <pid>:<ms>:b<nonce>:s<pidns>:<random>
 *  - nonce: random per process start. Docker runs the daemon as PID 1, so after a crash and
 *    restart the new daemon has the dead one's pid. Without the nonce its locks look alive
 *    forever; with it, "our pid, not our nonce" is a previous run, so dead.
 *  - pidns: the pid namespace (Linux /proc/self/ns/pid). A pid means nothing outside its
 *    namespace: a host CLI and a container daemon sharing ~/.j41 cannot test each other's pids.
 *    A token from another namespace is not judged dead (fail closed), with one exception below.
 * Older tokens (<pid>:<ms>[:...]) still parse; they carry no nonce, so our own pid in one reads
 * as alive, as before (one exception below).
 *
 * Fix round 2, M3: every container start is a new pid namespace, so the locks, gates and
 * "running" refund markers of a daemon whose container exited read as alive forever. The daemon
 * records each boot (namespace, nonce, pid, time) in ~/.j41/dispatcher/daemon-boots.json, keeping
 * the last DAEMON_BOOTS_KEPT (recordDaemonBoot, called once by `start`). Then:
 *  - A token whose namespace an EARLIER recorded boot ran in as PID 1, and which is neither this
 *    process's namespace nor the latest boot's, is dead: when PID 1 of a namespace exits, the
 *    kernel ends every process in it, and the later boot is its successor (one daemon per ~/.j41).
 *    A boot that was not PID 1 (a daemon on the host) never qualifies: that namespace lives on.
 *  - A token from any other namespace (a host CLI, another container) stays alive (fail closed).
 *  - A legacy "<pid>:<ms>" token naming pid 1, older than this boot, is dead when THIS process is
 *    the daemon: only a pre-upgrade daemon running as PID 1 writes one.
 *
 * Manual clear (any lock, gate or marker still reported as held by a process in another pid
 * namespace, or a legacy pid-1 token met by a CLI): stop every dispatcher and CLI process that
 * uses this ~/.j41, then delete the stuck files: refund-locks/<jobId>.lock and its
 * <jobId>.lock.steal* gates, refund-locks/<jobId>.inflight.json only once the chain shows the
 * refund did NOT arrive, <file>.lock / <file>.lock.steal* of other locked files (never while a
 * dispatcher runs).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const BOOT_NONCE = crypto.randomBytes(8).toString('hex');

function readPidNamespace() {
  try {
    const m = /\[(\d+)\]/.exec(fs.readlinkSync('/proc/self/ns/pid'));
    return m ? m[1] : '';
  } catch {
    return '';
  }
}
const PID_NS = readPidNamespace();

/** A fresh owner token for this process. */
function ownerToken(now = Date.now()) {
  return `${process.pid}:${now}:b${BOOT_NONCE}:s${PID_NS || '-'}:${crypto.randomBytes(6).toString('hex')}`;
}

/** { pid, ts, nonce, ns } from a token (or a legacy "<pid>:<ms>"); fields missing when absent. */
function parseOwner(raw) {
  const parts = String(raw == null ? '' : raw).split(':');
  const pid = parseInt(parts[0], 10);
  const ts = parseInt(parts[1], 10);
  const out = { pid: Number.isInteger(pid) && pid > 0 ? pid : null, ts: Number.isFinite(ts) ? ts : null, nonce: null, ns: null };
  if (/^b[0-9a-f]{16}$/.test(parts[2] || '')) out.nonce = parts[2].slice(1);
  if (/^s(\d+|-)$/.test(parts[3] || '')) out.ns = parts[3] === 's-' ? '' : parts[3].slice(1);
  return out;
}

const DAEMON_BOOTS_FILENAME = 'daemon-boots.json';
const DAEMON_BOOTS_KEPT = 16;
let daemonBootTime = null; // set by recordDaemonBoot: this process is the daemon

/** ~/.j41/dispatcher/daemon-boots.json (read at call time: tests move HOME). */
function daemonBootsPath() {
  return path.join(os.homedir(), '.j41', 'dispatcher', DAEMON_BOOTS_FILENAME);
}

/** The recorded boots, oldest first. Throws when the file exists and cannot be read. */
function readDaemonBoots(file = daemonBootsPath()) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return [];
    throw e;
  }
  const v = JSON.parse(raw);
  if (!v || !Array.isArray(v.boots)) throw new Error(`${DAEMON_BOOTS_FILENAME} has no boots list`);
  return v.boots.filter((b) => b && typeof b === 'object');
}

/**
 * M3 (fix round 2): the daemon records this boot. Called once by `start`, before any lock is
 * taken. Returns the list written. An unreadable file is replaced by a fresh list (its earlier
 * boots are then unknown, so their namespaces stay fail-closed: never the unsafe direction).
 */
function recordDaemonBoot({ file = daemonBootsPath(), now = Date.now(), warn = console.warn } = {}) {
  daemonBootTime = now;
  let boots;
  try {
    boots = readDaemonBoots(file);
  } catch (e) {
    warn(`  [lock] ${file} is unreadable (${e.message}); starting it afresh. Locks from earlier daemon boots stay held until cleared by hand.`);
    boots = [];
  }
  boots.push({ ns: PID_NS, nonce: BOOT_NONCE, pid: process.pid, bootTime: now });
  boots = boots.slice(-DAEMON_BOOTS_KEPT);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify({ boots }, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
  return boots;
}

/** Test hook: forget that this process recorded a daemon boot. */
function _resetDaemonBoot() { daemonBootTime = null; }

/**
 * Is namespace `ns` (not ours) one that an earlier daemon boot ran in as PID 1, and not the latest
 * boot's? Then that daemon's container exited and every process in it is gone. Any doubt (no
 * file, unreadable, not recorded) answers false: the caller stays fail-closed.
 */
function earlierDaemonNamespace(ns) {
  if (!ns || ns === PID_NS) return false;
  let boots;
  try { boots = readDaemonBoots(); } catch { return false; }
  if (boots.length < 2) return false;
  const latest = boots[boots.length - 1];
  if (String(latest.ns) === ns) return false;
  return boots.slice(0, -1).some((b) => String(b.ns) === ns && b.pid === 1);
}

/** M3 (fix round 2): a legacy "<pid>:<ms>" token of a pre-upgrade daemon running as PID 1, judged by its successor daemon. */
function legacyDaemonPredecessor(owner) {
  return daemonBootTime !== null && owner.pid === 1 && !owner.nonce && owner.ns == null
    && Number.isFinite(owner.ts) && owner.ts < daemonBootTime;
}

/**
 * Is this owner still running? true, false, or null when the token names no pid.
 * Liveness, never age: a slow holder (a long send, an interactive prompt) must not be robbed.
 */
function ownerAlive(owner) {
  if (!owner || !owner.pid) return null;
  if (owner.ns && PID_NS && owner.ns !== PID_NS) {
    // Another namespace: its pids are not ours to test. Dead only when an earlier daemon boot
    // owned that namespace as PID 1 (M3, fix round 2); otherwise fail closed.
    return !earlierDaemonNamespace(owner.ns);
  }
  if (legacyDaemonPredecessor(owner)) return false;
  if (owner.pid === process.pid) return owner.nonce ? owner.nonce === BOOT_NONCE : true;
  try {
    process.kill(owner.pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM'; // exists, another user's
  }
}

/**
 * In words, for a message: where the owner is, when it is somewhere this process cannot check.
 * '' for an owner in this namespace.
 */
function foreignOwnerNote(owner) {
  if (!owner || !owner.ns || !PID_NS || owner.ns === PID_NS) return '';
  return `It was written in another pid namespace (${owner.ns}): a host CLI or another container, whose processes this one cannot check, so it counts as running (fail closed).`;
}

/** Does this token name THIS process (pid and nonce)? */
function ownedByMe(raw) {
  const o = parseOwner(raw);
  return o.pid === process.pid && o.nonce === BOOT_NONCE;
}

const LINK_UNSUPPORTED = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EMLINK']);

/**
 * Create `dest` with `content` already in it, or return false if it exists. link() publishes the
 * file complete or not at all, so no reader ever sees it empty (open(wx)+write leaves a window in
 * which a peer reads an empty file). Falls back to open(wx)+write where hard links are refused.
 */
function publishExclusive(dest, content) {
  const tmp = `${dest}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  fs.writeFileSync(tmp, content, { mode: 0o600 });
  try {
    fs.linkSync(tmp, dest);
    return true;
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    if (!LINK_UNSUPPORTED.has(e.code)) throw e;
  } finally {
    try { fs.unlinkSync(tmp); } catch { /* gone */ }
  }
  let fd;
  try {
    fd = fs.openSync(dest, 'wx', 0o600);
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    throw e;
  }
  try {
    fs.writeSync(fd, content);
  } catch (e) {
    try { fs.closeSync(fd); } catch { /* closed */ }
    try { fs.unlinkSync(dest); } catch { /* gone */ }
    throw e;
  }
  fs.closeSync(fd);
  return true;
}

const DEFAULT_GATE_MAX_DEPTH = 8;

function successorOf(rootPath, gatePath, raw) {
  return `${rootPath}.${crypto.createHash('sha256').update(`${path.basename(gatePath)}\0${raw}`).digest('hex').slice(0, 16)}`;
}

/**
 * Enter the steal gate rooted at `rootPath`: the exclusive section inside which a stale lock may
 * be replaced. Returns { path, token } of the gate file this process created, or null (stand
 * down; the caller retries later).
 *
 * Rules:
 *  - A gate file is created with publishExclusive and removed only by its creator (leaveStealGate).
 *    Nothing moves or deletes another process's gate: any scheme that does lets a third process
 *    in while the path is briefly empty.
 *  - A gate whose owner is dead (an orphan: a crash inside) stays where it is. Its successor is a
 *    new path named by the orphan's file name and bytes; contenders race for that with O_EXCL.
 *  - A gate whose owner is alive: stand down, however long it has been there.
 *  - A gate naming no owner (only a pre-token version writes those) is a peer mid-write while
 *    younger than `staleMs`, and an orphan once older.
 *  - After creating a gate, every predecessor is read again and must hold exactly the bytes that
 *    were judged. A predecessor that is gone or changed was a LIVE owner that left between our
 *    read and our liveness check (it then looked dead), and its path may already hold a new
 *    contender: remove our gate and stand down.
 *  - More than `maxDepth` orphans in a row: stand down and say so (fail closed).
 */
function enterStealGate(rootPath, { staleMs = 30000, maxDepth = DEFAULT_GATE_MAX_DEPTH, label = 'lock', warn = console.warn } = {}) {
  const token = ownerToken();
  const judged = []; // [{ path, raw }] predecessors, in order
  let p = rootPath;
  for (let depth = 0; depth < maxDepth; depth++) {
    let created;
    try { created = publishExclusive(p, token); } catch { return null; }
    if (created) {
      for (const j of judged) {
        let now = null;
        try { now = String(fs.readFileSync(j.path, 'utf8')); } catch { now = null; }
        if (now !== j.raw) {
          try { fs.unlinkSync(p); } catch { /* gone */ }
          return null;
        }
      }
      return { path: p, token };
    }
    let raw;
    try { raw = String(fs.readFileSync(p, 'utf8')); } catch { return null; } // vanished: a peer is active
    const alive = ownerAlive(parseOwner(raw));
    if (alive === true) return null;
    if (alive === null) {
      let age = 0;
      try { age = Date.now() - fs.statSync(p).mtimeMs; } catch { return null; }
      if (!Number.isFinite(age) || age < staleMs) return null;
    }
    judged.push({ path: p, raw });
    p = successorOf(rootPath, p, raw);
  }
  warn(`  [lock] steal gate for ${label} has ${maxDepth} orphans in a row — not stealing; stop the dispatcher and clear ${path.dirname(rootPath)}/${path.basename(rootPath)}*`);
  return null;
}

/** Leave a gate: remove our own gate file only. */
function leaveStealGate(gate) {
  if (!gate) return;
  try {
    if (String(fs.readFileSync(gate.path, 'utf8')) !== gate.token) return;
  } catch {
    return;
  }
  try { fs.unlinkSync(gate.path); } catch { /* gone */ }
}

/**
 * Replace the file at `filePath` with `content`, but only if it still holds exactly
 * `expectedRaw`, inside the steal gate of `filePath`. rename() never leaves the path empty, so a
 * plain publishExclusive creator cannot slip in; the gate makes this the only replacer.
 * Returns true when replaced.
 */
function replaceIfUnchanged(filePath, expectedRaw, content, gateOpts = {}) {
  const gate = enterStealGate(`${filePath}.steal`, gateOpts);
  if (!gate) return false;
  try {
    let cur;
    try { cur = String(fs.readFileSync(filePath, 'utf8')); } catch { return false; }
    if (cur !== expectedRaw) return false;
    const tmp = `${filePath}.new.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    fs.renameSync(tmp, filePath);
    let back = null;
    try { back = String(fs.readFileSync(filePath, 'utf8')); } catch { back = null; }
    return back === content;
  } catch {
    return false;
  } finally {
    leaveStealGate(gate);
  }
}

/**
 * Take over a lock whose holder `isStale(raw)` judged dead, or prove we must not. Inside the
 * steal gate: re-read the lock; a FREE path is competed for with publishExclusive (never an
 * unlink, which deleted a lock a plain acquirer had just taken); a still-stale holder is replaced
 * by rename (the path is never empty); anything else stands down. Returns true when `token` holds
 * the lock (read back).
 */
function takeOverStaleLock(lockPath, token, isStale, gateOpts = {}) {
  const gate = enterStealGate(`${lockPath}.steal`, gateOpts);
  if (!gate) return false;
  try {
    let cur;
    try {
      cur = String(fs.readFileSync(lockPath, 'utf8'));
    } catch (e) {
      if (e && e.code === 'ENOENT') return publishExclusive(lockPath, token);
      return false; // EACCES, EIO: doubt does not license a takeover
    }
    if (!isStale(cur)) return false;
    const tmp = `${lockPath}.new.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmp, token, { mode: 0o600 });
    fs.renameSync(tmp, lockPath);
    let back = null;
    try { back = String(fs.readFileSync(lockPath, 'utf8')); } catch { back = null; }
    return back === token;
  } catch {
    return false;
  } finally {
    leaveStealGate(gate);
  }
}

module.exports = {
  BOOT_NONCE, PID_NS, ownerToken, parseOwner, ownerAlive, ownedByMe, foreignOwnerNote,
  publishExclusive, enterStealGate, leaveStealGate, replaceIfUnchanged, takeOverStaleLock, successorOf,
  recordDaemonBoot, readDaemonBoots, daemonBootsPath, DAEMON_BOOTS_KEPT, _resetDaemonBoot,
};
