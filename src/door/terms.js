'use strict';
/**
 * What holds for a purchase, for its price: numbers for a program and lines for a person, in the words of Junction41's rules, and who can
 * read it. What a seller wrote stands apart (`sellerSays`), so that nobody takes it for a line of Junction41's.
 */
const offers = require('@junction41/sovagent-sdk/dist/offers/index.js');
const { printableText } = require('../hire');
const { door: { terms: WORDS }, editionId, hoursInWords, lastRefundHours, silent, timesInWords } = require('../junction41-rules');
const { offerIn } = require('../order-facts');
const { picksLines } = require('../seller-picks');
const { readersOf } = require('../who-can-read');
const { isLikeData } = require('./skills');

const SAID_MAX = 500;

/** What the seller's listing says about money back, as one text. It is theirs, and binds nobody. */
function saidOf(said) {
  if (said && typeof said === 'object') return saidOf([said.policy, said.percent === undefined ? null : `${said.percent}%`].filter((v) => v != null).join(', '));
  return typeof said === 'string' && said.trim() ? printableText(said, SAID_MAX) : null;
}

/** What a seller promises in their offer (offers.js) is a rule that they set, so it stands among the lines, and there is nothing beside them. */
function ofOffer(offer, isData, listing) {
  const its = offers.termsOf(offer, silent);
  const hours = its.complainHours?.value;
  return {
    edition: editionId, complainMinutes: typeof hours === 'number' ? 60 * hours : null, rework: its.rework?.value ?? null, redoHours: its.redoHours?.value ?? null, refundPercent: its.refundPercent.value,
    refundHours: its.refundHours.value, judge: its.judge.value, feeComesBack: isData ? 'data_wrong' : 'never', sellerSays: null, givesNothingBack: its.givesNothingBack,
    lines: [...offers.termsLines(its), ...WORDS.after[isData ? 'data' : 'agent'], ...picksLines(listing)],
  };
}

/**
 * @param {object} listing
 * @param {{isData?: boolean, isSkill?: boolean, facts?: {value: string}|null}} [o] - `facts`: its text on the chain (order-facts.js), as it is ordered. A skill is sold
 *   by the rules of data, and its buyer reads of a skill
 */
function termsOf(listing, { isSkill = false, ...o } = {}) {
  const terms = termsAsWritten(listing, { ...o, isData: o.isData || isSkill });
  return isSkill ? { ...terms, lines: terms.lines.map((line) => line.replace(/\bthe data\b/g, 'the skill')) } : terms;
}

/** What is rented by the time or by use. The rules have other lines for these than for work: nothing is sent back, and there is no delivery to look at. */
const RENTED = { 'gpu-rental': 'compute', 'api-endpoint': 'model' };
function ofRented(kind, { sellerSays, refundHours, listing }) {
  const its = offers.termsOf(kind, silent);
  const lines = offers.termsLines({ ...its, refundPercent: sellerSays ? undefined : its.refundPercent, refundHours: refundHours === silent.refundHours ? its.refundHours : { value: refundHours, by: 'seller' } });
  return {
    edition: editionId, complainMinutes: null, rework: null, redoHours: null, refundPercent: silent.refundPercent, refundHours, judge: silent.judge, feeComesBack: 'never', sellerSays, givesNothingBack: false,
    lines: [...(sellerSays ? [WORDS.refundSaid] : []), ...lines, ...WORDS.after.agent, ...picksLines(listing)],
  };
}

function termsAsWritten(listing, { isData = false, facts = null }) {
  const offer = offerIn(facts?.value);
  if (offer) return ofOffer(offer, isData, listing);
  const kind = isData ? 'data' : 'agent';
  const { resolutionWindow, refundPolicy } = listing.sessionParams ?? {};
  const sellerSays = isData ? null : saidOf(refundPolicy);
  // `resolutionWindow` is how long the seller has for a refund. Less than Junction41's own time doesn't count.
  const theirs = typeof resolutionWindow === 'number' && resolutionWindow > 0 ? Math.min(resolutionWindow / 60, lastRefundHours) : 0;
  const numbers = { ...silent, refundHours: Math.max(theirs, silent.refundHours) };
  if (RENTED[listing.serviceType]) return ofRented(RENTED[listing.serviceType], { sellerSays, refundHours: numbers.refundHours, listing });
  const lines = Object.entries(WORDS[kind]).filter(([name]) => name !== 'refundPercent' || !sellerSays).map(([name, line]) => {
    const text = line.replace('{}', () => (name === 'rework' ? timesInWords : hoursInWords)(numbers[name]));
    return numbers[name] === silent[name] ? `${text} ${WORDS.rule}` : text;
  });
  return {
    edition: editionId, complainMinutes: 60 * (isData ? silent.complainHoursData : silent.complainHours), rework: isData ? null : silent.rework, redoHours: isData ? silent.redoHours : null,
    refundPercent: silent.refundPercent, refundHours: numbers.refundHours, judge: silent.judge, feeComesBack: isData ? 'data_wrong' : 'never', sellerSays, givesNothingBack: false,
    lines: [...(sellerSays ? [WORDS.refundSaid] : []), ...lines, ...WORDS.after[kind], ...picksLines(listing)],
  };
}

/** Whose SovGuard reads a purchase, as the dispatcher's own parts say it: what was offered, and what the hire says by now. */
const sovguardIn = ({ offer, sovguard }) => ({ ...offer.sovguard, ...sovguard });
/** Can no server of Junction41 read it? Of data and skills only what is ordered as a sealed hire; those from before say `sealed` for their data alone. */
const isSealed = ({ kind, offer }) => (isLikeData(kind) ? offer.isHire === true : offer.sealed);
/** Who can read a purchase, as lines, by what it would be ordered as and by how its hire stands. Null where nothing is known of it. */
const readersOfPurchase = (p) => (p.offer ? readersOf({ kind: p.kind, isSealed: isSealed(p), sovguard: sovguardIn(p), runBy: p.offer.runBy }) : null);
/** The same for a program: whose SovGuard reads what comes in to each side: `junction41`, `own` (that side's), or null for none. */
function sovguardOf(p) {
  if (!p.offer) return null;
  const { toBuyer, toSeller, mine, theirs } = sovguardIn(p);
  const whose = (reads, own) => (reads ? 'junction41' : own === 'own' ? 'own' : null);
  return isLikeData(p.kind) ? { toBuyer: null, toSeller: null } : { toBuyer: whose(toBuyer, mine), toSeller: whose(toSeller, theirs) };
}

module.exports = { termsOf, readersOfPurchase, sovguardOf };
