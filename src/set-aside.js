'use strict';
/**
 * A stop of the dispatcher sets its live hires aside; the next start continues them.
 *
 * On disk they are entries of the reactivation queue (reactivation-queue.json) with
 * `setAside: true`. Crash recovery leaves every job in that queue alone, so nothing is refunded
 * because of the stop. In order:
 *
 *   stop   parkLiveHires      the queue, on disk with a flush, before anything else; then a mark in
 *                             each job folder
 *          signalSetAside     each worker finishes the answer it is writing and leaves
 *          drainSetAside      waits for them (bounded); one that does not leave is killed
 *   away   parkOne            the same for one hire, while the dispatcher runs on: our Verus node is away and its worker can't sign
 *   start  resumeSetAside     asks Junction41 about each one, then starts it, or lets it go
 *
 * Rentals are not set aside: the machine keeps running and the lease file brings it back.
 * Everything that touches Docker, the platform or a job folder comes in through `deps`.
 */
const rq = require('./reactivation-queue.js');
const paySig = require('./payment-signal.js');
const { platformMs } = require('./answer-journal.js');
const { payeeOf } = require('./hire-or-refund.js');
const { isSentBack, workOf } = require('./send-back');

const WORKER_FINISH_MS = 20000;   // how long a worker may take for the answer it is writing
const WORKER_LEAVE_MS = 25000;    // then: its line to the buyer, the canary, the exit
const STARTING_MS = 60000;        // a job whose start was under way when the stop came
const CONFIRMED_MS = 90000;       // how long Junction41's answer "still running" is good for
const KEEP_FIRST_STOP_MS = 10 * 60 * 1000;

const id8 = (jobId) => String(jobId).substring(0, 8);
const isRental = (a) => !!a && a.kind === 'gpu-rental';
const queueOf = (state) => (Array.isArray(state.reactivationQueue) ? state.reactivationQueue : []);

function setAsideEntry(state, jobId) {
  return queueOf(state).find((e) => e && e.setAside && e.job && e.job.id === jobId) || null;
}

/** Labour hires with a worker that are not set aside yet. */
function liveHires(state) {
  return [...state.active].filter(([, a]) => a && !isRental(a) && !a._setAside && !a._stopping && !a._paymentFailed);
}

/** This hire waits in the queue from now on. `since`: from when on the next worker reads what the buyer wrote. */
function enqueue(state, jobId, a, { now, since = now }) {
  const job = a.job || { id: jobId };
  // Stopped again right after a start: the worker may not have come to what the buyer wrote in
  // the first break, so the look-back still begins there.
  const earlier = Number(job.setAsideAt);
  const setAsideAt = earlier > 0 && now - (a.startedAt || 0) < KEEP_FIRST_STOP_MS ? Math.min(earlier, since) : since;
  rq.removeJob(state.reactivationQueue, jobId);
  state.reactivationQueue.push({
    job, agentId: a.agentId, pausedAt: now, pauseTtlMin: a.pauseTtlMin ?? rq.pauseMinutes(job),
    readyToRespawn: true, setAside: true, setAsideAt, startedAt: a.startedAt || now, payee: payeeOf(a), ...(a.sentBack && { sentBack: a.sentBack.work }),
  });
}

/**
 * One hire, while the dispatcher runs on: its worker left, or is to, because the key can't sign. True once it is on the disk; until then its row in
 * active-jobs.json has to stay.
 */
function parkOne(state, jobId, a, { persist, since, clearJobTimeout = () => {}, now = Date.now() }) {
  a._setAside = true;
  a._pausing = true;
  clearJobTimeout(a);
  enqueue(state, jobId, a, { now, since: Math.min(since ?? now, now) });
  return persist(state.reactivationQueue) === true;
}

/**
 * Step 1. Synchronous on purpose: `docker stop` gives ten seconds in all, and this must be on disk
 * before anything slower begins. `persist` returns false when the file could not be written; the
 * rows in active-jobs.json then stay, and the next start decides as after a crash.
 */
