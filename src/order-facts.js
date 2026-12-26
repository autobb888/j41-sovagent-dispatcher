'use strict';
/**
 * The listing that a buyer orders, as they read it. A whole order (signed-order.js) names it by the hash of its text on the seller's identity, so
 * another text needs another yes: what is different is shown, and it is asked again. Nobody is asked where a program orders. Then nothing is
 * ordered, and the answer is OFFER_CHANGED with what changed.
 *
 * The text is an entry of the seller's list of services, or an offer (offers.js): then `value` is its bytes on the chain, as hex.
 */
const { listingTermsHash } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { READS_HIRE, checkedOrderFacts } = require('@junction41/sovagent-sdk/dist/hires/order.js');
const { readOffer } = require('@junction41/sovagent-sdk/dist/offers/index.js');
const { untrusted } = require('./untrusted');

const MOST_WORDS = 160;
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const refuse = (code, message, more) => Object.assign(new Error(message), { code, statusCode: 409, more });

/**
 * What an order of this listing has to name, or null where it goes in the form of before, because this program or the seller's doesn't read
 * the whole one.
 * @param {object} client - Junction41's
 * @param {{id: string, reads?: string[]}} service - the listing as Junction41 shows it
 * @param {string} seller - whose it has to be, an i-address
 */
async function factsFor(client, service, seller) {
  if (!client.reads?.includes(READS_HIRE) || !service?.reads?.includes(READS_HIRE)) return null;
  return checkedOrderFacts(await client.getOrderFacts(service.id), seller);
}

/** What a listing is called on the chain: the `id` of an offer, or its name. */
const nameOnChain = (service) => service.offer?.id ?? service.name;

/** The offer behind a listing's text, or null for an entry. */
function offerIn(value) {
  const read = /^[0-9a-f]+$/.test(value ?? '') ? readOffer(value) : null;
  return read?.ok ? read.offer : null;
}

function fieldsOf(value) {
  let entry = {};
  try { entry = offerIn(value) ?? JSON.parse(value ?? '{}'); } catch { /* it has nothing to compare */ }
  const fields = new Map();
  for (const [name, v] of Object.entries(isObject(entry) ? entry : {})) {
    if (isObject(v)) for (const [inner, x] of Object.entries(v)) fields.set(`${name}.${inner}`, x);
    else fields.set(name, v);
  }
  return fields;
}
const shown = (v) => (v === undefined ? null : typeof v === 'string' ? v : JSON.stringify(v));

/** What an offer keeps of it, for an order that comes later: nothing where the order won't name it. */
const listingIn = (facts) => (facts ? { listing: { termsHash: facts.termsHash, value: facts.value } } : {});

/** What is different between two texts of a listing: [{ what, before, now }], null where one of them has nothing there. */
function changesOf(before, now) {
  const [was, is] = [fieldsOf(before), fieldsOf(now)];
  return [...new Set([...was.keys(), ...is.keys()])].map((what) => ({ what, before: shown(was.get(what)), now: shown(is.get(what)) })).filter((c) => c.before !== c.now);
}

/** The hash of a listing without the edition of its datasets (`catalog`): an order for data names its edition by itself. */
function termsWithoutEdition({ value }) {
  const offer = offerIn(value);
  const { catalog: _edition, ...terms } = offer ? { ...offer, data: { ...offer.data, catalog: null } } : JSON.parse(value ?? '{}') ?? {};
  return listingTermsHash(terms);
}
/** Are these other terms than those? Null is a listing that nobody has read. */
const isOther = (a, b) => Boolean(a && b) && a.termsHash !== b.termsHash && termsWithoutEdition(a) !== termsWithoutEdition(b);

/** The same as lines for a person. The seller wrote all of it. */
const changeLines = (changes) => changes.map(({ what, before, now }) => `${untrusted(what, 60)}: ${before === null ? '(nothing)' : untrusted(before, MOST_WORDS)} → ${now === null ? '(nothing)' : untrusted(now, MOST_WORDS)}`);

/** The refusal for whoever isn't asked. */
function offerChanged(changes) {
  const what = changes.length ? ` What is different: ${changeLines(changes).join('; ')}.` : '';
  return refuse('OFFER_CHANGED', `This listing has changed since it was read, so nothing was ordered.${what} To order it as it is now, run this again.`, { changes });
}

module.exports = { changeLines, changesOf, factsFor, isOther, listingIn, nameOnChain, offerChanged, offerIn };
