'use strict';
/**
 * Did the seller sign for what stands there as their work? For a hire that Junction41 can read; a sealed one has a check of its own
 * (sealed-hires/buyer-read.js). The seller signs one line about each delivery: the job, the hash of the work and the time. Junction41 gives
 * these with the signature, so the line is made again here and held against the keys that the seller has, or had, on the chain.
 */
const { buildDeliverMessage } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { HireError } = require('./sealed-hires/errors');

const DELIVERED = new Set(['delivered', 'disputed', 'completed', 'resolved', 'resolved_rejected']);

/**
 * @param {object} job - as Junction41 shows it
 * @param {(o: {by: string, text: string, signature: string}) => Promise<boolean|null>} signedBy - signedBy of hire-signature.js; null: nobody can say now
 * @returns {Promise<string|null>} when they signed. Null: nothing is delivered, or Junction41 names no time, because nobody signed (the time
 *   of the hire was up) or it is from before Junction41 kept it. Then nothing can be checked
 * @throws {HireError} DELIVERY_UNPROVEN, DELIVERY_UNCHECKED
 */
async function deliverySignedAt(job, signedBy) {
  const { delivery, jobHash, sellerVerusId, signatures } = job;
  if (!DELIVERED.has(job.status) || !delivery?.hash || !delivery.signedAt) return null;
  const timestamp = Date.parse(delivery.signedAt) / 1000;
  if (!Number.isInteger(timestamp) || !signatures?.delivery) throw new HireError('DELIVERY_UNPROVEN');
  const isTheirs = await signedBy({ by: sellerVerusId, text: buildDeliverMessage({ jobHash, deliveryHash: delivery.hash, timestamp }), signature: signatures.delivery });
  if (isTheirs === false) throw new HireError('DELIVERY_UNPROVEN');
  if (isTheirs !== true) throw new HireError('DELIVERY_UNCHECKED', { laterMs: 60_000 });
  return new Date(timestamp * 1000).toISOString();
}

module.exports = { deliverySignedAt };
