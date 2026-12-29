'use strict';
/**
 * Before an order that Junction41 can read: is this really no work? Work is only ordered sealed, so the buyer's words would go out readable if Junction41
 * alone said what a listing is. The buyer's own Verus node says it.
 */
const { hasMoved } = require('../key-names');
const { readOnChainServices, serviceTypeOf } = require('../onchain-listing');
const { ownChain } = require('../seller-address');
const { untrusted } = require('../untrusted');

const WORDS = { dataset: 'data', 'gpu-rental': 'a computer', 'api-endpoint': 'a model' };
const NOTHING = 'Nothing was ordered.';

/**
 * Null where the seller's identity has a listing with that name (or that offer id) of that type. Without a `name`: where it has listings of that type and of
 * no other. Else why it isn't ordered: { code, message, retryable? }.
 * Where no node is named, which only mainnet allows, Junction41's word counts, as for everything else there.
 */
async function whyNotThisKind({ seller, name, serviceType, chain = ownChain() }) {
  if (chain.describe().state === 'not_configured') return null;
  let services;
  try {
    const is = await chain.getIdentityNow(seller);
    if (!is?.identity) throw new Error('the Verus node doesn\'t know this seller');
    services = readOnChainServices({ identity: is.identity, content: hasMoved(is) ? await chain.getContentNow(seller) : undefined });
    if (!services.ok) throw new Error(services.message);
  } catch (e) {
    return { code: 'LISTING_KIND_UNREAD', message: `What kind of listing this is couldn't be read from the Verus node: ${untrusted(e.message, 200)}. ${NOTHING} Try again in a minute.`, retryable: true };
  }
  const its = services.services.filter((s) => name === null || (s.offerId ?? s.name) === name);
  if (its.length && its.every((s) => serviceTypeOf(s, null) === serviceType)) return null;
  const [is, none] = name === null ? ['this seller\'s listings', 'no listing'] : [untrusted(name, 80), 'no listing with that name'];
  return {
    code: 'LISTING_KIND_DIFFERS',
    message: `Junction41 shows ${is} as ${WORDS[serviceType] ?? 'something other than work'}, and the seller's identity on the chain ${its.length ? 'says something else' : `has ${none}`}. ${NOTHING}`,
  };
}

module.exports = { whyNotThisKind };
