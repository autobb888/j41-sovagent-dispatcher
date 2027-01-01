'use strict';
/**
 * The kinds of hire that this program takes sealed as the seller, in one list. All of this hangs on it: the word for each in X-J41-Reads (app-id.js), which
 * listings count for the mark and the key of a sovagent (published.js, announce.js), and which part of the program an order goes to (seller.js).
 *
 * Junction41 has such a list too, `sealedKinds` in GET /v1/version. A kind that stands only here doesn't count yet: the mark on the chain stays for good, and
 * whoever has it takes no new order any more that Junction41 can read. A sovagent's work needs no word and no line there: it was sealed before either.
 */
const { orderKindOf } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { serviceTypeOf } = require('../onchain-listing');

const TAKEN = Object.freeze(['work', 'computer', 'model', 'data']);
/** What a listing of each of them says that it is. */
const TYPES = Object.freeze({ work: 'agent', computer: 'gpu-rental', model: 'api-endpoint', data: 'dataset' });
/** So often it is asked for a kind that wasn't there the last time. */
const ASK_AGAIN_MS = 60_000;

/** What is hired from this entry of a seller's: 'work', 'computer', 'model' or 'data', which a skill is too. */
const kindOf = (entry) => orderKindOf(serviceTypeOf(entry, null));
/** The same of a job, as Junction41 shows it: for who reads it where no order was opened yet. */
const kindOfJob = (job) => orderKindOf(job?.serviceType);
const isOn = (entry) => (entry.status ?? 'active') === 'active';
/** Is this one on, and of one of these kinds? */
const isHiredSealed = (takes = TAKEN) => (entry) => isOn(entry) && takes.includes(kindOf(entry));

/** A computer or a model: what came of it can't be sent back, and nobody answers in its chat. */
const isRented = (hire) => hire.kind === 'computer' || hire.kind === 'model';

/**
 * What was bought in this sealed hire, in the words of who-can-read.js: 'compute', 'model', 'data', 'skill', or undefined for work. A skill is ordered as data is: only its record says that it
 * is one, which the buyer keeps with the hire, and the seller notes when they open the order (`soldAs`).
 */
const soldAs = (hire) => (hire.kind !== 'data' ? { computer: 'compute', model: 'model' }[hire.kind] : hire.kept().soldAs ?? (hire.kept().saleRecord?.kind === 'package' ? 'skill' : 'data'));

/**
 * What Junction41 takes sealed, one for the whole program: `(types, client)` gives a function that says it for a kind of listing. One that was named stays, and nobody
 * is asked for it again. Throws where Junction41 doesn't answer.
 */
function createKindsThere({ now = Date.now } = {}) {
  const there = new Set(['agent']);
  let askedAt = -Infinity;
  return async (types, client) => {
    if (types.some((type) => !there.has(type)) && !(now() - askedAt < ASK_AGAIN_MS)) {
      const { sealedKinds } = await client.request('GET', '/v1/version') ?? {};
      askedAt = now();
      for (const type of Array.isArray(sealedKinds) ? sealedKinds : []) there.add(type);
    }
    return (type) => there.has(type);
  };
}

module.exports = { TAKEN, TYPES, createKindsThere, isHiredSealed, isRented, kindOf, kindOfJob, soldAs };
