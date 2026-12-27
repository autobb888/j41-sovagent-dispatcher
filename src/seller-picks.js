'use strict';
/**
 * A seller who takes orders by invitation picks who can order (`invite` as the status on their VerusID, rule 2.14). A buyer reads that before the order, and
 * pays only once the seller has taken it: an order that is paid can't be declined any more, and the money would have to come back.
 */
const { door: { terms: WORDS } } = require('./junction41-rules');

/** @param {object|null} its - a listing as Junction41 shows it, which says `sellerPicks`, or the seller, whose status is `invite` */
const sellerPicks = (its) => its?.sellerPicks === true || its?.status === 'invite';
const picksLines = (listing) => (sellerPicks(listing) ? [WORDS.sellerPicks] : []);

const NOT_YET = 'The seller picks who can order, and hasn\'t said yes to this order yet, so nothing is paid.';

/**
 * The job once the seller has taken it. Throws ACCEPT_PENDING while they haven't: it is ordered, and nothing is paid.
 * @param {object} o
 * @param {() => Promise<object>} o.read - the job as Junction41 has it now
 */
async function takenByNow({ job, read, waitMs = 0, everyMs = 3000, now = Date.now, sleep = (ms) => new Promise((r) => { setTimeout(r, ms); }) }) {
  for (const until = now() + waitMs; ;) {
    if (job.status !== 'requested' || job.payment?.txid) return job;
    if (now() >= until) throw Object.assign(new Error(NOT_YET), { code: 'ACCEPT_PENDING' });
    await sleep(everyMs);
    job = await read().catch(() => job); // no answer just now: once more
  }
}

module.exports = { picksLines, sellerPicks, takenByNow };
