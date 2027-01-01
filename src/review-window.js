'use strict';
/**
 * Until when the buyer can do something about a delivery. Junction41 sets it with the delivery (`reviewWindowExpiresAt` of the job):
 * a day or what the offer says, an hour in a hire from before 28 December 2026, and the rest of the lease for a rental. After it the hire becomes completed by
 * itself, and that can't be undone.
 */

/** As ISO text, or null: nothing is delivered, or Junction41 names no time. */
function reviewUntil(job) {
  const at = job?.status === 'delivered' && job.reviewWindowExpiresAt ? Date.parse(job.reviewWindowExpiresAt) : NaN;
  return Number.isFinite(at) ? new Date(at).toISOString() : null;
}

/** The same for a person. Data that was bought can't be sent back, and a computer neither. Whether that one still runs its seller alone knows, so only what is paid is said. */
function reviewLine(until, { isSale = false, isRental = false, now = Date.now() } = {}) {
  const at = `${until.slice(0, 16).replace('T', ' ')} UTC`;
  if (Date.parse(until) <= now) return `The time to open a dispute ended ${at}. The hire becomes completed by itself.`;
  if (isRental) return `Until ${at} the computer is paid for, and you can open a dispute. After that the hire ends by itself, and it is too late for a dispute.`;
  return `Until ${at} you can ${isSale ? '' : 'send the work back or '}open a dispute. After that the hire becomes completed by itself, and it is too late for ${isSale ? 'that' : 'both'}.`;
}

module.exports = { reviewUntil, reviewLine };
