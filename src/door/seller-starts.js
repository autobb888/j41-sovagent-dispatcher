'use strict';
/**
 * A seller whose program doesn't say that it can take an order of this kind (`SELLER_PROGRAM_TOO_OLD`). That is so for good with an old program, and for a moment with one that was
 * started just now and hasn't said it yet. Nobody says which of the two it is. So in the first minutes the answer is "the same again in a minute", and only then it is a refusal.
 */
const TOO_OLD = 'SELLER_PROGRAM_TOO_OLD';
const AGAIN_MS = 60_000;
const STARTING_MS = 5 * 60_000;
/** Who wasn't asked for this long is looked at anew: they may have started again in between. */
const FORGOTTEN_MS = 15 * 60_000;

function createSellerStarts({ now = Date.now } = {}) {
  const seen = new Map(); // seller → { from, last }: since when they don't say it, by the questions of this program
  return {
    /** They don't say it now. May that be only for a moment? */
    isStarting(seller) {
      const at = now();
      for (const [who, { last }] of seen) if (at - last >= FORGOTTEN_MS) seen.delete(who);
      const from = seen.get(seller)?.from ?? at;
      seen.set(seller, { from, last: at });
      return at - from < STARTING_MS;
    },
    /** They say it. */
    heard: (seller) => { seen.delete(seller); },
  };
}

module.exports = { AGAIN_MS, TOO_OLD, createSellerStarts };
