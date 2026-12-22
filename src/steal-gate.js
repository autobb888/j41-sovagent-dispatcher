'use strict';
/**
 * Who owns a lock file, is that owner still running, and how a stale lock is taken over by
 * exactly one process. Shared by the refund send lock (cli.js acquireSendLock), the
 * send-history lock (spend-policy.js) and file-lock.js (refund ledger, model-session ledgers).
 * It is the only takeover in this codebase: 2.38.0 joined it with the claim-file reclaim of the
 * 12-12 lock review (gate-reclaim.js, gone). Both closed the same hole, a gate judged dead and
 * then moved or unlinked by PATH; this one also covers a reused pid and other pid namespaces.
 * From that review it keeps the report of a lock nobody can take (reportBlockedLock) and the
 * test-only pause points (testPause).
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
 * Fix round 3, N-R2-2: Linux reuses pid-namespace inode numbers, so a later container (`docker
 * compose run`, `docker run -v ~/.j41...`) can be born in an earlier boot's freed namespace number
 * while its processes live. A token of that namespace is therefore dead only when it is OLDER than
 * the bootTime of the boot that followed the matching earlier boot, AND it was either written by
 * that boot's daemon itself (its pid and nonce), or written no later than that boot's last
 * heartbeat (lastSeen, which the daemon refreshes every minute: touchDaemonBoot). Either way the
 * namespace was still that daemon's when the token was written, or an earlier holder's that had
 * ended before the daemon was given the number, so its writer ended with it. A token written after
 * the last heartbeat could be a reused namespace's: it stays alive (fail closed). This relies on
 * one daemon per ~/.j41, which `start` enforces (src/daemon-guard.js).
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

const DAEMON_HEARTBEAT_MS = 60_000;

/**
 * Fix round 3, N-R2-2: the daemon's heartbeat. Sets lastSeen on THIS process's boot record (its
 * namespace and nonce) and rewrites the file atomically. Returns true when written; false when this
 * process has no boot on file (it writes nothing then) or the file cannot be used.
 */
function touchDaemonBoot({ file = daemonBootsPath(), now = Date.now() } = {}) {
  let boots;
  try { boots = readDaemonBoots(file); } catch { return false; }
  const mine = boots.find((b) => String(b.ns) === String(PID_NS) && b.nonce === BOOT_NONCE && b.pid === process.pid);
  if (!mine) return false;
  mine.lastSeen = now;
  try {
    const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ boots }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch { return false; }
  return true;
}

/**
 * Did `owner` (a token from namespace owner.ns, not ours) die with an earlier daemon boot? True only
 * when an earlier boot (not the latest) ran in that namespace as PID 1, the token is older than the
 * boot that followed it (N-R2-2), and the token is that daemon's own (pid and nonce) or no later
 * than its last heartbeat. Any doubt (no file, unreadable, no time, not recorded) answers false: the
 * caller stays fail-closed.
 */
