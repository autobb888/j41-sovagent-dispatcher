'use strict';
/**
 * Inter-process advisory file lock.
 *
 * A generalisation of the discipline `acquireSendLock` in cli.js arrived at the
 * hard way, over two rounds of a race that put two processes inside the same
 * "exclusive" section and double-broadcast a refund. The invariants are the
 * whole value of this file:
 *
 *  1. **Liveness, not age, decides whether a holder may be robbed.** Age flips
 *     over time and misjudges a holder that is merely slow — a process holding
 *     the lock across a network call, or across an interactive prompt, looks
 *     exactly like a crashed one. "The holder is dead" is stable: a dead pid
 *     stays dead. Age is only the fallback for a lock whose owner we cannot
 *     identify at all.
 *
 *  2. **`rename()` is atomic on a PATH, not on the file you inspected.** Every
 *     steal decides against the file it read and then acts on whatever occupies
 *     that path by the time it acts — which may already be a peer's fresh, live
 *     lock. So a steal must re-read inside an exclusive gate, and reclaiming the
 *     GATE never moves it: gate-reclaim.js claims one specific orphan by its
 *     identity and re-checks it before unlinking.
 *
 *  3. **The stale window must be SMALLER than the acquire deadline.** Otherwise
 *     the reclaim path is unreachable: every contender times out before the lock
 *     is old enough to steal, and they all fall through to doing the work
 *     unserialised — which is worse than not having a lock, because the code
 *     reads as if it were protected.
 *
 * Deliberately NOT wired into `acquireSendLock`. That path is hardened and
 * live-proven, and this codebase's dominant defect source is fixes to code that
 * was already working. Duplicating a well-understood ~100 lines is the cheaper
 * risk. They must also never share a lock namespace: a bug in one money path
 * must not be able to reach into another.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { readGateIdentity, reclaimOrphanGate, testPause } = require('./gate-reclaim.js');

/** Below the acquire deadline, on purpose — see invariant 3. */
const DEFAULT_STALE_MS = 2000;
const DEFAULT_TIMEOUT_MS = 5000;
const GATE_STALE_MS = 2000;
/** The times in a lock and in /proc are only so exact. */
const CLOCK_SLACK_MS = 2000;

/**
 * Publish a file at `dest` with its content already in it, or fail if it exists.
 *
 * `open(wx)` then `write()` looks exclusive and is not: between the two calls a
 * reader sees an EMPTY file at the visible path. Empty content is unparseable,
 * unparseable reads as "holder unidentifiable", and that reads as stale — so a
 * peer robs a lock that is being created right now. Worse, the content check
 * that is supposed to catch exactly this passes trivially, because both the
 * bytes it read and the bytes it moved are the empty string.
 *
 * Measured, not theorised: 6 contenders against one stale lock produced 5
 * records instead of 6 — two processes inside the critical section, one write
 * lost.
 *
 * `link()` is atomic and fails with EEXIST if the destination exists, so the
 * file appears at the path complete or not at all.
 */
