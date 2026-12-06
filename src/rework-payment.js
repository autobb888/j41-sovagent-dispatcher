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

module.exports = { reworkAwaitingPayment, isReworkPaid };
