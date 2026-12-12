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
 * This module judges nothing and holds no lock state. It must stay that small.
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

const _reported = new Set();

/**
 * A claim that already exists is normally a live peer, microseconds from done. If its
 * owner is DEAD, a process crashed mid-reclaim and this lock is blocked. Say exactly
 * which files, and how to clear them. Once per claim per process: callers spin.
 */
function reportDeadClaim(label, gatePath, claimPath, log = console) {
  let pid = NaN;
  try { pid = parseInt(String(fs.readFileSync(claimPath, 'utf8')), 10); } catch { return false; }
  if (!Number.isInteger(pid) || pid <= 0) {
    let age = 0;
    try { age = Date.now() - fs.statSync(claimPath).mtimeMs; } catch { return false; }
    if (!(age > CLAIM_EMPTY_STALE_MS)) return false;
  } else {
    let alive = true;
    try { process.kill(pid, 0); } catch (err) { alive = (err.code === 'EPERM'); }
    if (alive) return false;
  }
  if (_reported.has(claimPath)) return true;
  _reported.add(claimPath);
  if (_reported.size > 1000) _reported.delete(_reported.values().next().value);
  log.error(`  [lock] LOCK BLOCKED — ${label}: a process${Number.isInteger(pid) && pid > 0 ? ` (pid ${pid})` : ''} died while reclaiming an orphaned lock gate.`);
  log.error('  [lock] This lock cannot be taken from a dead holder until the leftover files are removed. They are:');
  log.error(`  [lock]   ${gatePath}`);
  log.error(`  [lock]   ${claimPath}`);
  log.error('  [lock] Stop the dispatcher (or confirm no other j41-dispatcher command is running), then run:');
  log.error(`  [lock]   rm -f '${gatePath}' '${claimPath}'`);
  return true;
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

module.exports = { readGateIdentity, claimPathFor, reclaimOrphanGate, reportDeadClaim, testPause, CLAIM_EMPTY_STALE_MS };
