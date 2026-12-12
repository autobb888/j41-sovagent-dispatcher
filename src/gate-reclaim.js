'use strict';
/**
 * Reclaiming an ORPHANED steal gate — one implementation for every lock that has one
 * (the refund send lock in cli.js, file-lock.js, the send-history lock in spend-policy.js).
 *
 * Each of those locks serialises "steal a dead holder's lock" behind an O_EXCL gate file.
 * A process that dies inside the gate leaves it behind, and taking over that orphan is
 * itself a steal. Every hand-written version of this step breached:
 *
 *   age check, unlink, create        a second contender's unlink deleted the first's
 *                                    freshly created LIVE gate
 *   rename the gate away             moved a live peer's fresh gate
 *   rename, verify, put back         while the live gate was displaced the path was empty;
 *                                    a newcomer created its own gate there. Two processes
 *                                    inside the section, both took the lock, and one refund
 *                                    could be broadcast twice. (12-12 re-review.)
 *
 * The common flaw is judging one FILE and then acting on the PATH. So here:
 *
 *   1. The caller reads the gate's identity (inode, mtime, bytes — through one descriptor)
 *      and judges that file's owner dead by its own rule.
 *   2. The right to remove THAT orphan is claimed with an O_EXCL create whose name is a
 *      hash of the identity. Losing means another contender owns the reclaim.
 *   3. The claim holder re-reads the identity. If the path no longer shows the orphan,
 *      it stands down and touches nothing.
 *   4. Otherwise it unlinks the orphan and creates its own gate — exclusively, so a
 *      newcomer that took the freed path first keeps it.
 *   5. The claim is removed in a finally.
 *
 * Sound because the orphan's owner is dead, so only a reclaim removes it, and only the
 * claim holder may reclaim it: a path that still shows the orphan's identity IS the
 * orphan. A live gate has a different identity and is never renamed, moved or unlinked.
 *
 * A process that dies between 2 and 5 leaves the claim. Nobody may take a claim over
 * (that would be unlink-then-create again), so that lock cannot be reclaimed until an
 * operator removes the files. That fails closed, and it is reported with the file names.
 *
 * ASSUMPTIONS. Both must hold for any of the above:
 *   - A LOCAL filesystem. O_EXCL create, link() and unlink are atomic there. On NFS and
 *     other network filesystems they are not reliably so.
 *   - ONE pid namespace. "Is that pid alive" is asked with kill(pid, 0), which means
 *     nothing across hosts, or across containers that share the lock directory.
 *   `~/.j41` on local disk, used from one host and one namespace, satisfies both.
 *   - And the caller's judgement must be right: the owner it judged dead IS dead. Judge by
 *     pid liveness; age is only for a gate that names no pid.
 *
 * This module judges no gate. The only state it keeps is the list of claims it found
 * blocked, for the repeat interval of the report and for health. It must stay that small.
 */

const fs = require('fs');
const crypto = require('crypto');

/** An empty claim older than this is debris, not a peer between create and write. */
const CLAIM_EMPTY_STALE_MS = 30000;

/**
 * The identity of the file at a gate path, read through ONE descriptor so the bytes and
 * the inode describe the same file. Null when it cannot be read.
 */
function readGateIdentity(gatePath) {
  let fd;
  try {
    fd = fs.openSync(gatePath, 'r');
    const st = fs.fstatSync(fd);
    const buf = Buffer.alloc(256);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    const raw = buf.toString('utf8', 0, n);
    return { id: `${st.ino}:${st.mtimeMs}:${raw}`, raw, mtimeMs: st.mtimeMs };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* already closed */ } }
  }
}

function claimPathFor(gatePath, orphan) {
  return `${gatePath}.reclaim.${crypto.createHash('sha256').update(orphan.id).digest('hex').slice(0, 32)}`;
}

/** A reclaim lasts microseconds. A claim this old is stuck, whatever its pid says. */
const CLAIM_STALE_MS = 60000;
/** A blocked lock is said again this often: a long-running dispatcher must not go quiet about it. */
const REPORT_REPEAT_MS = 3 * 60 * 1000;

/** claimPath -> what is blocked, for the report interval and for `ctl` health. This process only. */
const _blocked = new Map();

/**
 * A claim that already exists is normally a live peer, microseconds from done. It is a
 * BLOCKED lock when its owner is dead, or when it is older than CLAIM_STALE_MS whoever its
 * pid names: after a reboot or a long uptime a dead process's pid belongs to something
 * else, and "that pid is alive" then says nothing about the claim.
 *
 * Reported with the file names and the command that clears them, and again every
 * REPORT_REPEAT_MS. NEVER taken over, in either case: that would be unlink-then-create.
 * Returns true when the claim is a blocked one.
 */
