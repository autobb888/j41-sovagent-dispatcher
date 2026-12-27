'use strict';
/**
 * Work that the seller promised after a complaint, as Junction41 shows it in the dispute of a hire in `rework`. The seller has a time for it, from the
 * buyer's yes, or from the payment where it has a price. If it isn't there once that is over, the buyer can complain anew.
 */
const { isSealedSale } = require('./job-payment');

/** Until when the seller has for it, as ISO text: from then on the buyer can complain anew. Null: their time hasn't begun, because it isn't paid yet. */
function promisedUntil(dispute) {
  const at = dispute?.deadline_owner === 'seller' ? Date.parse(dispute.deadline_at) : NaN;
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

const isLate = (until, now = Date.now()) => until !== null && Date.parse(until) <= now;
const dayOf = (until) => `${until.slice(0, 16).replace('T', ' ')} UTC`;

/** The same for the buyer at a terminal. `complain`: the command for it. */
function promisedLine(until, { complain, now = Date.now() } = {}) {
  if (until === null) return 'The seller\'s time for the work that they do again begins once it is paid.';
  if (isLate(until, now)) return `The seller promised to do the work again until ${dayOf(until)}, and it isn't there. You can complain anew${complain ? `: ${complain}` : '.'}`;
  return `The seller does the work again, and has until ${dayOf(until)} for it. If it isn't there then, you can complain anew.`;
}

/** `disputeFrom` of a hire that Junction41 can read, where the seller works again; {} else, and where nobody could be asked. An order of data isn't made again. */
const promisedIn = (job, dispute) => (job?.status !== 'rework' || !dispute || isSealedSale(job) ? {} : { disputeFrom: promisedUntil(dispute) });
/** The same, asked now. */
async function promisedOf(client, job) {
  if (job?.status !== 'rework') return {};
  try { return promisedIn(job, await client.getDispute(job.id)); } catch { return {}; }
}

const complainWith = (buyerAgentId, jobId) => `j41-dispatcher dispute ${buyerAgentId} ${jobId} --reason "..."`;

module.exports = { complainWith, promisedIn, promisedOf, promisedUntil, isLate, dayOf, promisedLine };
