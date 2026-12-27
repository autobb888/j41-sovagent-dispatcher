'use strict';
/**
 * Is this text what this sovagent sells? Junction41 writes it for each order (J41-PACK-OFFER), and the buyer pays what it says, to whom it
 * says. So it is written once more here, out of the listing as it stands on the chain, and has to be the same to the last byte. Three things
 * can only come from Junction41: how the price is split, where its own fee goes, and until when it can be paid. Each has its limit here.
 */
const { amount8, buildPackOffer, packNameHash, readPackOffer, readPacks } = require('@junction41/sovagent-sdk/dist/packs/index.js');
const { readOffer } = require('@junction41/sovagent-sdk/dist/offers/index.js');
const { silent } = require('../junction41-rules');
const { feeAddressProblem, isFeeTooHigh } = require('../platform-fee');
const { junction41: RULES } = require('../rules/defaults.json');
const { untrusted } = require('../untrusted');
const { OrderNo } = require('./errors');

const PAY_MS = RULES['pack-pay'].value * 24 * 3600_000;
/** Two clocks are never the same. */
const CLOCKS_MS = 15 * 60_000;

const no = (why) => { throw new OrderNo('ORDER_NOT_TAKEN', why); };

/** The pack of a listing with this number, or null. */
function packOf(entry, id, coin) {
  const read = readPacks(entry, coin);
  return (read.ok && read.packs.find((pack) => pack.id === id)) || null;
}
/** What a listing says on paying back, or Junction41's rule where it says nothing. */
const termsOf = ({ form, value }) => ({ ...silent, ...(form === 'offer' ? readOffer(value).offer?.terms : {}) });

/**
 * Throws an OrderNo with the reason, or gives { facts, listing }.
 * @param {object} o
 * @param {string} o.me             the seller's i-address
 * @param {object} o.coin           the chain's own, from rules/defaults.json
 * @param {object} o.published      sealed-hires/published.js: the listing, by the Verus node and by Junction41
 * @param {(listing: string) => boolean} o.isSoldHere   is a website on for the listing of this name?
 */
async function checkOffer(text, { code, me, coin, published, isSoldHere, feeProblem = feeAddressProblem, now = Date.now }) {
  let facts;
  try { facts = readPackOffer(text); } catch { no('its text has a form that this version doesn\'t know'); }
  const its = await published.listing(facts.service, { termsHash: facts.termsHash });
  if (!its) no(`it is for a listing that isn't on your VerusID in this form (${untrusted(facts.service, 80)})`);
  if (!isSoldHere(its.entry.name)) no(`packs of "${its.entry.name}" are sold on no website from here`);
  const pack = packOf(its.entry, facts.pack.id, coin);
  if (!pack) no(`"${its.entry.name}" has no pack ${facts.pack.id} that can be sold`);

  const { refundHours, stopped } = termsOf(its);
  let own = null;
  try {
    own = buildPackOffer({
      code, seller: me, form: its.form, service: its.form === 'offer' ? its.entry.offerId : its.entry.name, termsHash: its.termsHash,
      pack: { id: pack.id, unit: pack.unit, units: pack.units, days: pack.days, nameHash: packNameHash(pack.name) },
      pay: facts.pay.map(({ role, amountSats, address }) => ({ role, amountSats, address: role === 'seller' ? me : address })),
      currency: coin.name, host: null, refundHours, stopped, expiresAt: facts.expiresAt,
    });
  } catch { /* somebody gets a part who has none here */ }
  if (own !== text) no('its text isn\'t what your listing says');

  const price = facts.pay.reduce((sum, part) => sum + part.amountSats, 0);
  if (price !== pack.priceSats) no(`its parts add up to ${amount8(price)}, and pack ${pack.id} costs ${amount8(pack.priceSats)}`);
  const fee = facts.pay.find((part) => part.role === 'platform');
  if (fee && isFeeTooHigh(fee.amountSats / 1e8, price / 1e8)) no(`Junction41 would get ${amount8(fee.amountSats)} of ${amount8(price)}, which is more than its ${RULES['pack-fee'].value}%`);
  const wrong = fee && feeProblem(fee.address);
  if (wrong) no(wrong);
  const until = facts.expiresAt * 1000 - now();
  if (!(until > 0 && until <= PAY_MS + CLOCKS_MS)) no('the time in which it can be paid isn\'t right');
  return { facts, listing: its.entry.name };
}

/** Does the listing still sell what was signed? Another description, or a new pack beside it, changes nothing. */
async function isStillSold({ service, pack, pay }, { coin, published }) {
  const now = packOf((await published.listing(service))?.entry, pack.id, coin);
  return Boolean(now) && now.unit === pack.unit && now.units === pack.units && now.days === pack.days && packNameHash(now.name) === pack.nameHash
    && now.priceSats === pay.reduce((sum, part) => sum + part.amountSats, 0);
}

module.exports = { checkOffer, isStillSold, PAY_MS, CLOCKS_MS };
