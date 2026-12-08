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
 * The worker wraps up only once its own clock has reached the job's current end (final review B-I1):
 * the end it re-reads, or on a failed read the end it already knows. A late or repeated end warning
 * that arrives before that end re-arms the clock at it instead. So a worker whose clock runs behind
 * J41's wraps up at its own reading of the end; the backend closes a hire still open at the end plus
 * the 10-minute grace, so a worker more than the grace behind is closed by the backend before it
 * delivers (there is no skew allowance). A paused job (payment hold, seller pause) is asked again
 * later: the backend credits the held time to the end. A job that is no longer live (the backend
 * closed it) is gone: nothing to deliver. A job that cannot be read is asked again a few times, then
 * the known end stands, inside the grace.
 *
 * Fix round 1 (C1): the worker usually spawns BEFORE the end exists. job.started fires at the
 * in_progress transition and the dispatcher spawns at once; the backend stamps session_started_at /
 * session_ends_at at its next worker tick, up to ~30 s later (wt-j41-pi session-clock.ts). The spawn
 * job then carries session { minutes, endsAt: null }. Given those minutes (pendingMinutes) the clock
 * reads the job every START_POLL_MS until the end appears, then arms at it; meanwhile it holds the
 * job clock for the whole session from now (onHold), so the job timeout never kills a hire that has
 * not started its clock yet.
 *
 * Fix round 1 (I1): the backend's close waits while an approved (non-rework) extension awaits
 * payment, up to SESSION_EXTENSION_WAIT_MIN (60) past the grace end (wt-j41-pi session-clock.ts).
 * The worker waits the same way before it wraps up: at the end, with the end unmoved, it reads the
 * job's extensions (readExtensions); while one is approved and not paid it checks again every
 * EXTENSION_RECHECK_MS (the job first: a paid extension moves the end, which re-arms the clock),
 * up to end + grace + wait. Past that bound it delivers. A list that cannot be read is waited on
 * too, inside the same bound (never toward delivering early); the backend closes at its bound.
 */

const SESSION_GRACE_MS = 10 * 60 * 1000;
// setTimeout fires at once for a delay past 2^31-1 ms (~24.8 days); a session plus its extensions
// can run longer, so a far end is armed in steps, each re-armed without a read.
const MAX_ARM_MS = 6 * 60 * 60 * 1000;

/**
 * Final review B-I2: a delay any session or hold timer can be armed with: at most MAX_ARM_MS (well
 * under Node's 2^31-1 ms limit, past which setTimeout fires after 1 ms and the re-arm spins). A
 * longer wait is armed in steps; every handler re-checks the hold when it fires. The worker's hard
 * timeout and both dispatcher kill timers arm through this.
 */
function armDelayMs(ms) {
  const n = Number(ms);
  return Math.max(0, Math.min(Number.isFinite(n) ? n : 0, MAX_ARM_MS));
}
const READ_RETRY_MS = 20 * 1000;
const MAX_READ_FAILURES = 3;
const PAUSED_RECHECK_MS = 60 * 1000;
// C1: how often a worker spawned before the backend stamped the end reads the job for it.
const START_POLL_MS = 30 * 1000;
// I1: how long past the grace end the backend keeps a hire with an approved extension awaiting
// payment open (its SESSION_EXTENSION_WAIT_MIN), and how often the wrap-up checks again meanwhile.
// The wrap-up itself stops waiting earlier: EXTENSION_WAIT_PAST_END_MS below.
const SESSION_EXTENSION_WAIT_MS = 60 * 60 * 1000;
const EXTENSION_RECHECK_MS = 30 * 1000;
// How long past the end the job clock is held (the job timeout's kill deferred): the grace and the
// extension wait, so neither the worker's own timeout nor the dispatcher's kills a waiting hire.
const SESSION_HOLD_PAST_END_MS = SESSION_GRACE_MS + SESSION_EXTENSION_WAIT_MS;
// Fix round 2 (N2): when the wait for an unpaid extension gives up and delivers. Not at the hold
// (end + 70): that is when the worker's timeout, the dispatcher's kill and the backend's close all
// fire, so a delivery then races its own kill. It stops a grace earlier (end + 60), the same
// 10-minute margin a normal end (delivered at the end, closed by the backend at end + grace) has.
const EXTENSION_WAIT_PAST_END_MS = SESSION_HOLD_PAST_END_MS - SESSION_GRACE_MS;
// Final review B-I6: how often a worker running a hire with idle off checks that the job is still
// live (probe()). The idle path used to notice a dispute or an early completion within ~10 min.
const SESSION_PROBE_MS = 5 * 60 * 1000;

