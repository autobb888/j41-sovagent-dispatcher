'use strict';

const { watchUnpaid } = require('./payment-signal.js');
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
 * Fix round 3 (#1): the backend's own, server-only marker for a rework it cancelled for
 * non-payment (`data.systemReason` on job.disputed). A buyer-filed dispute carries
 * `disputedBy` and a free-text `reason`; neither is ever trusted for a hold/restore decision.
 */
const REWORK_CANCELLED_SYSTEM_REASONS = Object.freeze(['REWORK_UNPAID', 'REWORK_PAYMENT_DEAD']);
function isReworkCancelledDispute(data) {
  return !!(data && !data.disputedBy && REWORK_CANCELLED_SYSTEM_REASONS.includes(data.systemReason));
}

// Fix round 3 (#2): decisions on the RE-READ job, never on a webhook's claim alone.

/** Hold a rework worker for its payment only while the job is in 'rework' with the invoice open. */
function reworkHoldAllowed(job) {
  return !!(job && typeof job === 'object' && job.status === 'rework' && reworkAwaitingPayment(job));
}

/** Start (or resume) a rework only while the job is in 'rework' with no open invoice. */
function reworkStartAllowed(job) {
  return !!(job && typeof job === 'object' && job.status === 'rework' && !reworkAwaitingPayment(job));
}

/** The poll's converse hold: in 'rework', invoice open, and a recorded leg reads late/missing. */
function reworkHoldDue(job) {
  return reworkHoldAllowed(job) && !!(job.reworkInvoice && job.reworkInvoice.paymentLate === true);
}

/** A rental's hire payment is verified and not late/missing (job.payment.watchState). */
function rentalHireSettled(job) {
  return !!(job && job.payment && job.payment.verified === true && !watchUnpaid(job));
}

/** A rental's rework hold may lift after the backend cancelled the rework ('disputed'). */
function rentalRestoreAfterCancelAllowed(job) {
  return !!(job && job.status === 'disputed' && !reworkAwaitingPayment(job) && rentalHireSettled(job));
}

/** A rental's rework hold may lift once the rework is paid ('rework', no open invoice). */
function rentalReworkLiftAllowed(job) {
  return reworkStartAllowed(job) && rentalHireSettled(job);
}

module.exports = {
  reworkAwaitingPayment, isReworkPaid, isReworkExtension, reworkSignalAction, reworkHoldDecision, reworkCostOf,
  isReworkCancelledDispute, reworkHoldAllowed, reworkStartAllowed, reworkHoldDue, rentalHireSettled,
  rentalRestoreAfterCancelAllowed, rentalReworkLiftAllowed, REWORK_CANCELLED_SYSTEM_REASONS,
};
