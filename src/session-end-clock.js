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
 *
 * Fix round 1 (C1): the worker usually spawns BEFORE the end exists. job.started fires at the
 * in_progress transition and the dispatcher spawns at once; the backend stamps session_started_at /
 * session_ends_at at its next worker tick, up to ~30 s later (wt-j41-pi session-clock.ts). The spawn
 * job then carries session { minutes, endsAt: null }. Given those minutes (pendingMinutes) the clock
 * reads the job every START_POLL_MS until the end appears, then arms at it; meanwhile it holds the
 * job clock for the whole session from now (onHold), so the job timeout never kills a hire that has
 * not started its clock yet.
 */

const SESSION_GRACE_MS = 10 * 60 * 1000;
// setTimeout fires at once for a delay past 2^31-1 ms (~24.8 days); a session plus its extensions
// can run longer, so a far end is armed in steps, each re-armed without a read.
const MAX_ARM_MS = 6 * 60 * 60 * 1000;
const READ_RETRY_MS = 20 * 1000;
const MAX_READ_FAILURES = 3;
const PAUSED_RECHECK_MS = 60 * 1000;
// C1: how often a worker spawned before the backend stamped the end reads the job for it.
const START_POLL_MS = 30 * 1000;
// How long past the end the job clock is held (the job timeout's kill deferred): the grace.
const SESSION_HOLD_PAST_END_MS = SESSION_GRACE_MS;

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
  pendingMinutes = null,
  readJob,
  onEnd,
  onGone,
  onEndsAt,
  onHold,
  now = Date.now,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  retryMs = READ_RETRY_MS,
  maxReadFailures = MAX_READ_FAILURES,
  pausedRecheckMs = PAUSED_RECHECK_MS,
  startPollMs = START_POLL_MS,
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

  function hold(untilMs) {
    if (typeof onHold === 'function') onHold(untilMs);
  }

  function knowEnd(ms) {
    knownEndsAtMs = ms;
    if (typeof onEndsAt === 'function') onEndsAt(ms);
    hold(ms + SESSION_HOLD_PAST_END_MS);
  }

  function arm(atMs, fire = () => check('timer')) {
    disarm();
    if (done) return;
    const delay = Math.max(0, Math.min(atMs - now(), maxArmMs));
    timer = setTimer(() => {
      timer = null;
      if (done) return;
      if (now() < atMs) { arm(atMs, fire); return; } // a capped step, not the end yet
      fire();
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
      knowEnd(verdict.endsAtMs);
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

  // C1: no end yet. Read the job until the backend stamps one, then arm at it. A job no longer live
  // is gone; an unreadable, paused or not-yet-started one is read again.
  async function pollStart() {
    let job = null;
    let error = null;
    try { job = await readJob(); } catch (e) { error = e; }
    if (done) return; // stop(), or the IPC check wrapped it up, meanwhile
    // (an IPC check still running re-arms or finishes after this: each arm() replaces the last)
    if (error) {
      log.warn(`[SESSION] Could not read the job for its start (${error && error.message}) — asking again in ${Math.round(startPollMs / 1000)}s`);
      arm(now() + startPollMs, startPoll);
      return;
    }
    const status = job && job.status;
    if (status !== 'paused' && !LIVE_STATUSES.has(status)) { finish(onGone, status || 'unknown'); return; }
    const fresh = parseEndsAt(job.session && job.session.endsAt);
    if (fresh == null) { arm(now() + startPollMs, startPoll); return; }
    knowEnd(fresh);
    log.info(`[SESSION] The hire's clock started; it ends at ${new Date(fresh).toISOString()}`);
    arm(fresh);
  }

  function startPoll() {
    pollStart().catch((e) => {
      log.warn(`[SESSION] Start check failed (${e && e.message}) — asking again in ${Math.round(startPollMs / 1000)}s`);
      if (!done) arm(now() + startPollMs, startPoll);
    });
  }

  return {
    start() {
      if (done) return;
      if (knownEndsAtMs != null) { knowEnd(knownEndsAtMs); arm(knownEndsAtMs); return; }
      const minutes = Number(pendingMinutes);
      if (pendingMinutes == null || !Number.isFinite(minutes) || minutes <= 0) return; // no session: only the IPC ends it
      hold(now() + minutes * 60 * 1000 + SESSION_HOLD_PAST_END_MS);
      arm(now() + startPollMs, startPoll);
    },
    check,
    stop() { done = true; disarm(); },
    get endsAtMs() { return knownEndsAtMs; },
    get done() { return done; },
  };
}

module.exports = {
  SESSION_GRACE_MS,
  SESSION_HOLD_PAST_END_MS,
  START_POLL_MS,
  MAX_ARM_MS,
  parseEndsAt,
  sessionEndVerdict,
  createSessionEndClock,
};