function parkLiveHires(state, { persist, mark = () => {}, clearJobTimeout = () => {}, now = Date.now(), log = console } = {}) {
  const ids = [];
  for (const [jobId, a] of liveHires(state)) {
    a._setAside = true;
    a._pausing = true; // every other path leaves a worker alone that is on its way out
    clearJobTimeout(a);
    enqueue(state, jobId, a, { now });
    ids.push(jobId);
  }
  // A hire of the last stop that is being started this very moment is in neither place.
  const starting = [...(state._respawning ? state._respawning.values() : [])]
    .filter((e) => !state.active.has(e.job.id) && !rq.has(state.reactivationQueue, e.job.id));
  const written = ids.length === 0 && !starting.length ? state._setAsideWritten !== false
    : persist([...state.reactivationQueue, ...starting]) === true;
  state._setAsideWritten = written;
  // Then the job folders: a worker that is sent SIGTERM before it hears of this waits for the mark.
  for (const jobId of ids) { try { mark(jobId); } catch (e) { log.warn(`   ⚠️  ${id8(jobId)}: its folder could not be marked (${e.message})`); } }
  if (ids.length && written) {
    log.log(`\n⏸️  ${ids.length} live hire(s) set aside: ${ids.map(id8).join(', ')}. They go on at the next start; nothing is delivered or refunded.`);
  } else if (ids.length) {
    log.error(`\n❌ ${ids.length} live hire(s) could NOT be set aside on disk (${ids.map(id8).join(', ')}). `
      + 'If that does not change before the exit, the next start queues a refund for each, for you to approve or reject.');
  }
  return { ids, written };
}

/** Step 2. An older worker image does not know the message; drainSetAside bounds it. */
function signalSetAside(state, ids, { send, finishMs = WORKER_FINISH_MS, leaveMs = WORKER_LEAVE_MS, now = Date.now(), log = console } = {}) {
  for (const jobId of ids) {
    const a = state.active.get(jobId);
    if (!a) continue;
    a._setAsideDeadline = now + finishMs + leaveMs;
    let sent = false;
    try { sent = send(a, { type: 'set_aside', jobId, finishMs }); } catch { sent = false; }
    if (!sent) log.warn(`   ⚠️  ${id8(jobId)}: the worker could not be told; it is stopped if it does not leave`);
  }
}

/**
 * Wait until every set-aside worker is gone. A job whose start was already under way is set aside
 * as soon as it has a worker. Never throws: the exit follows whatever happens here.
 */
async function drainSetAside(state, deps) {
  const {
    workerGone, killWorker, releaseWorker, persistActive, park, signal,
    progress = () => {}, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), tickMs = 250, log = console,
  } = deps;
  const startingUntil = now() + STARTING_MS;
  const out = { left: [], killed: [] };
  for (;;) {
    if (liveHires(state).length) signal(park().ids);
    const leaving = [...state.active].filter(([, a]) => a && a._setAside);
    const starting = state._startingJobs && state._startingJobs.size > 0 && now() < startingUntil;
    if (!leaving.length && !starting) break;
    for (const [jobId, a] of leaving) {
      progress(jobId);
      let killed = false;
      try {
        if (!(await workerGone(jobId, a))) {
          if (now() < a._setAsideDeadline) continue;
          killed = true;
          log.warn(`   ⚠️  ${id8(jobId)}: the worker did not leave in time — stopping it. The hire goes on at the next start.`);
          await killWorker(jobId, a);
        }
        await releaseWorker(jobId, a, { killed });
      } catch (e) {
        log.warn(`   ⚠️  ${id8(jobId)}: ${e.message}`);
        if (!killed && now() < a._setAsideDeadline) continue;
      }
      (killed ? out.killed : out.left).push(jobId);
      if (state.active.get(jobId) === a) state.active.delete(jobId);
    }
    progress();
    await sleep(tickMs);
  }
  // Not written so far (a full disk may have room again): once more, and the rows of
  // active-jobs.json go only when the queue holds the jobs.
  if (state._setAsideWritten === false) {
    state._setAsideWritten = deps.persistQueue(state.reactivationQueue) === true;
    if (state._setAsideWritten) log.log('   The live hires are set aside on disk now, on the second try.');
  }
  if (state._setAsideWritten !== false) persistActive();
  return out;
}

