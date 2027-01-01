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
/** The seller hasn't sent the way in yet, their program isn't at the relay now, or the computer is gone before its time. The last one is Junction41's own word, once it has been away for some minutes. */
const NO_WAY_IN = ['WAY_IN_NONE', 'WAY_IN_AWAY', 'WAY_IN_GONE', 'COMPUTE_EDGE_SELLER_AWAY'];
/** What is bought, as its owner reads it. */
const workOrUse = (kind) => ({ compute: 'the use of a computer', model: 'the use of a model' }[kind] ?? 'work');

/** As many names, and as long ones, as a listing at Junction41 can have. */
const isModels = (list) => Array.isArray(list) && list.length <= 100 && list.every((name) => typeof name === 'string' && /^[^\p{C}\p{Zl}\p{Zp}]{1,200}$/u.test(name));
function isWebAddress(at) {
  if (typeof at !== 'string' || at.length > 500 || !/^https?:\/\/[^\s\p{C}\\?#]+$/u.test(at)) return false;
  try { const { username, password } = new URL(at); return !username && !password; } catch { return false; }
}
/**
 * A program shows its AI all of this but the key, and the seller's program wrote it: so each field has one narrow form (docs/local-door.md), or nothing is given at all. What is said of
 * a computer was held to its form before (sshFiles of the SDK).
 */
function modelWay({ apiKey, endpointUrl, models, expiresAt }) {
  const until = expiresAt ? Date.parse(expiresAt) : null;
  const isKey = typeof apiKey === 'string' && /^[\x21-\x7e]{8,1000}$/.test(apiKey);
  if (!isKey || !isWebAddress(endpointUrl) || !isModels(models) || Number.isNaN(until) || [endpointUrl, ...models].some((shown) => shown.includes(apiKey))) {
    throw notYet('What the seller\'s program says of its model has a form that it must not have, so nothing of it is given', 'WAY_IN_FORM');
  }
  return { baseUrl: endpointUrl, models, ...(until && { expiresAt: new Date(until).toISOString() }), key: apiKey };
}

/**
 * @param {object} o
 * @param {object} o.tools - this computer, as for src/buy. `modelKeyOf` gives { ok, grant }: the key for the calls of a seller's models, with an address that answers now
 * @param {object} o.buyer - the sealed hires of this buyer, and `hire` is this one
 * @param {{keys: object, agent: object, buyerAgentId: string}} o.me
 */
async function accessOf({ tools, buyer, hire, me, job }) {
  if (hire.kind === 'computer') {
    const { command, host, port, user, fingerprint, keyFile, hostFile, isRelayed } = await buyer.wayIn(hire)
      .catch((e) => { throw NO_WAY_IN.includes(e.code) ? notYet(e.message, e.code, e.code === 'WAY_IN_GONE' ? null : e.laterMs ?? AGAIN_MS) : e; });
    return { how: 'ssh', command, host, port, user, fingerprint, relay: isRelayed, files: [keyFile, hostFile].map(({ name, text }) => ({ name, text })) };
  }
  if (hire.kind !== 'model') throw notYet('Nothing is rented in this purchase', 'WAY_IN_KIND');
  if (job.status !== 'in_progress') throw notYet('The model can be called from the moment that the seller\'s program has seen the payment until the hire is over', String(job.status));
  const is = await tools.modelKeyOf({ ...me, seller: hire.facts().to });
  // Its own sentence can hold an address or words of the seller's, and a program shows this one to its AI.
  if (!is.ok) throw notYet('The seller\'s program doesn\'t let anybody in just now', /^\w{1,60}$/.test(is.code ?? '') ? is.code : 'ACCESS_FAILED', AGAIN_MS);
  const { key, ...way } = modelWay(is.grant);
  return { how: 'api', ...way, send: sentWith(hire.jobId), files: [{ name: 'model.key', text: key }] };
}

module.exports = { RENTED, accessOf, isRented, workOrUse };