function _publishExclusive(dest, content) {
  const tmp = `${dest}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600 }); // on a full disk it makes the file and then throws
    fs.linkSync(tmp, dest);
    return true;
  } catch (e) {
    if (e.code === 'EEXIST') return false;
    throw e;
  } finally {
    try { fs.unlinkSync(tmp); } catch {}
  }
}

function _pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM means the process exists but belongs to another user. Still alive.
    return e.code === 'EPERM';
  }
}

/**
 * Is this lock's holder gone, as opposed to slow? `isLeftover(raw)`, if given, may say so of one whose number is in use:
 * a number is given to another process once its owner is gone.
 */
function _isStale(raw, staleMs, now, isLeftover = () => false) {
  if (typeof raw !== 'string' || !raw) return true; // unreadable → stale
  if (isLeftover(raw)) return true;
  const [pidStr, tsStr] = raw.split(':');
  const pid = parseInt(pidStr, 10);
  if (Number.isInteger(pid) && pid > 0) return !_pidAlive(pid);
  const ts = parseInt(tsStr, 10);
  return !ts || (now - ts) > staleMs;
}

/**
 * Take the stale lock, or prove we must not.
 *
 * The steal is serialised behind an O_EXCL gate — the only genuinely atomic
 * primitive available — and re-reads the real lock inside it, so a contender
 * that arrives after a peer has already stolen sees a live holder and stands
 * down instead of stealing a second time.
 */
function _stealStale(lockPath, token, staleMs, now, isLeftover) {
  const gatePath = `${lockPath}.steal`;
  const gateTag = `${process.pid}.${crypto.randomBytes(6).toString('hex')}`;

  const gateContent = `${process.pid}:${now}:${gateTag}`;
  if (!_publishExclusive(gatePath, gateContent)) {
    // Reclaiming an orphaned gate is itself a steal and needs the same discipline as the
    // lock it guards. This used to rename the gate away, compare bytes, and put a live
    // peer's gate back — the exact sequence that put two processes inside the send lock in
    // cli.js (see gate-reclaim.js). The gate is never renamed or put back now.
    const orphan = readGateIdentity(gatePath);
    if (!orphan) return false; // unreadable or vanished — a peer is active
    if (!_isStale(orphan.raw, GATE_STALE_MS, now, isLeftover)) return false; // a live peer is mid-steal
    testPause('after-judge');
    const got = reclaimOrphanGate({
      gatePath,
      orphan,
      label: `file lock ${lockPath}`,
      // link() publishes the gate complete or not at all, and fails if the path is taken.
      createGate: () => _publishExclusive(gatePath, gateContent),
    });
    if (!got) return false;
  }

  try {
    // Inside the gate: re-read the real lock. A peer may already have replaced it.
    let currentRaw = null;
    try { currentRaw = String(fs.readFileSync(lockPath, 'utf8')); } catch { currentRaw = null; }

    if (currentRaw === null) {
      // The path is FREE, not stale — the previous holder released while we were
      // getting into the gate. Nothing here is ours to take, and a plain
      // acquirer may be link()ing into that path this instant.
      //
      // This is where the first version put two processes inside the critical
      // section: the staleness guard below reads `currentRaw !== null && ...`,
      // which short-circuits to false when the file is absent, so an absent
      // lock fell through to a rename() install. rename() cannot fail, so it
      // silently overwrote the live lock a contender had just acquired
      // legitimately, and both returned a token.
      //
      // Compete for it honestly instead. Losing means a peer got there first,
      // which is the correct outcome — not a reason to overwrite them.
      return _publishExclusive(lockPath, token);
    }

    if (!_isStale(currentRaw, staleMs, Date.now(), isLeftover)) return false;
    testPause('in-section');

    // Replacing a still-PRESENT stale file is safe to do by rename: only a
    // live token-holder ever unlinks, and this one's holder is dead, so nobody
    // can pull the file out from under us. The replacement carries its content
    // from the start, so no contender observes an empty lock at this path.
    const tmp = `${lockPath}.new.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
    fs.writeFileSync(tmp, token, { mode: 0o600 });
    fs.renameSync(tmp, lockPath);

    // Proof of ownership, mirroring acquireSendLock's read-back. Cheap, and it
    // catches any interleaving the reasoning above missed.
    let back = null;
    try { back = String(fs.readFileSync(lockPath, 'utf8')); } catch { back = null; }
    if (back !== token) return false;
    return true;
  } finally {
    try { fs.unlinkSync(gatePath); } catch {}
  }
}

/**
 * Acquire an exclusive lock SYNCHRONOUSLY, or return null.
 *
 * Same core as the async version — same atomic publish, same liveness test, same
 * gated steal — differing only in that it spins rather than awaiting between
 * retries. That matters for callers whose critical section is itself
 * synchronous: making them async to borrow a lock would push `await` up through
 * a hot request path for no benefit.
 *
 * This exists because the alternative was a FOURTH hand-copy of the discipline,
 * and the third copy (in credit-meter.js) shipped without the steal gate —
 * stealing by unlink-then-retry, which is the pattern acquireSendLock's own
 * comment condemns with measurements: two contenders judge the same dead lock,
 * the second's unlink deletes the first's freshly published live one, and both
 * proceed. Copying a discipline by hand is how a step goes missing.
 *
 * @returns {string|null} the token to pass to `releaseFileLock`, or null on timeout.
 */