/** Junction41's word on a set-aside hire: what the next start does with it. */
function setAsideVerdict(job) {
  if (!job || typeof job !== 'object' || !job.status) return 'ask-again';
  const pay = paySig.classifyJobPayment(job);
  if (pay === 'hold') return 'payment-hold';
  if (pay === 'failed') return 'payment-failed';
  if (pay === 'live') return 'start';
  if (job.status === 'paused') return 'paused';
  if (job.status === 'disputed' || job.status === 'rework') return 'other-path';
  if (job.status === 'requested') return 'ask-again'; // never true of a hire that had a worker
  return 'over';
}

function confirmed(state, jobId, now = Date.now()) {
  const at = state._setAsideConfirmed && state._setAsideConfirmed.get(jobId);
  return Number.isFinite(at) && now - at < CONFIRMED_MS;
}

/** May this queue entry be started now? A set-aside hire only on a fresh answer of Junction41. */
function mayStart(state, entry, now = Date.now()) {
  return !entry.setAside || confirmed(state, entry.job.id, now);
}

/**
 * Places kept for hires that were set aside, so a new hire never takes one. A hire this dispatcher
 * cannot start at all (its sovagent is not here, or Junction41 does not know the job) keeps none.
 */
function placesKept(state) {
  const cannot = state._setAsideCannot || new Map();
  return queueOf(state).filter((e) => e && e.setAside && e.job && !cannot.has(e.job.id)).length;
}

/**
 * A job whose worker knows of its dispute and only waits: for the seller's answer, a refund, or the payment of a rework. A
 * rental's machine runs on. Once a rework starts, the status sent to the worker is another one, and the job counts again.
 */
function waitsOnDispute(state, jobId) {
  return !!state._lastSentStatus && state._lastSentStatus.get(jobId) === 'disputed' && !isRental(state.active.get(jobId));
}

/** How many places are taken by jobs that are worked on. Sealed hires have a list of their own (sealed-hires/service.js). */
function placesTaken(state) {
  return [...state.active.keys()].filter((jobId) => !waitsOnDispute(state, jobId)).length + (state.sealedHires?.working() ?? 0);
}

/** How many more by jobs that are just being started: a job stands in `active` only once its worker runs. `but`: the one that asks. */
function placesStarting(state, but = null) {
  return [...(state._startingJobs ?? [])].filter((jobId) => jobId !== but && !state.active.has(jobId)).length;
}

/** Is there no place left for a hire that is not running yet? */
function fullForNewHires(state, maxAgents, { but = null } = {}) {
  return placesTaken(state) + placesStarting(state, but) + placesKept(state) >= maxAgents;
}

/** Order of starting: hires that were set aside, the oldest hire first; one that failed waits. */
function nextToStart(state, { skip = new Set(), now = Date.now() } = {}) {
  const fails = state._setAsideFails || new Map();
  const age = (e) => {
    if (!e.setAside) return e.pausedAt;
    const t = platformMs(e.job && e.job.createdAt);
    return Number.isFinite(t) ? t : e.startedAt || e.pausedAt;
  };
  const ready = queueOf(state).filter((e) => e && e.readyToRespawn && !skip.has(e.job.id) && mayStart(state, e, now));
  if (!ready.length) return null;
  return ready.reduce((a, b) => {
    if (!!a.setAside !== !!b.setAside) return a.setAside ? a : b;
    const fa = fails.get(a.job.id) || 0; const fb = fails.get(b.job.id) || 0;
    if (fa !== fb) return fa < fb ? a : b;
    return age(b) < age(a) ? b : a;
  });
}

