'use strict';

// A paused job used to leave its hour timer running. The timer looks the job
// up by id, so when it fired it killed whatever container was in the map,
// including the one a later resume had just started.
//
// The generation is stamped on the container that owns the timer. A callback
// whose generation is no longer on the live entry returns without killing.

const { isLabour } = require('./hire-or-refund.js');

const MAX_STRANDED_REVIVES = 3;

function jobTimeoutStillOwns(active, generation) {
  if (!active || generation == null) return false;
  return active._timeoutGeneration === generation;
}

function assignJobTimeout(active, timer, generation) {
  if (!active) {
    try { clearTimeout(timer); } catch { /* nothing was stored */ }
    return false;
  }
  active._timeoutGeneration = generation;
  active._timeoutTimer = timer;
  return true;
}

function clearJobTimeout(active) {
  if (!active) return false;
  if (active._timeoutTimer != null) {
    try { clearTimeout(active._timeoutTimer); } catch { /* not a timer */ }
    active._timeoutTimer = null;
  }
  active._timeoutGeneration = null;
  return true;
}

/** `_lastSentStatus` of a hire whose work its buyer sent back begins with this, and which delivery it was comes after it (send-back.js). */
const SENT_BACK = 'sent back';
const isSentBackKey = (key) => String(key ?? '').startsWith(`${SENT_BACK} `);

const MAX_DISPUTE_DEFERRALS = 12; // times the job clock and a minute: about half a day with an hour's clock

/**
 * Doesn't the job clock end this worker yet? A dispute's deadline is days away. A worker that is ended is started again, dies
 * by the same clock, and after three times nobody is left to answer. What the job was last seen as costs no call. The worker's
 * own hold (J41_DISPUTE_HOLD_MAX_MS) ends it before, as a rule.
 */
function sparesDispute(state, active, jobId, log = console.log) {
  const told = state._lastSentStatus?.get(jobId);
  const status = isSentBackKey(told) ? SENT_BACK : told;
  if (!['disputed', 'rework', SENT_BACK].includes(status)) return false;
  active._disputeDeferrals = (active._disputeDeferrals || 0) + 1;
  const isSpared = active._disputeDeferrals <= MAX_DISPUTE_DEFERRALS;
  log(`⏰ Job ${jobId.substring(0, 8)} hit the dispatcher timeout but is ${status}: ${isSpared
    ? `its worker goes on (${active._disputeDeferrals}/${MAX_DISPUTE_DEFERRALS}); the worker's own hold still bounds it.`
    : `it went on ${MAX_DISPUTE_DEFERRALS} times already, so its worker is ended.`}`);
  return isSpared;
}

function jobHasDelivery(job) {
  if (!job || typeof job !== 'object') return false;
  if (typeof job.deliveryHash === 'string' && job.deliveryHash.length > 0) return true;
  const delivery = job.delivery;
  return !!(delivery && typeof delivery === 'object'
    && typeof delivery.hash === 'string' && delivery.hash.length > 0);
}

function deliveryFieldMissing(job) {
  if (!job || typeof job !== 'object') return true;
  if (Object.prototype.hasOwnProperty.call(job, 'delivery')) return false;
  if (Object.prototype.hasOwnProperty.call(job, 'deliveryHash')) return false;
  return true;
}

/**
 * A paid labour job whose worker is gone.
 * `seen` is what stops the poll from starting it again. A pause keeps the job
 * in the reactivation queue, and that queue is not this case. A delivery means
 * the work already landed. The attempt cap stops a job that keeps dying at the
 * hour mark from being restarted forever.
 */
function shouldReviveStrandedJob(job, ctx = {}) {
  const max = ctx.maxAttempts != null ? ctx.maxAttempts : MAX_STRANDED_REVIVES;
  if (!job || !job.id) return { revive: false, why: 'malformed' };
  if (job.status !== 'in_progress') return { revive: false, why: `status ${job.status}` };

  if (!isLabour(job)) return { revive: false, why: 'not a labour job' };
  if (jobHasDelivery(job)) return { revive: false, why: 'already delivered' };
  if (deliveryFieldMissing(job)) return { revive: false, confirm: true, why: 'delivery not on this row' };

  const seen = ctx.seen;
  if (!seen || typeof seen.has !== 'function' || !seen.has(job.id)) {
    return { revive: false, why: 'not seen' };
  }
  if (ctx.active && typeof ctx.active.has === 'function' && ctx.active.has(job.id)) {
    return { revive: false, why: 'worker is live' };
  }
  if (ctx.inQueue) return { revive: false, why: 'waiting in the start queue' };
  if (ctx.inReactivation) return { revive: false, why: 'paused' };

  const attempts = ctx.attempts || 0;
  if (attempts >= max) return { revive: false, why: `revive cap ${max}` };
  return { revive: true, why: 'in progress with no worker and no delivery' };
}

module.exports = {
  MAX_STRANDED_REVIVES,
  jobTimeoutStillOwns,
  assignJobTimeout,
  clearJobTimeout,
  sparesDispute,
  SENT_BACK,
  isSentBackKey,
  jobHasDelivery,
  deliveryFieldMissing,
  shouldReviveStrandedJob,
};
