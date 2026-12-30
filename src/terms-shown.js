'use strict';
/**
 * What a buyer reads before their yes: what other buyers of this seller had to go through, in Junction41's words, and then what holds for the
 * hire. The terms of an offer are worked out here, from the text on the chain that the order names, and not taken from Junction41's numbers.
 */
const offers = require('@junction41/sovagent-sdk/dist/offers/index.js');
const { termsOf } = require('./door/terms');
const { printableText } = require('./hire');
const { silent } = require('./junction41-rules');
const { serviceTypeOf } = require('./onchain-listing');
const { sellerPicks } = require('./seller-picks');
const { markOf, NOT_SAID } = require('./warning-mark');

const LONGEST = 500;
const textOf = (v) => (typeof v === 'string' && v.trim() ? printableText(v, LONGEST) : null);

/** Junction41's warnings about a seller, as { text, sellerSays, label? }. Whatever else stands there isn't one. */
const warningsOf = (warning) => (Array.isArray(warning) ? warning : []).map((w) => ({ text: textOf(w?.text), sellerSays: textOf(w?.sellerSays), ...(textOf(w?.label) && { label: textOf(w.label) }) })).filter((w) => w.text);

/**
 * @param {object} o
 * @param {object|null} o.service - the listing as Junction41 shows it
 * @param {{form: string, service: string, termsHash: string|null, value: string|null}|null} o.facts - what the order will name of it (order-facts.js), or null where it names nothing
 * @param {object|null} [o.seller] - the seller as Junction41 shows them, for an order that names no listing
 * @param {object[]|null} [o.warning] - Junction41's, about its seller; undefined where it didn't say
 * @returns {{lines: string[], terms: object}} `terms`: the same for a program
 */
function readBefore({ service, seller = null, facts, warning = facts?.warning ?? service?.warning, isData = serviceTypeOf(service ?? {}, null) === 'dataset', isSkill = false }) {
  const { lines, ...numbers } = termsOf({ ...service, ...(sellerPicks(seller) && { sellerPicks: true }) }, { isData, isSkill, facts });
  const warnings = warningsOf(warning);
  const [first, ...rest] = lines;
  return {
    lines: [
      ...(warning === undefined ? [`  ${NOT_SAID}`] : []),
      ...warnings.flatMap((w) => [`  ${markOf([w])}`, ...(w.sellerSays ? [`      The seller says: ${w.sellerSays}`] : [])]),
      '  What holds for this hire:',
      `    ${numbers.givesNothingBack ? '⚠️  ' : ''}${first}`, ...rest.map((line) => `    ${line}`),
      ...(numbers.sellerSays ? [`    The seller about money back, in their own words: ${numbers.sellerSays}`] : []),
      ...(sellsPacks(facts) ? ['  It sells packs too, on its seller\'s own website. Programs can\'t buy those yet: this is a hire.'] : []),
    ],
    terms: { form: facts?.form ?? null, id: facts?.form === 'offer' ? facts.service : null, sha256: facts?.termsHash ?? null, ...numbers, lines, warning: warnings.length ? warnings : null, ...(warning === undefined && { warningUnknown: true }) },
  };
}

/** Does this listing, as it stands on the chain, sell packs as well? */
function sellsPacks(facts) {
  try { return JSON.parse(facts.value).packs.length > 0; } catch { return false; }
}

/** Null, or why a buyer who named the terms that they want (`--terms`) doesn't get them: { code, message }. */
function whyOtherTerms(wanted, facts) {
  if (wanted === undefined || wanted === facts?.termsHash) return null;
  if (!/^[0-9a-f]{64}$/.test(wanted)) return { code: 'BAD_TERMS', message: '--terms is the fingerprint of the terms, as `terms.sha256` of an earlier answer: 64 digits, 0 to 9 and a to f. Nothing was ordered.' };
  return facts ? { code: 'OFFER_CHANGED', message: `This listing has other terms now than the ones you named with --terms. Its fingerprint is ${facts.termsHash}. Nothing was ordered. Read them, and order again with that one.` }
    : { code: 'TERMS_NOT_NAMED', message: 'An order for this listing can\'t name its terms, so --terms can\'t be kept to: the seller\'s program doesn\'t read such an order yet. Nothing was ordered.' };
}

/** The end of a setup: what buyers of a new listing read about money back, and how to promise more. `isMoved`: its listings are offers already. */
function promiseLine(kind, { agentId, isMoved = false }) {
  const [first] = offers.termsLines(offers.termsOf(kind, silent));
  return `Buyers read now: "${first}" To promise more: ${isMoved ? '' : `j41-dispatcher keys move ${agentId}, once, and then `}j41-dispatcher offer set ${agentId} <offer> --refund-percent <n>`;
}

module.exports = { promiseLine, readBefore, whyOtherTerms };
