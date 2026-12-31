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

const TAKEN = Object.freeze(['work', 'computer', 'model']);
/** So often it is asked for a kind that wasn't there the last time. */
const ASK_AGAIN_MS = 60_000;

/** What is hired from this entry of a seller's: 'work', 'computer', 'model' or 'data', which a skill is too. */
const kindOf = (entry) => orderKindOf(serviceTypeOf(entry, null));
const isOn = (entry) => (entry.status ?? 'active') === 'active';
/** Is this one on, and of one of these kinds? */
const isHiredSealed = (takes = TAKEN) => (entry) => isOn(entry) && takes.includes(kindOf(entry));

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

module.exports = { TAKEN, createKindsThere, isHiredSealed, kindOf };