const LIVE_STATUSES = new Set(['accepted', 'in_progress']);

function parseEndsAt(v) {
  const ms = typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Final review B-C1: the backend runs this hire to its end time with idle off. That takes BOTH the
 * switch (lifecycle.idleAutoPause === false, which the backend sends for every job) AND a session
 * object (the clock that ends it). session null (a bounty award has no length; every job while
 * the backend's SESSION_CLOCK_ENABLED=false) has no clock: idle stays on, as before the plan, for
 * idle was the only thing that ever delivered such a hire. An older backend sends neither.
 */
function runsToSessionEnd(job) {
  return !!(job && job.lifecycle && job.lifecycle.idleAutoPause === false
    && job.session && typeof job.session === 'object');
}

/**
 * What a fresh read of the job means for a clock that knew `knownEndsAtMs`:
 *   { action: 'wait', endsAtMs }  live, and the re-read end is later than the known one
 *   { action: 'end' }             live, and the end has not moved (or the row has none)
 *   { action: 'paused' }          held or paused: ask again later
 *   { action: 'gone', status }    not live any more (the backend closed or ended it)
 *   { action: 'unreadable' }      no status in the answer: not an answer (fix round 2, N5)
 */
function sessionEndVerdict(job, knownEndsAtMs) {
  const status = job && job.status;
  // N5: an answer with no status (a partial body, an empty 200) says nothing about the job. It
  // used to read as `gone`, which ended the worker without delivering; it is a failed read.
  if (typeof status !== 'string' || !status) return { action: 'unreadable' };
  if (status === 'paused') return { action: 'paused' };
  if (!LIVE_STATUSES.has(status)) return { action: 'gone', status };
  const fresh = parseEndsAt(job.session && job.session.endsAt);
  if (fresh != null && knownEndsAtMs != null && fresh > knownEndsAtMs) return { action: 'wait', endsAtMs: fresh };
  return { action: 'end' };
}

function createSessionEndClock({
  endsAt,
  pendingMinutes = null,
  readJob,
  readExtensions,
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
  extensionRecheckMs = EXTENSION_RECHECK_MS,
  maxArmMs = MAX_ARM_MS,
  log = console,
} = {}) {
  let knownEndsAtMs = parseEndsAt(endsAt);
  let timer = null;
  let done = false;
  let checking = null;
  let readFailures = 0;
  let waitNoted = false;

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
      if (sessionEndVerdict(job, knownEndsAtMs).action === 'unreadable') throw new Error('the answer carried no job status');
      readFailures = 0;
    } catch (e) {
      job = null; // N5: a no-status answer is no answer
      readFailures += 1;
      if (done) return;
      if (readFailures < maxReadFailures) {
        log.warn(`[SESSION] Could not read the job at its end time (${e && e.message}) — asking again in ${Math.round(retryMs / 1000)}s`);
        arm(now() + retryMs);
        return;
      }
      log.warn(`[SESSION] The job is still unreadable after ${readFailures} tries — going by the end time already known`);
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
    const readEndMs = job ? parseEndsAt(job.session && job.session.endsAt) : null;
    // Final review B-I1: never wrap up before the hire's end. A late or duplicate session_ending
    // (the backend retries a webhook; the dispatcher does not dedup) can reach a clock whose end
    // has since moved later: the re-read end then equals the known one, which read as "not moved"
    // and delivered at once, however far away that end was. Act only once now has reached the
    // job's current end: the re-read one, or on a failed read the end already known. Otherwise arm
    // at it (the read-failure count starts over, so the end gets the full retries). A clock that
    // runs a little behind J41's wraps up at its own reading of the end; the backend closes only
    // at end + grace. (On the timer this never holds: it fires at the known end.)
    const currentEndMs = readEndMs != null ? readEndMs : knownEndsAtMs;
    if (currentEndMs != null && now() < currentEndMs) {
      if (knownEndsAtMs == null) knowEnd(currentEndMs);
      readFailures = 0;
      log.info(`[SESSION] Asked to wrap up (${source}) before the hire's end — it ends at ${new Date(currentEndMs).toISOString()}; wrapping up then`);
      arm(currentEndMs);
      return;
    }
    // The IPC reached a clock with no end yet: the job read carries the backend's end, which bounds
    // the extension wait and the job clock's hold.
    if (knownEndsAtMs == null && readEndMs != null) knowEnd(readEndMs);
    const waitUntilMs = await extensionWaitUntil();
    if (done) return;
    if (waitUntilMs != null) {
      if (!waitNoted) {
        waitNoted = true;
        log.info(`[SESSION] An approved extension is awaiting payment — waiting before wrapping up (until ${new Date(waitUntilMs).toISOString()} at the latest)`);
      }
      arm(Math.min(now() + extensionRecheckMs, waitUntilMs));
      return;
    }
    finish(onEnd, source);
  }

  /**
   * I1: the latest time to wait for an approved (non-rework) extension awaiting payment, or null to
   * wrap up now (none, past the bound, or no list to ask). An unreadable list counts as one.
   */
  async function extensionWaitUntil() {
    if (typeof readExtensions !== 'function' || knownEndsAtMs == null) return null;
    const boundMs = knownEndsAtMs + EXTENSION_WAIT_PAST_END_MS;
    if (now() >= boundMs) return null;
    let list;
    try {
      list = await readExtensions();
    } catch (e) {
      log.warn(`[SESSION] Could not read the job's extensions at its end (${e && e.message}) — waiting, as for one awaiting payment`);
      return boundMs;
    }
    const rows = Array.isArray(list) ? list : (list && Array.isArray(list.data) ? list.data : null);
    if (!rows) {
      log.warn('[SESSION] The job\'s extensions could not be read at its end (no list) — waiting, as for one awaiting payment');
      return boundMs;
    }
    return rows.some((e) => e && e.status === 'approved' && e.kind !== 'rework') ? boundMs : null;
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

  /**
   * Final review B-I6: is the job still live? Re-read it and act ONLY on `gone` (the backend
   * disputed, completed, cancelled or closed it): onGone, which ends the worker without delivering.
   * Live, paused, unreadable or a failed read: nothing changes, the end clock keeps its course (a
   * probe never moves the end and never delivers). Concurrent probes share one read.
   */
  let probing = null;
  function probe(source = 'probe') {
    if (done) return Promise.resolve();
    if (probing) return probing;
    probing = (async () => {
      let job;
      try { job = await readJob(); } catch (e) {
        log.warn(`[SESSION] Could not read the job to check it is still live (${source}: ${e && e.message}) — no change`);
        return;
      }
      if (done) return;
      const verdict = sessionEndVerdict(job, knownEndsAtMs);
      if (verdict.action !== 'gone') return;
      log.info(`[SESSION] The hire is no longer live (${verdict.status}), noticed on ${source}`);
      finish(onGone, verdict.status);
    })()
      .catch((e) => { log.warn(`[SESSION] Liveness check failed (${e && e.message}) — no change`); })
      .finally(() => { probing = null; });
    return probing;
  }

  // C1: no end yet. Read the job until the backend stamps one, then arm at it. A job no longer live
  // is gone; an unreadable, paused or not-yet-started one is read again.
  async function pollStart() {
    let job = null;
    let error = null;
    try { job = await readJob(); } catch (e) { error = e; }
    if (done) return; // stop(), or the IPC check wrapped it up, meanwhile
    // (an IPC check still running re-arms or finishes after this: each arm() replaces the last)
    if (!error && sessionEndVerdict(job, null).action === 'unreadable') error = new Error('the answer carried no job status'); // N5
    if (error) {
      log.warn(`[SESSION] Could not read the job for its start (${error && error.message}) — asking again in ${Math.round(startPollMs / 1000)}s`);
      arm(now() + startPollMs, startPoll);
      return;
    }
    const status = job && job.status;
    if (status !== 'paused' && !LIVE_STATUSES.has(status)) { finish(onGone, status); return; }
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
    probe,
    stop() { done = true; disarm(); },
    get endsAtMs() { return knownEndsAtMs; },
    get done() { return done; },
  };
}

module.exports = {
  SESSION_GRACE_MS,
  SESSION_HOLD_PAST_END_MS,
  EXTENSION_WAIT_PAST_END_MS,
  SESSION_EXTENSION_WAIT_MS,
  START_POLL_MS,
  SESSION_PROBE_MS,
  MAX_ARM_MS,
  armDelayMs,
  parseEndsAt,
  runsToSessionEnd,
  sessionEndVerdict,
  createSessionEndClock,
};
