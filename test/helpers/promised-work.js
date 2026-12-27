'use strict';
/**
 * Work that a seller promised after a complaint, by Junction41's rules, for its stand-ins (order-j41.js, sealed-j41.js): the seller has 72 hours for it,
 * from the buyer's yes, or from the payment if it has a price (24 hours for that). Is it late, the buyer can complain anew.
 */
const HOUR = 3600_000;
const TELL = {
  INVALID_STATUS: 'The work is being done again. If it isn\'t there once the seller\'s time for it is over, the buyer can complain anew.',
  SELLERS_COMPLAINT: 'The seller made this complaint, so you can\'t take it back. You can complain yourself: your complaint takes its place. If you do nothing, you lose nothing.',
};
const clock = (owner, ms) => ({ deadline_owner: owner, deadline_at: new Date(ms).toISOString() });

/** A complaint is made: whose clock runs. */
const complained = (now) => clock('seller', now + 72 * HOUR);
/** The buyer said yes to the rework, or paid for it. */
const promised = (job, now, { isPaid = !(Number(job.dispute.rework_cost) > 0) } = {}) => { Object.assign(job.dispute, { rework_accepted: true, ...(isPaid ? clock('seller', now + 72 * HOUR) : clock('buyer', now + 24 * HOUR)) }); };
const isLate = (job, now) => job.status === 'rework' && job.dispute.deadline_owner === 'seller' && Date.parse(job.dispute.deadline_at) <= now;
/** What a new complaint of the buyer's says of the one before. */
const outcomeAfter = (job, now) => (isLate(job, now) ? 'work_missing' : 'pending');
/** The seller's time for it is over. */
const runOut = (job, now = Date.now()) => { if (job.dispute.deadline_owner !== 'seller') throw new Error('their time hasn\'t begun'); job.dispute.deadline_at = new Date(now - 1000).toISOString(); };

module.exports = { TELL, complained, promised, isLate, outcomeAfter, runOut };
