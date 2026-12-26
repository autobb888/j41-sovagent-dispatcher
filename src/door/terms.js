'use strict';
/**
 * What a listing promises, for the price of a purchase: numbers for a program and lines for a person. Where it says nothing, that is
 * said. Once Junction41 gives the lines of the rulebook with a listing (`termsLines`), those stand here instead.
 */
const { printableText } = require('../hire');
const { readersOf } = require('../sealed-hires/show');

/** Data can be complained about for seven days after it was handed over, whatever a listing says. */
const DATA_MINUTES = 7 * 24 * 60;

/** @param {object} listing @param {{data?: object}} [o] - `data`: the dataset, where that is what is bought */
function termsOf(listing, { data = null } = {}) {
  const { resolutionWindow, refundPolicy } = listing.sessionParams ?? {};
  const complainMinutes = data ? DATA_MINUTES : Number(resolutionWindow) > 0 ? Number(resolutionWindow) : null;
  const words = data ? data.ifBad?.text : refundPolicy?.policy ?? refundPolicy;
  const refund = typeof words === 'string' && words.trim() ? printableText(words, data ? 1000 : 500) : null;
  const theirs = Array.isArray(listing.termsLines) ? listing.termsLines.filter((l) => typeof l === 'string').map((l) => printableText(l, 500)) : null;
  const lines = theirs ?? (data ? [
    'You can complain for 7 days after the data has come.',
    refund ?? 'Junction41 says nothing about what happens if the data is wrong.',
    'Junction41 checks the data only if you send the key of this one order with your dispute. Nobody judges anything else.',
    'Junction41\'s fee comes back only when the data was wrong.',
  ] : [
    complainMinutes ? `You can complain for ${complainMinutes} minutes after the work has come.` : 'The listing says nothing about the time to complain.',
    refund ? `Refund: ${refund}` : 'The listing says nothing about a refund.',
    'The listing says nothing about doing the work again.',
    'Nobody judges a dispute: you and the seller agree, or you don\'t.',
    'Junction41\'s fee doesn\'t come back.',
  ]);
  return { complainMinutes, refund, rework: null, judge: data ? 'junction41' : 'nobody', feeComesBack: data ? 'data_wrong' : 'never', lines };
}

/** Who can read a purchase, as lines, by what it would be ordered as and by how its hire stands. Null where nothing is known of it. */
const readersOfPurchase = ({ kind, offer, sovguard }) => (offer ? readersOf({ kind, isSealed: offer.sealed, sovguard: { ...offer.sovguard, ...sovguard } }) : null);

module.exports = { termsOf, readersOfPurchase };
