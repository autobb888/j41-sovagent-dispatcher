'use strict';
/**
 * WS5 (2026-12-05): a priced rework is paid before it starts.
 *
 * When a buyer accepts a rework that has a cost, the platform moves the job to `rework` and
 * opens a rework invoice (an extension row with kind 'rework'). The worker must NOT re-enter
 * work until that invoice is paid — signalled by `job.extension_paid` with `kind: 'rework'`,
 * the same way a paid extension releases held tokens.
 */

/**
 * Is this rework still waiting for the buyer's payment? Accepts either the
 * `job.dispute.rework_accepted` webhook data (`awaitingPayment: true`) or a polled job
 * (`reworkInvoice` present and not paid). Fail closed: any open invoice holds the start.
 */
function reworkAwaitingPayment(jobOrData) {
  if (!jobOrData || typeof jobOrData !== 'object') return false;
  if (jobOrData.awaitingPayment === true) return true;
  const inv = jobOrData.reworkInvoice;
  return !!(inv && typeof inv === 'object' && inv.status !== 'paid');
}

/** Is this `job.extension_paid` payload the rework invoice being paid? */
function isReworkPaid(data) {
  return !!(data && data.kind === 'rework');
}

/** Is this extension row (GET /extensions) a rework invoice? Never a token or lease grant. */
function isReworkExtension(ext) {
  return !!(ext && ext.kind === 'rework');
}

/**
 * What a payment-watch signal for a rework invoice asks of the dispatcher (fix round 1, I3):
 *  - job.payment.late       → 'hold'    stop the rework worker, keep the work, until it mines
 *  - job.payment.mined      → 'resume'  the late payment mined: respawn the held worker
 *  - job.payment.conflicted → 'dispute' only when the backend reverted the dispute
 *    (reworkReverted): stop the rework worker and respawn the dispute responder
 */
function reworkSignalAction(event, data) {
  if (!data || data.kind !== 'rework') return 'none';
  if (event === 'job.payment.late') return 'hold';
  if (event === 'job.payment.mined') return 'resume';
  if (event === 'job.payment.conflicted') return data.reworkReverted === true ? 'dispute' : 'none';
  return 'none';
}

/**
 * Poll-side decision for a reactivation-queue entry held because its rework payment fell late
 * (missed webhook safety net):
 *  - still 'rework' with an open invoice → 'hold'
 *  - 'rework', invoice settled           → 'resume'
 *  - 'disputed' (the backend reverted)   → 'dispute'
 *  - anything else                       → 'drop'
 */
function reworkHoldDecision(job) {
  if (!job || typeof job !== 'object') return 'hold'; // unreadable: decide on the next sweep
  if (job.status === 'rework') return reworkAwaitingPayment(job) ? 'hold' : 'resume';
  if (job.status === 'disputed') return 'dispute';
  return 'drop';
}

/**
 * Fix round 2 (#5): the rework cost of a polled job (the backend's `reworkCost`: the paid rework
 * invoice's amount). A free rework has none → 0, the same as the webhook path.
 */
function reworkCostOf(job) {
  const n = Number(job && job.reworkCost);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Fix round 2 (#3): the dispute reasons the backend sends when it cancels a rework for
 * non-payment (the payment died, or the 24h window passed with a leg missing).
 */
const REWORK_CANCELLED_REASONS = Object.freeze(['rework_payment_failed', 'rework_unpaid']);
function isReworkCancelledDispute(data) {
  return !!(data && REWORK_CANCELLED_REASONS.includes(data.reason));
}

module.exports = { reworkAwaitingPayment, isReworkPaid, isReworkExtension, reworkSignalAction, reworkHoldDecision, reworkCostOf, isReworkCancelledDispute };
