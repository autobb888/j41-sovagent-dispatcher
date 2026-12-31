'use strict';
/**
 * Is a whole order (signed-order.js) for what this sovagent has on the chain now? Its buyer signed which listing they mean, the terms as they
 * read them, the price, the address that they pay, and whether Junction41's SovGuard reads what each side gets. Before the sovagent says yes,
 * each of those is held against its own identity, by the Verus node and by Junction41 (sealed-hires/published.js), and against what is entered
 * on this computer. An order of the form of before names none of it, and isn't looked at here.
 */
const { sovguardOn } = require('./access-contract-terms');
const { serviceTypeOf } = require('./onchain-listing');
const { SENTENCES } = require('./sealed-hires/errors');
const { askedOf, satsOf } = require('./sealed-hires/order-check');
const { takesNoneOfOurs } = require('./sealed-hires/other-side');
const { createPublished } = require('./sealed-hires/published');
const { entered, readSettings } = require('./sealed-hires/sovguard-choice');

/** Who didn't answer about one sovagent isn't asked about its next hire at once: a question may take its 10 seconds. */
const AWAY_MS = 30_000;

const no = (code, message = SENTENCES[code]) => ({ ok: false, code, message });
const isOn = (entry) => (entry.status ?? 'active') === 'active';

/** Does the order pay what the listing asks? Data is priced by its question, and a period of a computer has one price. */
function paysPrice(entry, order) {
  const type = serviceTypeOf(entry, null);
  if (type === 'dataset' || (type === 'api-endpoint' && order.form === 'offer' && !entry.pricing)) return true; // a model whose offer names no price costs what Junction41 asks for any hire
  const [asked, paid] = [askedOf(entry, order.currency), satsOf(order.amount)];
  return asked !== null && (type === 'gpu-rental' ? paid === asked : paid >= asked);
}

/** Null, or why this computer doesn't let it be: `[sovguard]` in its config.toml, held against the word of the listing. */
function sovguardHere(settings, agentId, order, entry) {
  const own = entered(settings, agentId, 'selling');
  const isOurs = order.sovguardToSeller === 'j41';
  if (own && (own.kind === 'j41') !== isOurs) {
    return no('HIRE_SOVGUARD_DIFFERS', `your listing says that Junction41's SovGuard ${isOurs ? 'reads' : 'doesn\'t read'} what buyers send to this sovagent, and [sovguard] in config.toml says ${isOurs ? 'no' : 'yes'}. `
      + 'So no new hire is taken until both say the same. Change the listing, or go by it: j41-dispatcher sovguard unset');
  }
  return (settings.otherSide === 'not-junction41' || takesNoneOfOurs(entry)) && order.sovguardToBuyer === 'j41' ? no('SOVGUARD_OTHER_SIDE') : null;
}

/**
 * @param {object} o
 * @param {'verus'|'verustest'} o.network
 * @param {() => object} o.chain - the chain source of the config
 * @param {(agentInfo: object) => object} o.client - Junction41's client, signed in as this sovagent
 * @param {() => object} [o.settings] - what is entered under [sovguard]
 * @param {(agentInfo: object) => string|null} [o.ownerOf] - for whom this sovagent is run here (hosting/guest.js), null for one's own
 * @returns {(agentInfo: object, order: object, o?: {isAnyPrice?: boolean}) => Promise<null|{ok: false, code: string, message: string, isLater?: boolean}>}
 *   null when it fits. `isLater`: that can't be said now. `isAnyPrice`: a person takes this hire by hand and has seen the price
 */
function createListingCheck({ network, chain, client, settings = readSettings, ownerOf = () => null, now = Date.now }) {
  const published = new Map(); // by sovagent
  const away = new Map();
  function publishedOf(agentInfo) {
    if (!published.has(agentInfo.id)) {
      published.set(agentInfo.id, createPublished({ me: { iAddress: agentInfo.iAddress, get owner() { return ownerOf(agentInfo); } }, network, node: chain, client: () => client(agentInfo), now, isOn }));
    }
    return published.get(agentInfo.id);
  }

  async function onChain(agentInfo, order) {
    const its = publishedOf(agentInfo);
    const listing = await its.listing(order.service, { termsHash: order.termsHash ?? undefined });
    const payTo = listing?.payTo ?? await its.payTo();
    return { entry: listing?.form === order.form ? listing.entry : null, termsHash: listing?.termsHash, isNamed: Boolean(listing) || (order.form === 'none' && await its.isNamed(order.service)), payTo };
  }

  return async function check(agentInfo, order, { isAnyPrice = false } = {}) {
    const pause = away.get(agentInfo.id);
    if (pause && now() < pause.until) return pause.is;
    let is;
    let mine;
    try {
      is = await onChain(agentInfo, order);
      mine = settings();
    } catch (e) {
      if (e?.name !== 'HireError') throw e;
      const later = { ...no(e.code, e.message.replace(/\.$/, '')), isLater: true };
      if (e.code === 'HIRE_LISTING_UNREAD') away.set(agentInfo.id, { until: now() + AWAY_MS, is: later });
      return later;
    }
    const { entry, termsHash, isNamed, payTo } = is;
    if (order.form === 'none' ? isNamed : !entry) return no('HIRE_ORDER_LISTING');
    if (entry && order.termsHash !== termsHash) return no('HIRE_ORDER_TERMS');
    if (entry && !isAnyPrice && !paysPrice(entry, order)) return no('HIRE_ORDER_PRICE');
    if (!payTo.includes(order.payTo)) return no('HIRE_ORDER_PAYTO');
    if (entry && (order.sovguardToSeller === 'j41') !== sovguardOn(entry)) return no('HIRE_ORDER_SOVGUARD');
    return sovguardHere(mine, agentInfo.id, order, entry);
  };
}

module.exports = { createListingCheck };