function acquireFileLockSync(lockPath, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const staleMs = opts.staleMs ?? DEFAULT_STALE_MS;
  if (staleMs >= timeoutMs) {
    throw new Error(`file-lock: staleMs (${staleMs}) must be below timeoutMs (${timeoutMs}), ` +
      'or a stale lock can never be reclaimed and every contender falls through unserialised');
  }
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });

  const token = `${process.pid}:${Date.now()}:${crypto.randomBytes(8).toString('hex')}`;
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    if (_publishExclusive(lockPath, token)) return token;

    let raw = null;
    try { raw = String(fs.readFileSync(lockPath, 'utf8')); } catch { raw = null; }
    if (_isStale(raw, staleMs, Date.now()) && _stealStale(lockPath, token, staleMs, Date.now())) {
      return token;
    }

    if (Date.now() >= deadline) return null;
    // Spin, do not sleep: the caller's critical section is synchronous and
    // measured in microseconds, so yielding the loop would cost more than it saves.
    const until = Date.now() + 2;
    while (Date.now() < until) { /* brief */ }
  }
}

/**
 * Acquire an exclusive lock at `lockPath`, or return null. `opts.isLeftover(content)` says of a lock that its owner is
 * gone although its number is in use (see _isStale).
 *
 * @returns {string|null} the token to pass to `releaseFileLock`, or null on timeout.
 */
async function acquireFileLock(lockPath, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const staleMs = opts.staleMs ?? DEFAULT_STALE_MS;
  if (staleMs >= timeoutMs) {
    // Invariant 3, enforced rather than documented: this combination makes the
    // reclaim path dead code and every caller silently unserialised.
    throw new Error(`file-lock: staleMs (${staleMs}) must be below timeoutMs (${timeoutMs}), ` +
      'or a stale lock can never be reclaimed and every contender falls through unserialised');
  }
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });

  const token = `${process.pid}:${Date.now()}:${crypto.randomBytes(8).toString('hex')}`;
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    if (_publishExclusive(lockPath, token)) return token;

    let raw = null;
    try { raw = String(fs.readFileSync(lockPath, 'utf8')); } catch { raw = null; }
    if (_isStale(raw, staleMs, Date.now(), opts.isLeftover) && _stealStale(lockPath, token, staleMs, Date.now(), opts.isLeftover)) {
      return token;
    }

    if (Date.now() >= deadline) return null;
    await new Promise((r) => setTimeout(r, 25 + Math.floor(Math.random() * 25)));
  }
}

/**
 * Release a lock we hold.
 *
 * Verifies the token first: releasing unconditionally would let a process whose
 * lock was stolen (because it genuinely stalled past the stale window) delete
 * the NEW holder's lock on its way out, putting two processes inside the
 * critical section by way of the cleanup path.
 */
function releaseFileLock(lockPath, token) {
  try {
    if (String(fs.readFileSync(lockPath, 'utf8')) !== token) return false;
  } catch {
    return false;
  }
  try { fs.unlinkSync(lockPath); } catch {}
  return true;
}

/** The locks that this process has, or is taking. */
const held = new Set();

/** When the process with this number was started, or 0 where /proc doesn't say. */
function startOf(pid) {
  // Hundredths of a second, from a start that isn't the computer's everywhere. So they are only compared with our own.
  const ticksOf = (of) => {
    const stat = fs.readFileSync(`/proc/${of}/stat`, 'utf8');
    return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19]);
  };
  try { return Date.now() - process.uptime() * 1000 + (ticksOf(pid) - ticksOf(process.pid)) * 10; } catch { return 0; }
}

/**
 * The owner of this lock is gone, and its number was given to another process: to this one (after a restart in a
 * container), or to one that was started later than the lock was made, as after a restart of the computer.
 */
function isLeftover(lock) {
  const [pid, madeAt] = lock.split(':').map(Number);
  const since = Math.max(Date.now() - os.uptime() * 1000, startOf(pid));
  return pid === process.pid || madeAt < since - CLOCK_SLACK_MS;
}

/**
 * The same lock for one piece of work, also among the pieces of work of this process. Returns what gives it back, or null
 * when it stays taken for `timeoutMs`.
 */
async function holdFile(lockPath, { timeoutMs, staleMs }) {
  for (const deadline = Date.now() + timeoutMs; held.has(lockPath);) {
    if (Date.now() >= deadline) return null;
    await new Promise((r) => { setTimeout(r, 25); });
  }
  held.add(lockPath);
  let mine = null;
  try { mine = await acquireFileLock(lockPath, { timeoutMs, staleMs, isLeftover }); } finally {
    if (!mine) held.delete(lockPath);
  }
  return mine && (() => {
    releaseFileLock(lockPath, mine);
    held.delete(lockPath);
  });
}

module.exports = { holdFile, acquireFileLock, acquireFileLockSync, releaseFileLock, DEFAULT_STALE_MS, DEFAULT_TIMEOUT_MS };
