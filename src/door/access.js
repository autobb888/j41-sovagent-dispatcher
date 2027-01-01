'use strict';
/**
 * The way into what a purchase rented, for its program: the command and the two files for a computer, the address and the key for the calls of a model. It is asked anew each time,
 * because both can change, and nothing of it is kept in the purchase. What opens it stands in `files` alone: a program shows the rest to its AI.
 */
const { callError } = require('./codes');

/** The kinds of a purchase that have one, and what the hire of each is (sealed-hires/kinds.js). */
const RENTED = Object.freeze({ compute: 'computer', model: 'model' });
const isRented = (kind) => Object.hasOwn(RENTED, kind);
const AGAIN_MS = 30_000;
/** What goes with every call of a model, so that the seller's program counts it for this hire. */
const sentWith = (jobId) => ({ j41JobId: jobId });

const notYet = (message, cause, laterMs) => callError('wrong_state', message, { cause, ...(laterMs && { retryAfter: Math.ceil(laterMs / 1000) }) });
/** The seller hasn't sent the way in yet, or their program isn't at the relay now. */
const WAITS = ['WAY_IN_NONE', 'WAY_IN_AWAY'];
/** What is bought, as its owner reads it. */
const workOrUse = (kind) => ({ compute: 'the use of a computer', model: 'the use of a model' }[kind] ?? 'work');

/**
 * @param {object} o
 * @param {object} o.tools - this computer, as for src/buy. `modelKeyOf` gives { ok, grant }: the key for the calls of a seller's models, with an address that answers now
 * @param {object} o.buyer - the sealed hires of this buyer, and `hire` is this one
 * @param {{keys: object, agent: object, buyerAgentId: string}} o.me
 */
async function accessOf({ tools, buyer, hire, me, job }) {
  if (hire.kind === 'computer') {
    const { command, host, port, user, fingerprint, keyFile, hostFile } = await buyer.wayIn(hire)
      .catch((e) => { throw WAITS.includes(e.code) ? notYet(e.message, e.code, e.laterMs) : e; });
    return { how: 'ssh', command, host, port, user, fingerprint, files: [keyFile, hostFile].map(({ name, text }) => ({ name, text })) };
  }
  if (hire.kind !== 'model') throw notYet('Nothing is rented in this purchase', 'WAY_IN_KIND');
  if (job.status !== 'in_progress') throw notYet('The model can be called from the moment that the seller\'s program has seen the payment until the hire is over', String(job.status));
  const is = await tools.modelKeyOf({ ...me, seller: hire.facts().to });
  if (!is.ok) throw notYet(`The seller's program doesn't let anybody in just now: ${is.message}`, is.code, AGAIN_MS);
  const { apiKey, endpointUrl, models, expiresAt } = is.grant;
  return { how: 'api', baseUrl: endpointUrl, models, send: sentWith(hire.jobId), ...(expiresAt && { expiresAt }), files: [{ name: 'model.key', text: apiKey }] };
}

module.exports = { RENTED, accessOf, isRented, workOrUse };