function reportDeadClaim(label, gatePath, claimPath, log = console, now = Date.now()) {
  let pid = NaN;
  let age = 0;
  try {
    pid = parseInt(String(fs.readFileSync(claimPath, 'utf8')), 10);
    age = now - fs.statSync(claimPath).mtimeMs;
  } catch { return false; }
  const hasPid = Number.isInteger(pid) && pid > 0;
  let why;
  if (age > CLAIM_STALE_MS) {
    why = 'stale';
  } else if (!hasPid) {
    if (!(age > CLAIM_EMPTY_STALE_MS)) return false;
    why = 'stale';
  } else {
    let alive = true;
    try { process.kill(pid, 0); } catch (err) { alive = (err.code === 'EPERM'); }
    if (alive) return false;
    why = 'dead';
  }
  const seen = _blocked.get(claimPath);
  const entry = seen || { label, gatePath, claimPath, pid: hasPid ? pid : null, why, firstSeenAt: now, lastReportAt: 0 };
  entry.lastSeenAt = now;
  entry.why = why;
  if (!seen) {
    _blocked.set(claimPath, entry);
    if (_blocked.size > 1000) _blocked.delete(_blocked.keys().next().value);
  }
  if (entry.lastReportAt && now - entry.lastReportAt < REPORT_REPEAT_MS) return true;
  entry.lastReportAt = now;
  const who = hasPid ? ` (pid ${pid})` : '';
  if (why === 'dead') {
    log.error(`  [lock] LOCK BLOCKED — ${label}: a process${who} died while reclaiming an orphaned lock gate.`);
  } else {
    log.error(`  [lock] LOCK BLOCKED — ${label}: a reclaim of an orphaned lock gate was started ${Math.round(age / 1000)}s ago${who} and never finished. ` +
      'A reclaim takes microseconds, so that process is gone (a pid that is running now is another program reusing the number) or stopped.');
  }
  log.error('  [lock] This lock cannot be taken from a dead holder until the leftover files are removed. They are:');
  log.error(`  [lock]   ${gatePath}`);
  log.error(`  [lock]   ${claimPath}`);
  log.error('  [lock] Stop the dispatcher (or confirm no other j41-dispatcher command is running), then run:');
  log.error(`  [lock]   rm -f '${gatePath}' '${claimPath}'`);
  return true;
}

/**
 * Locks THIS process found blocked and whose claim file is still there. For `ctl` health.
 * A lock only another process has met is not here: each process reports what it meets.
 */
function listBlockedLocks(now = Date.now()) {
  const out = [];
  for (const [claimPath, e] of [..._blocked]) {
    if (!fs.existsSync(claimPath)) { _blocked.delete(claimPath); continue; }
    out.push({
      lock: e.label, gatePath: e.gatePath, claimPath, pid: e.pid, why: e.why,
      blockedSince: new Date(e.firstSeenAt).toISOString(), lastSeenMsAgo: Math.max(0, now - e.lastSeenAt),
      clearWith: `rm -f '${e.gatePath}' '${claimPath}'`,
    });
  }
  return out;
}

/**
 * Test-only pause at a named point, so a test can FORCE the interleaving that breached
 * instead of waiting for the scheduler to produce it. Read only when NODE_ENV === 'test';
 * the value is a JSON map of point -> milliseconds.
 */
function testPause(point) {
  if (process.env.NODE_ENV !== 'test') return;
  const spec = process.env.J41_TEST_GATE_PAUSE;
  if (!spec) return;
  let ms = 0;
  try { ms = Number(JSON.parse(spec)[point]) || 0; } catch { return; }
  if (ms > 0) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(ms, 5000));
}

/**
 * Take over the orphaned gate the caller has ALREADY judged dead.
 *
 * @param {string}   gatePath
 * @param {object}   orphan      what readGateIdentity returned for the file judged dead
 * @param {function} createGate  creates the caller's own gate at gatePath EXCLUSIVELY.
 *                               Must return a truthy handle on success (wrap a file
 *                               descriptor in an object: 0 is a valid fd), a falsy value if
 *                               the path was already taken, and must leave nothing of its
 *                               own behind when it fails or throws.
 * @param {string}   label       names the lock in the blocked-lock report
 * @returns the handle createGate returned, or null — in which case the caller stands down.
 */
function reclaimOrphanGate({ gatePath, orphan, createGate, label = gatePath, log = console } = {}) {
  if (!orphan || !orphan.id || typeof createGate !== 'function') return null;
  const claimPath = claimPathFor(gatePath, orphan);
  let claim;
  try {
    claim = fs.openSync(claimPath, 'wx');
  } catch (ce) {
    if (ce.code === 'EEXIST') reportDeadClaim(label, gatePath, claimPath, log);
    return null; // another contender owns the reclaim of this orphan
  }
  try {
    try { fs.writeSync(claim, `${process.pid}`); } catch { /* the claim is the file, not its bytes */ }
    testPause('after-claim');
    // RE-CHECK. If the path no longer shows the orphan we judged, a peer has already
    // reclaimed it and what is there now (if anything) is live. Touch nothing.
    const now = readGateIdentity(gatePath);
    if (!now || now.id !== orphan.id) return null;
    fs.unlinkSync(gatePath);
    testPause('after-unlink-orphan');
    return createGate() || null;
  } catch {
    return null;
  } finally {
    try { fs.closeSync(claim); } catch { /* already closed */ }
    try { fs.unlinkSync(claimPath); } catch { /* already gone */ }
  }
}

module.exports = {
  readGateIdentity, claimPathFor, reclaimOrphanGate, reportDeadClaim, listBlockedLocks, testPause,
  CLAIM_EMPTY_STALE_MS, CLAIM_STALE_MS, REPORT_REPEAT_MS,
};