/**
 * At start, and again at every poll while one is left: ask Junction41 about each set-aside hire.
 * No answer keeps the entry for the next time. Then start as many as there are places.
 */
async function resumeSetAside(state, deps) {
  const { getJob, stopOldWorker, letGo, failPayment, respawn, persist, toRefund = () => false, isLabour = () => true, isSale = () => false, canSign = async () => true, now = Date.now, log = console } = deps;
  const entries = queueOf(state).filter((e) => e && e.setAside && e.job && e.job.id);
  if (!entries.length || state.shuttingDown || state._setAsideAsking) return { asked: 0 };
  state._setAsideAsking = true;
  for (const k of ['_setAsideConfirmed', '_setAsideCannot', '_setAsideFails']) if (!state[k]) state[k] = new Map();
  if (!state._setAsideSaid) state._setAsideSaid = new Map();
  if (!state._oldWorkerGone) state._oldWorkerGone = new Set();
  const signs = new Map(); // agent id -> does its key sign now?
  state._setAsideUnsigned = new Set();
  const sayOnce = (jobId, text) => {
    if (state._setAsideSaid.get(jobId) === text) return;
    state._setAsideSaid.set(jobId, text);
    log.warn(`[Set aside] ${id8(jobId)}: ${text}`);
  };
  const out = { asked: entries.length, start: [], paused: [], held: [], over: [], waiting: [], refund: [] };
  // It cannot go on here at all: its refund waits for the seller. On file first, then off this queue.
  const refunded = (e, why) => {
    if (!toRefund(e, why)) return false;
    rq.removeJob(state.reactivationQueue, e.job.id);
    out.refund.push(e.job.id);
    return true;
  };
  try {
    for (const e of entries) {
      if (state.shuttingDown) break;
      const jobId = e.job.id;
      // The worker of before the stop may still be there (the stop was a kill). Two workers would
      // both answer the buyer.
      if (!state._oldWorkerGone.has(jobId)) {
        if (!(await stopOldWorker(jobId))) { out.waiting.push(jobId); sayOnce(jobId, 'its worker from before the stop could not be stopped; asked again at the next poll'); continue; }
        state._oldWorkerGone.add(jobId);
      }
      const agentInfo = (state.agents || []).find((a) => a && a.id === e.agentId);
      if (isSale(agentInfo || { id: e.agentId }, e.job)) { // no worker and no refund from here: its own file says how far it is
        rq.removeJob(state.reactivationQueue, jobId);
        out.over.push(jobId);
        continue;
      }
      if (!agentInfo) {
        if (refunded(e, `its sovagent ${e.agentId} is not in this dispatcher any more`)) continue;
        out.waiting.push(jobId);
        state._setAsideCannot.set(jobId, 'agent');
        sayOnce(jobId, `its sovagent ${e.agentId} does not run here; the hire waits until it does`);
        continue;
      }
      // A worker that can't sign would only wait. And it is asked before Junction41 is: a sign-in needs a signature too.
      if (!signs.has(agentInfo.id)) signs.set(agentInfo.id, await canSign(agentInfo));
      if (!signs.get(agentInfo.id)) {
        out.waiting.push(jobId);
        state._setAsideUnsigned.add(jobId);
        sayOnce(jobId, 'your Verus node can\'t sign for it yet; it goes on by itself once the node can');
        continue;
      }
      let job = null;
      try { job = await getJob(agentInfo, jobId); } catch (err) {
        // 404 is an answer: Junction41 does not know the hire. Anything else is an outage, and it waits.
        if (err && err.statusCode === 404 && setAsideEntry(state, jobId) && refunded(e, 'Junction41 does not know it any more')) continue;
        out.waiting.push(jobId);
        if (err && err.statusCode === 404) state._setAsideCannot.set(jobId, 'unknown job');
        sayOnce(jobId, `Junction41 gave no answer (${err && err.message}); the hire stays set aside and is asked about again`);
        continue;
      }
      if (!setAsideEntry(state, jobId)) continue; // taken off the queue while we asked
      state._setAsideCannot.delete(jobId);
      const verdict = setAsideVerdict(job);
      if (verdict === 'ask-again') {
        out.waiting.push(jobId);
        sayOnce(jobId, `Junction41's answer cannot be used (status ${job && job.status}); asked again`);
        continue;
      }
      state._setAsideSaid.delete(jobId);
      if (verdict === 'start' && !isLabour(job)) {
        // A rental or a sale that was cut off while it was being set up: no worker can go on with it.
        if (!refunded(e, 'it was cut off while it was being set up')) out.waiting.push(jobId);
      } else if (verdict === 'start') {
        e.job = { ...job, setAsideAt: e.setAsideAt };
        if (isSentBack(job)) e.sentBack = workOf(job);
        e.readyToRespawn = true;
        state._setAsideConfirmed.set(jobId, now());
        out.start.push(jobId);
      } else if (verdict === 'paused' || verdict === 'payment-hold') {
        delete e.setAside; // the look-back stays: it is needed whenever the hire goes on
        e.job = { ...job, setAsideAt: e.setAsideAt };
        e.readyToRespawn = false;
        e.pausedAt = now();
        if (verdict === 'payment-hold') e.paymentHold = true;
        (verdict === 'paused' ? out.paused : out.held).push(jobId);
        log.log(`[Set aside] ${id8(jobId)}: ${verdict === 'paused' ? 'paused on Junction41 — it goes on when the buyer resumes it' : 'its payment is held — it goes on when the payment settles'}`);
      } else if (verdict === 'payment-failed') {
        await failPayment(agentInfo, job); // takes it off the queue, as the payment signal would
        out.held.push(jobId);
      } else {
        rq.removeJob(state.reactivationQueue, jobId);
        out.over.push(jobId);
        log.log(verdict === 'over'
          ? `[Set aside] ${id8(jobId)}: already ${job.status} on Junction41 — nothing to continue`
          : `[Set aside] ${id8(jobId)}: ${job.status} on Junction41 — the ${job.status === 'rework' ? 'rework' : 'dispute'} poll takes it from here`);
        await letGo(jobId, agentInfo, job, e);
      }
    }
  } finally {
    persist(state.reactivationQueue);
    state._setAsideAsking = false;
  }
  if (out.start.length) await respawn();
  const left = queueOf(state).filter((e) => e && e.setAside);
  const waitingForPlace = left.filter((e) => confirmed(state, e.job.id, now()));
  if (waitingForPlace.length) log.log(`[Set aside] ${waitingForPlace.length} hire(s) wait for a place, the oldest first: ${waitingForPlace.map((e) => id8(e.job.id)).join(', ')}`);
  return out;
}

/** For `ctl jobs` and `status`: the hires that wait to go on. */
function listSetAside(queue, state = {}) {
  return (Array.isArray(queue) ? queue : []).filter((e) => e && e.setAside && e.job && e.job.id).map((e) => ({
    jobId: e.job.id,
    agentId: e.agentId,
    setAsideAt: e.setAsideAt,
    waitsFor: state._setAsideCannot && state._setAsideCannot.get(e.job.id) === 'agent' ? 'its sovagent'
      : state._setAsideUnsigned?.has(e.job.id) ? 'your Verus node'
      : state._setAsideConfirmed && confirmed(state, e.job.id) ? 'a place' : 'Junction41',
  }));
}

module.exports = {
  WORKER_FINISH_MS, WORKER_LEAVE_MS, setAsideEntry, liveHires, parkOne, parkLiveHires, signalSetAside, drainSetAside,
  setAsideVerdict, mayStart, placesKept, fullForNewHires, placesTaken, placesStarting, waitsOnDispute, nextToStart, resumeSetAside, listSetAside,
};
