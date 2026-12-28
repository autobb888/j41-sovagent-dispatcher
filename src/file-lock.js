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
 *     lock. So a steal must re-read inside an exclusive gate, and no gate file is
 *     ever moved or deleted by anyone but its creator (steal-gate.enterStealGate).
 *
 *  3. **The stale window must be SMALLER than the acquire deadline.** Otherwise
 *     the reclaim path is unreachable: every contender times out before the lock
 *     is old enough to steal, and they all fall through to doing the work
 *     unserialised — which is worse than not having a lock, because the code
 *     reads as if it were protected.
 *
 * The takeover itself lives in steal-gate.js and is shared with `acquireSendLock`
 * and the send-history lock: three hand copies of it drifted apart, and all three
 * had the same race around an orphaned gate (fix round 1). They still never share a lock
 * namespace: a bug in one money path must not be able to reach into another.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

/** Below the acquire deadline, on purpose — see invariant 3. */
const DEFAULT_STALE_MS = 2000;
const DEFAULT_TIMEOUT_MS = 5000;
const GATE_STALE_MS = 2000;
// Final review M6: a sync holder from another pid namespace older than this fails the acquire at
// once (steal-gate.stuckForeignOwner) instead of spinning the full timeout on the event loop.
const FOREIGN_STUCK_MS = 60_000;
/** The times in a lock and in /proc are only so exact. */
const CLOCK_SLACK_MS = 2000;

const sg = require('./steal-gate');

/** Publish `dest` complete or not at all (link), or false if it exists (steal-gate.publishExclusive). */
function _publishExclusive(dest, content) {
  return sg.publishExclusive(dest, content);
}

/**
 * Is this lock's holder gone, as opposed to slow? Liveness by pid + boot nonce + pid namespace
 * (steal-gate.ownerAlive); age only for a token naming no pid. `isLeftover(raw)`, if given, may say so of one whose
 * number is in use (holdFile only).
 */
function _isStale(lockPath, raw, staleMs, now, isLeftover = () => false) {
  if (typeof raw !== 'string') return true; // unreadable → stale
  if (!raw) { // somebody writes it just now, where the system knows no links (steal-gate.publishExclusive), or died doing so
    try { return now - fs.statSync(lockPath).mtimeMs > staleMs; } catch { return false; }
  }
  if (isLeftover(raw)) return true;
  const owner = sg.parseOwner(raw);
  const alive = sg.ownerAlive(owner);
  if (alive !== null) return !alive;
  return !owner.ts || (now - owner.ts) > staleMs;
}

/**
 * Take the stale lock, or prove we must not: steal-gate.takeOverStaleLock, the one takeover
 * shared by every lock here. Fix round 1 (same class as M9): this used to reclaim an orphaned
 * gate by renaming it away and checking the moved bytes. A contender that judged the orphan
 * before a peer reclaimed it then moved the PEER's live gate aside, and a third process got in
 * while the path was empty. No gate is moved or deleted by anyone but its creator now.
 */
function _stealStale(lockPath, token, staleMs, isLeftover) {
  return sg.takeOverStaleLock(lockPath, token, (cur) => _isStale(lockPath, cur, staleMs, Date.now(), isLeftover),
    { staleMs: GATE_STALE_MS, label: `file lock ${lockPath}`, isLeftover });
}

/**
 * Acquire an exclusive lock SYNCHRONOUSLY, or return null.
 *
 * Same core as the async version — same atomic publish, same liveness test, same
 * gated steal — differing only in that it spins rather than awaiting between
 * retries. That matters for callers whose critical section is itself
 * synchronous: making them async to borrow a lock would push `await` up through
 * a hot request path for no benefit. `restMs`: it sleeps about that long between two tries instead, for a lock
 * that is held while a disk writes.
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
  const foreignStuckMs = opts.foreignStuckMs === undefined ? FOREIGN_STUCK_MS : opts.foreignStuckMs;
  if (staleMs >= timeoutMs) {
    throw new Error(`file-lock: staleMs (${staleMs}) must be below timeoutMs (${timeoutMs}), ` +
      'or a stale lock can never be reclaimed and every contender falls through unserialised');
  }
  fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });

  const token = sg.ownerToken();
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    if (_publishExclusive(lockPath, token)) return token;

    let raw = null;
    try { raw = String(fs.readFileSync(lockPath, 'utf8')); } catch { raw = null; }
    if (_isStale(lockPath, raw, staleMs, Date.now()) && _stealStale(lockPath, token, staleMs)) {
      return token;
    }
    if (foreignStuckMs !== null) {
      const stuck = sg.stuckForeignOwner(raw, { minAgeMs: foreignStuckMs });
      if (stuck) {
        // Also an operator item in `ctl` health: the caller may swallow the throw.
        sg.reportBlockedLock({ label: `file lock ${lockPath}`, why: 'foreign', files: [lockPath], raw, pid: stuck.pid });
        throw new Error(sg.stuckForeignMessage(lockPath, stuck));
      }
    }

    if (Date.now() >= deadline) return null;
    // Spin, do not sleep: the caller's critical section is synchronous and
    // measured in microseconds, so yielding the loop would cost more than it saves.
    if (opts.restMs) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, opts.restMs * (1 + Math.random()));
      continue;
    }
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

  const token = sg.ownerToken();
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    if (_publishExclusive(lockPath, token)) return token;

    let raw = null;
    try { raw = String(fs.readFileSync(lockPath, 'utf8')); } catch { raw = null; }
    if (_isStale(lockPath, raw, staleMs, Date.now(), opts.isLeftover) && _stealStale(lockPath, token, staleMs, opts.isLeftover)) {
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

/**
 * Run `fn` holding the lock, synchronously. Throws when the lock cannot be had: a read-modify-write
 * without it could drop what another process just stored.
 */
function withFileLockSync(lockPath, fn, opts = {}) {
  const token = acquireFileLockSync(lockPath, opts);
  if (!token) throw new Error(`${path.basename(lockPath)} is busy (another process holds it)`);
  try { return fn(); } finally { releaseFileLock(lockPath, token); }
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
 * container), or to one that was started later than the lock was made, as after a restart of the computer. A number of
 * another container means nothing here: steal-gate.js judges that. Only for the locks of holdFile, which keep an order of
 * data to one program: nothing is paid on their word alone, and a payment has a lock of its own, where a doubt holds.
 */
function isLeftover(lock) {
  const { pid, ts, ns } = sg.parseOwner(lock);
  if (!pid || (ns !== null && ns !== sg.PID_NS)) return false;
  const since = Math.max(Date.now() - os.uptime() * 1000, startOf(pid));
  return pid === process.pid || ts < since - CLOCK_SLACK_MS;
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

module.exports = { holdFile, isLeftover, acquireFileLock, acquireFileLockSync, releaseFileLock, withFileLockSync, DEFAULT_STALE_MS, DEFAULT_TIMEOUT_MS };