function diedWithEarlierBoot(owner) {
  const ns = owner && owner.ns;
  if (!ns || ns === PID_NS) return false;
  const ts = Number(owner.ts);
  if (owner.ts == null || !Number.isFinite(ts)) return false;
  let boots;
  try { boots = readDaemonBoots(); } catch { return false; }
  if (boots.length < 2) return false;
  const latest = boots[boots.length - 1];
  if (String(latest.ns) === ns) return false;
  for (let i = 0; i < boots.length - 1; i++) {
    const b = boots[i];
    if (String(b.ns) !== ns || b.pid !== 1) continue;
    const next = Number(boots[i + 1].bootTime);
    if (!Number.isFinite(next) || !(ts < next)) continue;
    const itself = owner.pid === b.pid && !!owner.nonce && owner.nonce === b.nonce;
    const lastSeen = Number(b.lastSeen);
    const beforeHeartbeat = b.lastSeen != null && Number.isFinite(lastSeen) && ts <= lastSeen;
    if (itself || beforeHeartbeat) return true;
  }
  return false;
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
/**
 * Final review M3: is `owner` from a pid namespace other than ours? A token carrying a namespace
 * field ('s<ns>', or 's-' where /proc could not say) whose value differs from ours is foreign,
 * including when one side has no namespace and the other does (a non-Linux host CLI and a
 * container sharing ~/.j41: each one's pids mean nothing to the other). A legacy token with no
 * field at all (ns null) is judged locally, as before.
 */
function foreignNamespace(owner) {
  return !!owner && owner.ns != null && String(owner.ns) !== String(PID_NS);
}

/**
 * An old "1:<ms>" token met outside the container that wrote it (review of 2.38.0, M4): it names no
 * namespace, and pid 1 is always alive here, so it can only be cleared by hand.
 */
function oldContainerOwner(owner) {
  return !!owner && owner.pid === 1 && !owner.nonce && owner.ns == null && process.pid !== 1 && !legacyDaemonPredecessor(owner);
}

function ownerAlive(owner) {
  if (!owner || !owner.pid) return null;
  if (foreignNamespace(owner)) {
    // Another namespace: its pids are not ours to test. Dead only when it died with an earlier
    // daemon boot (M3, fix round 2; bounded by time, N-R2-2); otherwise fail closed.
    return !diedWithEarlierBoot(owner);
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
  if (oldContainerOwner(owner)) {
    return 'An older dispatcher that ran as process 1 of a container wrote it, without saying which container. Here process 1 is another program, so it counts as running (fail closed).';
  }
  if (!foreignNamespace(owner)) return '';
  return `It was written in another pid namespace (${owner.ns || 'unknown'}): a host CLI or another container, whose processes this one cannot check, so it counts as running (fail closed).`;
}

/**
 * Final review lane B, M6: the holder of a lock with a microsecond critical section, in another
 * pid namespace, that has held it for over `minAgeMs`. Its pid cannot be tested from here, so it
 * reads alive for ever (fail closed), and every sync acquire then spun its full timeout on the
 * event loop. Such a holder almost surely died inside the section: callers fail fast with
 * stuckForeignMessage (clear it by hand) instead of spinning. Returns the parsed owner, or null.
 */
function stuckForeignOwner(raw, { now = Date.now(), minAgeMs = 60_000 } = {}) {
  if (typeof raw !== 'string' || !raw) return null;
  const owner = parseOwner(raw);
  if (!(foreignNamespace(owner) || oldContainerOwner(owner)) || !Number.isFinite(owner.ts)) return null;
  if (ownerAlive(owner) !== true) return null;
  return now - owner.ts > minAgeMs ? owner : null;
}

function stuckForeignMessage(lockPath, owner, now = Date.now()) {
  return `${lockPath} has been held for ${Math.round((now - owner.ts) / 1000)}s by process ${owner.pid} of another pid namespace (${owner.ns || 'unknown'}): a host CLI or another container, whose processes this one cannot check. `
    + 'This lock is held for microseconds, so that process most likely died holding it. '
    + `If no dispatcher or j41-dispatcher command is running in that container or on that host, delete ${lockPath} and try again.`;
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
function publishExclusive(dest, content, { durable = false } = {}) {
  const tmp = `${dest}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  // Final review M1: `durable` (the refund marker): the content is fsynced before it is published,
  // and the directory after, so a host crash cannot leave the marker missing or empty.
  const disk = durable ? require('./disk-files') : null;
  try {
    if (disk) disk.write(tmp, content, 'w');
    else fs.writeFileSync(tmp, content, { mode: 0o600 }); // on a full disk it makes the file and then throws
    fs.linkSync(tmp, dest);
    if (disk) disk.flushFolder(path.dirname(dest));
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
    if (disk) fs.fsyncSync(fd);
  } catch (e) {
    try { fs.closeSync(fd); } catch { /* closed */ }
    try { fs.unlinkSync(dest); } catch { /* gone */ }
    throw e;
  }
  fs.closeSync(fd);
  if (disk) disk.flushFolder(path.dirname(dest));
  return true;
}

/** A blocked lock is said again this often: a long-running dispatcher must not go quiet about it. */
const REPORT_REPEAT_MS = 3 * 60 * 1000;
/** A gate is held for microseconds. One from another pid namespace this old is stuck. */
const GATE_FOREIGN_STUCK_MS = 60_000;

/** blocking file -> what is blocked, for the report interval and for `ctl` health. This process only. */
const _blocked = new Map();

/**
 * A lock nobody here can take until an operator removes files: too many orphaned gates in a row,
 * or a holder (of the lock or of its gate) in another pid namespace that is long past any real
 * hold. Nothing is taken over (fail closed); it is said with the file names and the command that
 * clears them, again every REPORT_REPEAT_MS, and `ctl` health lists it (listBlockedLocks).
 *  - why: 'orphans' | 'foreign'
 *  - files: what to remove. files[0] is the one whose bytes (`raw`) decide whether it is still blocked.
 */
function reportBlockedLock({ label, why, files, raw = null, pid = null, log = console, now = Date.now() }) {
  const key = files[0];
  const seen = _blocked.get(key);
  const entry = seen || { firstSeenAt: now, lastReportAt: 0 };
  Object.assign(entry, { label, why, files: [...files], raw, pid, lastSeenAt: now });
  if (!seen) {
    _blocked.set(key, entry);
    if (_blocked.size > 1000) _blocked.delete(_blocked.keys().next().value);
  }
  if (entry.lastReportAt && now - entry.lastReportAt < REPORT_REPEAT_MS) return;
  entry.lastReportAt = now;
  log.error(why === 'foreign'
    ? `  [lock] LOCK BLOCKED — ${label}: held by process ${pid || '?'} of another pid namespace (a host CLI or another container) for longer than any real hold.`
    : `  [lock] LOCK BLOCKED — ${label}: its steal gate has ${files.length} orphans in a row (processes that died inside it).`);
  log.error('  [lock] This lock cannot be taken from a dead holder until the leftover files are removed. They are:');
  for (const f of files) log.error(`  [lock]   ${f}`);
  log.error('  [lock] Stop the dispatcher (and confirm no other j41-dispatcher command or container uses this ~/.j41), then run:');
  log.error(`  [lock]   ${clearCommand(files)}`);
}

function clearCommand(files) { return `rm -f ${files.map((f) => `'${f}'`).join(' ')}`; }

/**
 * Locks THIS process found blocked, whose blocking file is still there with the same bytes.
 * A lock only another process has met is not here: each process reports what it meets.
 */
function listBlockedLocks(now = Date.now()) {
  const out = [];
  for (const [key, e] of [..._blocked]) {
    let raw = null;
    try { raw = String(fs.readFileSync(key, 'utf8')); } catch { raw = null; }
    if (raw === null || (e.raw !== null && raw !== e.raw)) { _blocked.delete(key); continue; }
    out.push({
      lock: e.label, files: [...e.files], pid: e.pid, why: e.why,
      blockedSince: new Date(e.firstSeenAt).toISOString(), lastSeenMsAgo: Math.max(0, now - e.lastSeenAt),
      clearWith: clearCommand(e.files),
    });
  }
  return out;
}

/**
 * Test-only pause at a named point, so a test can FORCE an interleaving instead of waiting for the
 * scheduler to produce it. Read only when NODE_ENV === 'test'; the value is a JSON map of
 * point -> milliseconds. Points: before-gate, after-judge, gate-created, in-section.
 */
function testPause(point) {
  if (process.env.NODE_ENV !== 'test') return;
  const spec = process.env.J41_TEST_GATE_PAUSE;
  if (!spec) return;
  let ms = 0;
  try { ms = Number(JSON.parse(spec)[point]) || 0; } catch { return; }
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(ms, 5000));
}

const DEFAULT_GATE_MAX_DEPTH = 8;

function successorOf(rootPath, gatePath, raw) {
  return `${rootPath}.${crypto.createHash('sha256').update(`${path.basename(gatePath)}\0${raw}`).digest('hex').slice(0, 16)}`;
}

/**
 * Enter the steal gate rooted at `rootPath`: the exclusive section inside which a stale lock may
 * be replaced. Returns { path, token, judged (the orphans before it) } of the gate file this process created, or null (stand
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
 *  - `isLeftover(raw)`, if given, may say that an owner is gone although its number is in use (file-lock.js holdFile).
 */
function enterStealGate(rootPath, { staleMs = 30000, maxDepth = DEFAULT_GATE_MAX_DEPTH, label = 'lock', log = console, isLeftover = () => false } = {}) {
  const token = ownerToken();
  const judged = []; // [{ path, raw }] predecessors, in order
  let p = rootPath;
  testPause('before-gate');
  for (let depth = 0; depth < maxDepth; depth++) {
    let created;
    try { created = publishExclusive(p, token); } catch { return null; }
    if (created) {
      testPause('gate-created');
      for (const j of judged) {
        let now = null;
        try { now = String(fs.readFileSync(j.path, 'utf8')); } catch { now = null; }
        if (now !== j.raw) {
          try { fs.unlinkSync(p); } catch { /* gone */ }
          return null;
        }
      }
      return { path: p, token, judged: judged.map((j) => j.path) };
    }
    let raw;
    try { raw = String(fs.readFileSync(p, 'utf8')); } catch { return null; } // vanished: a peer is active
    const alive = isLeftover(raw) ? false : ownerAlive(parseOwner(raw));
    if (alive === true) {
      const stuck = stuckForeignOwner(raw, { minAgeMs: GATE_FOREIGN_STUCK_MS });
      if (stuck) reportBlockedLock({ label, why: 'foreign', files: [p], raw, pid: stuck.pid, log });
      return null;
    }
    if (alive === null) {
      let age = 0;
      try { age = Date.now() - fs.statSync(p).mtimeMs; } catch { return null; }
      if (!Number.isFinite(age) || age < staleMs) return null;
    }
    judged.push({ path: p, raw });
    testPause('after-judge');
    p = successorOf(rootPath, p, raw);
  }
  reportBlockedLock({ label, why: 'orphans', files: judged.map((j) => j.path), raw: judged[0].raw, log });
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
      if (e && e.code === 'ENOENT') { testPause('in-section'); return publishExclusive(lockPath, token); }
      return false; // EACCES, EIO: doubt does not license a takeover
    }
    if (!isStale(cur)) return false;
    testPause('in-section');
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
  BOOT_NONCE, PID_NS, ownerToken, parseOwner, ownerAlive, ownedByMe, foreignOwnerNote, touchDaemonBoot, DAEMON_HEARTBEAT_MS,
  stuckForeignOwner, stuckForeignMessage,
  publishExclusive, enterStealGate, leaveStealGate, takeOverStaleLock, successorOf,
  reportBlockedLock, listBlockedLocks, testPause, REPORT_REPEAT_MS, DEFAULT_GATE_MAX_DEPTH,
  recordDaemonBoot, readDaemonBoots, daemonBootsPath, DAEMON_BOOTS_KEPT, _resetDaemonBoot,
};
