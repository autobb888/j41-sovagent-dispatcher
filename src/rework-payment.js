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
 *  - job.payment.expired    → the same as conflicted (Task 4b item 1: its own event, same payload)
 */
function reworkSignalAction(event, data) {
  if (!data || data.kind !== 'rework') return 'none';
  if (event === 'job.payment.late') return 'hold';
  if (event === 'job.payment.mined') return 'resume';
  if (event === 'job.payment.conflicted' || event === 'job.payment.expired') return data.reworkReverted === true ? 'dispute' : 'none';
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

/**
 * Start (or resume) a rework only while the job is in 'rework' with no open invoice, and its
 * hire is not unpaid. Task 4b item 10: the backend accepts a rework on a disputed job whose hire
 * payment died (it reads payment.verified true, watchState 'dead', hireDead true) or is late /
 * missing; the seller must not redo work nobody has paid for. The caller logs and waits; the
 * poll re-checks.
 */
function reworkStartAllowed(job) {
  return !!(job && typeof job === 'object' && job.status === 'rework' && !reworkAwaitingPayment(job) && !watchUnpaid(job));
}

/** Task 4b item 10: why a rework waits on its hire: 'dead' | 'late' | 'missing', or null. */
function reworkHireUnpaid(job) {
  if (!job || typeof job !== 'object' || !watchUnpaid(job)) return null;
  return job.payment && job.payment.hireDead === true ? 'dead' : String((job.payment && job.payment.watchState) || 'unpaid');
}

/** The poll's converse hold: in 'rework', invoice open, and a recorded leg reads late/missing. */
function reworkHoldDue(job) {
  return reworkHoldAllowed(job) && !!(job.reworkInvoice && job.reworkInvoice.paymentLate === true);
}

/**
 * A rental's hire is settled: paid in full (payment.verified), or the job is genuinely free
 * (amount 0 — the backend never sets payment.verified on a free job), AND its payment watch
 * does not read late / missing / dead (fix round 4 #1b, #2). A missing amount is not "free".
 */
function rentalHireSettled(job) {
  if (!job || typeof job !== 'object' || !job.payment) return false;
  const free = job.amount != null && job.amount !== '' && Number(job.amount) === 0;
  return (free || job.payment.verified === true) && !watchUnpaid(job);
}

/** A rental's rework hold may lift after the backend cancelled the rework ('disputed'). */
function rentalRestoreAfterCancelAllowed(job) {
  return !!(job && job.status === 'disputed' && !reworkAwaitingPayment(job) && rentalHireSettled(job));
}

/** A rental's rework hold may lift once the rework is paid ('rework', no open invoice). */
function rentalReworkLiftAllowed(job) {
  return reworkStartAllowed(job) && rentalHireSettled(job);
}

/**
 * Fix round 4 (#1b): WHY a rental is on a payment hold decides what lifts it.
 *   'hire'   — its hire payment is late / missing / dead
 *   'rework' — a leg of its rework invoice (`holdExt`) is late
 *   null     — a hold recorded before the kind was (treated as a hire hold, conservatively)
 * Every lift needs the hire settled. A rework hold also needs its rework reason gone (the
 * rework paid, or cancelled back to 'disputed', or the open invoice is another cycle's and
 * not late). When one reason ends and the other applies, the hold is kept and RELABELLED,
 * so a hold never carries a reason that no longer exists (nit #5).
 *
 * Only for a job the backend shows 'disputed' or 'rework'; the other statuses keep their own
 * lift (live, or delivered and not held).
 * @returns {'lift'|'keep'|'hire'|'rework'} 'hire' / 'rework' = keep the hold, relabel it.
 */
const HOLD_DECISION_STATUSES = Object.freeze(['disputed', 'rework']);
function rentalHoldDecision(job, holdKind, holdExt) {
  if (!job || typeof job !== 'object' || !HOLD_DECISION_STATUSES.includes(job.status)) return 'keep';
  const settled = rentalHireSettled(job);
  const invoiceOpen = reworkAwaitingPayment(job);
  if (holdKind === 'rework') {
    if (invoiceOpen) {
      // Still this hold's own invoice (or we cannot tell): held until it settles or is cancelled.
      const openExt = job.reworkInvoice && job.reworkInvoice.extensionId;
      const otherCycle = !!holdExt && !!openExt && openExt !== holdExt;
      if (!otherCycle) return 'keep';
      if (reworkHoldDue(job)) return 'rework'; // the new cycle's leg is late: its hold now
    }
    // The rework reason is gone: paid, cancelled, or a new cycle merely awaiting its payment.
    return settled ? 'lift' : 'hire';
  }
  if (!settled) return 'keep';
  // The hire is settled. A late rework leg takes the hold over; otherwise it lifts.
  if (reworkHoldDue(job)) return 'rework';
  // A hold of unknown kind is not lifted over an open rework invoice (it may be a rework hold
  // recorded before the kind was).
  if (holdKind !== 'hire' && invoiceOpen) return 'keep';
  return 'lift';
}

module.exports = {
  reworkAwaitingPayment, isReworkPaid, isReworkExtension, reworkSignalAction, reworkHoldDecision, reworkCostOf,
  isReworkCancelledDispute, reworkHoldAllowed, reworkStartAllowed, reworkHireUnpaid, reworkHoldDue, rentalHireSettled,
  rentalRestoreAfterCancelAllowed, rentalReworkLiftAllowed, rentalHoldDecision, REWORK_CANCELLED_SYSTEM_REASONS,
};
