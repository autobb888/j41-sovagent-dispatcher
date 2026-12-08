'use strict';
/**
 * Hire duration (J41 2026-12-06 plan, Task 2): the worker's session-end clock.
 *
 * An agent or data hire lasts its listing's length. The backend owns the clock: at the end it warns
 * (webhook job.session_ending), and 10 minutes later (the grace) it closes a hire still open as
 * delivered. The worker wraps up at the end so the buyer gets the work, not the automatic close:
 *
 *  - armed at the end the worker knows (SESSION_ENDS_AT / job.session.endsAt);
 *  - at that time, or at once on the session_ending IPC, it re-reads the job;
 *  - the end moved later (a paid extension, a credited payment hold or seller pause, the reject-
 *    delivery grace) → armed again at the new end;
 *  - otherwise → onEnd once: the worker posts its wrap-up line and delivers.
 *
 * "Moved later" compares the re-read end with the end the clock knew, not with this machine's clock,
 * so a worker whose clock runs a little behind J41's still wraps up when the backend says the end has
 * come. A paused job (payment hold, seller pause) is asked again later: the backend credits the held
 * time to the end. A job that is no longer live (the backend closed it) is gone: nothing to deliver.
 * A job that cannot be read is asked again a few times, then the known end stands, inside the grace.
 */

const SESSION_GRACE_MS = 10 * 60 * 1000;
// setTimeout fires at once for a delay past 2^31-1 ms (~24.8 days); a session plus its extensions
// can run longer, so a far end is armed in steps, each re-armed without a read.
const MAX_ARM_MS = 6 * 60 * 60 * 1000;
const READ_RETRY_MS = 20 * 1000;
const MAX_READ_FAILURES = 3;
const PAUSED_RECHECK_MS = 60 * 1000;

const LIVE_STATUSES = new Set(['accepted', 'in_progress']);

function parseEndsAt(v) {
  const ms = typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

/**
 * What a fresh read of the job means for a clock that knew `knownEndsAtMs`:
 *   { action: 'wait', endsAtMs }  live, and the re-read end is later than the known one
 *   { action: 'end' }             live, and the end has not moved (or the row has none)
 *   { action: 'paused' }          held or paused: ask again later
 *   { action: 'gone', status }    not live any more (the backend closed or ended it)
 */
function sessionEndVerdict(job, knownEndsAtMs) {
  const status = job && job.status;
  if (status === 'paused') return { action: 'paused' };
  if (!LIVE_STATUSES.has(status)) return { action: 'gone', status: status || 'unknown' };
  const fresh = parseEndsAt(job.session && job.session.endsAt);
  if (fresh != null && knownEndsAtMs != null && fresh > knownEndsAtMs) return { action: 'wait', endsAtMs: fresh };
  return { action: 'end' };
}

function createSessionEndClock({
  endsAt,
  readJob,
  onEnd,
  onGone,
  onEndsAt,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  retryMs = READ_RETRY_MS,
  maxReadFailures = MAX_READ_FAILURES,
  pausedRecheckMs = PAUSED_RECHECK_MS,
  maxArmMs = MAX_ARM_MS,
  log = console,
} = {}) {
  let knownEndsAtMs = parseEndsAt(endsAt);
  let timer = null;
  let done = false;
  let checking = null;
  let readFailures = 0;

  function disarm() {
    if (timer) { clearTimer(timer); timer = null; }
  }

  function arm(atMs) {
    disarm();
    if (done) return;
    const delay = Math.max(0, Math.min(atMs - now(), maxArmMs));
    timer = setTimer(() => {
      timer = null;
      if (done) return;
      if (now() < atMs) { arm(atMs); return; } // a capped step, not the end yet
      check('timer');
    }, delay);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  function finish(fn, arg) {
    done = true;
    disarm();
    if (typeof fn === 'function') fn(arg);
  }

  async function runCheck(source) {
    let job = null;
    try {
      job = await readJob();
      readFailures = 0;
    } catch (e) {
      readFailures += 1;
      if (done) return;
      if (readFailures < maxReadFailures) {
        log.warn(`[SESSION] Could not read the job at its end time (${e && e.message}) — asking again in ${Math.round(retryMs / 1000)}s`);
        arm(now() + retryMs);
        return;
      }
      log.warn(`[SESSION] The job is still unreadable after ${readFailures} tries — wrapping up on the end time already known`);
    }
    if (done) return;
    const verdict = job ? sessionEndVerdict(job, knownEndsAtMs) : { action: 'end' };
    if (verdict.action === 'wait') {
      knownEndsAtMs = verdict.endsAtMs;
      if (typeof onEndsAt === 'function') onEndsAt(knownEndsAtMs);
      log.info(`[SESSION] The hire's end moved later, to ${new Date(knownEndsAtMs).toISOString()}`);
      arm(knownEndsAtMs);
      return;
    }
    if (verdict.action === 'paused') {
      arm(now() + pausedRecheckMs);
      return;
    }
    if (verdict.action === 'gone') {
      finish(onGone, verdict.status);
      return;
    }
    finish(onEnd, source);
  }

  /** Re-read now (the end time, or the session_ending IPC). Concurrent calls share one check. */
  function check(source = 'check') {
    if (done) return Promise.resolve();
    if (checking) return checking;
    disarm();
    checking = runCheck(source)
      .catch((e) => {
        log.warn(`[SESSION] End-time check failed (${e && e.message}) — asking again in ${Math.round(retryMs / 1000)}s`);
        arm(now() + retryMs);
      })
      .finally(() => { checking = null; });
    return checking;
  }

  return {
    start() {
      if (done || knownEndsAtMs == null) return;
      if (typeof onEndsAt === 'function') onEndsAt(knownEndsAtMs);
      arm(knownEndsAtMs);
    },
    check,
    stop() { done = true; disarm(); },
    get endsAtMs() { return knownEndsAtMs; },
    get done() { return done; },
  };
}

module.exports = {
  SESSION_GRACE_MS,
  MAX_ARM_MS,
  parseEndsAt,
  sessionEndVerdict,
  createSessionEndClock,
};
