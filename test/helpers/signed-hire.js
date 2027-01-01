'use strict';
/**
 * A hire as Junction41 shows it, signed by a buyer with a key of their own, and the identity of that buyer on the chain, as a
 * Verus node and Junction41 give it. For tests of everything that a sovagent takes or starts.
 */
const { buildHireV1, buildJobRequestMessage, hireFee, hireRef, wordsHash } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { listingTermsHash } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { offerHash, writeOffer } = require('@junction41/sovagent-sdk/dist/offers/index.js');
const { signMessage } = require('@junction41/sovagent-sdk/dist/identity/signer.js');
const { signDatahashOffline } = require('@junction41/sovagent-sdk/dist/identity/witness-verify.js');
const { createHash } = require('node:crypto');
const { jobHashOf } = require('../../src/hire-signature');
const { textAdditions } = require('../../src/onchain-listing');
const { contentNow } = require('./offer-chain');
const { isOffers, offered } = require('./offers');
const { testKey } = require('./real-identity');

const NETWORK = 'verustest';
const TIP = 5000;
const TESTNET = { name: 'VRSCTEST', testnet: true, chainid: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq' };
const BUYER = 'iPiVpd42L8USkzhvXNttuQCgioesR3Xf9x';
const SELLER = 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq';
const sha256 = (text) => createHash('sha256').update(text).digest('hex');

const newBuyer = (iAddress = BUYER) => ({ ...testKey(), iAddress });

/**
 * The job of a hire: `order` is what the buyer signs, `more` is what else Junction41 says of it, or says instead. Two jobs are two
 * orders, so each id has a time of its own.
 */
function signedJob({ buyer, seller = SELLER, form = 'signmessage', signer = buyer, order = {}, ...more }) {
  const timestamp = 1765929600 + (more.id ? parseInt(sha256(more.id).slice(0, 6), 16) : 0);
  const asked = { sellerVerusId: seller, description: 'Translate a page', amount: 2, currency: 'VRSCTEST', timestamp, ...order };
  const text = buildJobRequestMessage(asked);
  const signature = form === 'signdata'
    ? signDatahashOffline({ wif: signer.wif, signerIAddress: signer.iAddress, datahashHex: sha256(text), blockHeight: TIP, network: NETWORK })
    : signMessage(signer.wif, text, NETWORK);
  return {
    id: 'job-1', status: 'requested', buyerVerusId: buyer.iAddress, sellerVerusId: seller, description: asked.description, amount: asked.amount, currency: asked.currency,
    jobHash: jobHashOf(buyer.iAddress, seller, asked), hire: { text, signature, form, amount: asked.amount }, ...more,
  };
}

const LISTING = { name: 'Writing', description: 'Writes and translates.', price: '2', currency: 'VRSCTEST', status: 'active', serviceType: 'agent' };
const PAY_TO = 'RSellerKeyxxxxxxxxxxxxxxxxxxxxxxxx';

/** What an order of an offer names of it. */
const offerFacts = (offer) => { const value = writeOffer(offer); return { service: offer.id, form: 'offer', termsHash: offerHash(value), value }; };

/** The same hire with a whole order (`J41-HIRE`), for this listing. `order`: what of it is something else than the listing says. */
function newJob({ buyer, seller = SELLER, form = 'signmessage', signer = buyer, listing = LISTING, order = {}, words = 'Translate a page', ...more }) {
  const hireNonce = sha256(`nonce ${more.id ?? 'job-1'}`);
  const amount = order.amount ?? '2';
  const text = buildHireV1({
    from: buyer.iAddress, to: seller, service: listing.name, form: 'entry', termsHash: order.form === 'none' ? null : listingTermsHash(listing), hireNonce, wordsHash: wordsHash(hireNonce, words), amount, fee: hireFee(amount),
    currency: 'VRSCTEST', payTo: PAY_TO, sovguardToBuyer: null, sovguardToSeller: null, saleTermsHash: null, bountyHash: null, ts: 1765929600, ...order,
  });
  const signature = form === 'signdata'
    ? signDatahashOffline({ wif: signer.wif, signerIAddress: signer.iAddress, datahashHex: sha256(text), blockHeight: TIP, network: NETWORK })
    : signMessage(signer.wif, text, NETWORK);
  return {
    id: 'job-1', status: 'requested', buyerVerusId: buyer.iAddress, sellerVerusId: seller, description: words, amount: Number(amount), currency: 'VRSCTEST',
    jobHash: hireRef(text), signedSteps: true, hire: { text, signature, form, amount: Number(amount) }, ...more,
  };
}

/** The seller's identity with these listings, as both sources show it. `shop.is` and `shop.j41` may be changed, `shop.away` is thrown by the node. */
function shopOn(chain, services = [LISTING], { iAddress = SELLER, address = PAY_TO, more = {} } = {}) {
  const identityWith = (list, by = {}) => ({
    identityaddress: iAddress, name: 'shop', flags: 0, minimumsignatures: 1, primaryaddresses: [address],
    contentmultimap: isOffers(list) ? offered(list) : list.length ? textAdditions('agent.services', JSON.stringify(list), { network: NETWORK, form: 'new' }) : {}, ...more, ...by,
  });
  const shop = { is: identityWith(services), j41: null, away: null, asked: 0, identityWith };
  chain.node.getIdentityNow = async (who) => { shop.asked += 1; if (shop.away) throw shop.away; return who === iAddress ? { identity: shop.is } : null; };
  chain.node.getContentNow = async () => { if (shop.away) throw shop.away; return contentNow(shop.is) ?? null; };
  chain.client.getIdentityRaw = async () => ({ data: { identity: shop.j41 ?? shop.is, content: contentNow(shop.j41 ?? shop.is) } });
  return shop;
}

/** The chain with these identities. `node` is a chain source, `client` has what Junction41 says of it. `asked` counts. */
function chainOf(...identities) {
  const chain = { height: TIP, asked: 0, away: null, j41Away: null };
  const keys = new Map(identities.map((i) => [i.iAddress, { primaryaddresses: [i.address], minimumsignatures: 1, revoked: false }]));
  chain.setKeys = (iAddress, change) => keys.set(iAddress, { ...keys.get(iAddress), ...change });
  chain.state = 'configured';
  chain.node = {
    describe: () => ({ state: chain.state }),
    getHeight: async () => { if (chain.away) throw chain.away; return chain.height; },
    getIdentityNow: async (who) => ({ iAddress: who, identity: { identityaddress: who, contentmultimap: {} } }), // without the mark that its orders are sealed
    getIdentityAt: async (who, height) => { chain.asked += 1; return keys.has(who) ? { ...keys.get(who), height: 100, atHeight: height } : null; },
  };
  /** What a Verus node answers over JSON-RPC. */
  chain.nodeAnswer = async ({ id, method, params }) => {
    const answer = { getinfo: () => ({ ...TESTNET, blocks: chain.height }), getblockcount: () => chain.height,
      getidentity: () => ({ status: 'active', blockheight: 100, identity: { ...keys.get(params[0]), identityaddress: params[0] } }) }[method];
    return { id, error: null, result: answer() };
  };
  chain.client = {
    getChainInfo: async () => { if (chain.j41Away) throw chain.j41Away; return { blockHeight: chain.height }; },
    getIdentityHistory: async ({ identity }) => {
      const is = keys.get(identity);
      return { data: { history: is ? [{ height: 100, identity: { ...is, flags: is.revoked ? 0x8000 : 0 } }] : [] } };
    },
  };
  return chain;
}

/** For tests that are about something else (`state.hireChecks`): every hire is what its buyer signed. */
const AS_SIGNED = { atAccept: async () => ({ ok: true }), atStart: async () => ({ ok: true }) };
/** The same for its payment (`state.paymentLook`): that is tested in work-payment-check.test.js and hire-signature-wired.test.js. */
const AS_PAID = { atStart: async () => ({ ok: true }) };
/** No Verus node (`state.chainSource`): the chain is what Junction41 shows, and there that is what the test says. */
const NO_NODE = { describe: () => ({ state: 'not_configured' }) };

module.exports = { AS_PAID, AS_SIGNED, NO_NODE, offerFacts, LISTING, PAY_TO, newBuyer, newJob, shopOn, signedJob, chainOf, BUYER, SELLER, NETWORK, TIP };
