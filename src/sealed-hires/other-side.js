'use strict';
/**
 * A seller who has no buyer whose incoming work Junction41's SovGuard reads. They enter that on their computer (`other_side = "not-junction41"` under
 * [sovguard] in config.toml), and their offers say it too (`buyerSovguard`), so a buyer reads it before they sign. The offer counts: where it says
 * so, such an order isn't taken, whatever stands in the file.
 *
 * It goes along with every offer that is written from this computer (onchain-listing.js: writeIdentityUpdate), and a running dispatcher writes it into
 * the ones that stand there already (service.js: putMark). Taken back in the file, it goes from the offers that got it from here.
 */
const { readOffer } = require('@junction41/sovagent-sdk/dist/offers/index.js');
const { hasMoved, hexOf, offerKey, offersOf, withoutGone } = require('../offers');
const { readSettings } = require('./sovguard-choice');

const WORD = 'not-junction41';

/** Does this offer, or this listing as an entry (offers.js: entryOf), take no buyer who has Junction41's? */
const takesNoneOfOurs = (its) => its?.buyerSovguard === WORD;

/** The offer with the word, or without it. One that has ended stays as it is. */
function worded(offer, is) {
  if (offer.status === 'retired' || takesNoneOfOurs(offer) === is) return offer;
  const { buyerSovguard: _was, ...rest } = offer;
  return is ? { ...rest, buyerSovguard: WORD } : rest;
}

/** What is written anyhow (`additions`), with the word in each offer of it where it is entered here. The rest of the seller's offers stays. */
function alongWith(identityData, additions, { settings = readSettings } = {}) {
  const key = hasMoved(identityData) || additions?.[offerKey(identityData)] ? offerKey(identityData) : null;
  if (!key || !additions[key]?.length || settings().otherSide !== WORD) return additions;
  return { ...additions, [key]: additions[key].map((hex) => {
    const read = readOffer(hex);
    const next = read.ok ? worded(read.offer, true) : null;
    return next && next !== read.offer ? hexOf(next) : hex;
  }) };
}

/** Every offer of a seller that isn't over, with the word or without it, on top of what `additions` writes: the additions, or null where they all say so. */
function inAll(identityData, is, additions = null) {
  if (!hasMoved(identityData)) return additions;
  const key = offerKey(identityData);
  const out = new Map((additions?.[key] ?? []).map((hex) => [readOffer(hex).offer.id, hex]));
  for (const { id, offer } of offersOf(identityData)) {
    const now = out.has(id) ? readOffer(out.get(id)).offer : offer;
    const next = now && worded(now, is);
    if (next && next !== now) out.set(id, hexOf(withoutGone(next)));
  }
  return out.size ? { ...additions, [key]: [...out.values()] } : additions;
}

module.exports = { WORD, alongWith, inAll, takesNoneOfOurs, worded };
