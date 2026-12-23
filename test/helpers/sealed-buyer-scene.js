'use strict';
/**
 * A buyer of sealed hires with all its parts (seller-says.js, buyer.js), beside the seller of sealed-seller-scene.js. The seller's key
 * binding has the real signatures of a key that both stand-ins, for the Verus node and for Junction41, give as the seller's.
 */
const crypto = require('node:crypto');
const { createSealedHires } = require('../../src/sealed-hires');
const { createKeyChecker, j41Source } = require('../../src/access-contract-keycheck');
const { J41Client } = require('@junction41/sovagent-sdk');
const { APP } = require('../../src/app-id');
const keystore = require('../../src/keystore');
const path = require('node:path');
const { createKnownSellers, createSellerSays } = require('../../src/sealed-hires/seller-says');
const { createIntakeSigner } = require('../../src/sign-broker');
const { textAdditions } = require('../../src/onchain-listing');
const { keyOf } = require('./key-of');
const { testKey } = require('./real-identity');
const { createSellerScene, identityOf, LISTING, NETWORK, SELLER, BUYER } = require('./sealed-seller-scene');

const HEIGHT = 5000;
const SINCE = 4000;
const mark = () => textAdditions('listing.sealkeys', 'hires-v2', { network: NETWORK, form: 'new' });

/** The state of an identity as a source of the key checks gives it. */
const stateOf = (identity, atHeight, height = SINCE) => identity && {
  atHeight, height, primaryaddresses: identity.primaryaddresses, minimumsignatures: identity.minimumsignatures, revocationauthority: identity.revocationauthority, recoveryauthority: identity.recoveryauthority,
  revoked: (Number(identity.flags) & 0x8000) !== 0,
};

/** @param {object} [o] - as createSellerScene's; `isMarked`: the seller has the mark on the chain */
async function createBuyerScene(t, { isMarked = true, services = [LISTING], ...o } = {}) {
  const keys = testKey();
  const signer = createIntakeSigner({ key: keyOf({ wif: keys.wif }), seller: SELLER, getHeight: async () => HEIGHT });
  const s = await createSellerScene(t, { services, signer, ...o });
  s.keys = keys;
  /** What the chain has of the seller; each of the two sources can be given another one. */
  s.show = ({ list = services, marked = isMarked, ...more } = {}, { node = true, j41 = true } = {}) => {
    const is = { ...identityOf(list, { more: marked ? mark() : {} }), primaryaddresses: [keys.address], ...more };
    if (node) s.chain[SELLER] = is;
    if (j41) s.j41.identities.set(SELLER, is);
    return is;
  };
  s.show();
  /** The seller's key binding with other words in it, signed by the seller. */
  s.sayInKey = async (from, to) => {
    const is = s.j41.bindings.get(SELLER);
    const binding = is.binding.replace(from, to);
    const fresh = is.fresh.replace(/\|[0-9a-f]{64}\|/, `|${crypto.createHash('sha256').update(binding).digest('hex')}|`);
    s.j41.bindings.set(SELLER, { ...is, binding, fresh, bindingSig: await signer.signdata(binding), freshSig: await signer.signdata(fresh) });
  };
  s.node = {
    isDown: false,
    describe: () => ({ state: 'configured' }),
    async getHeight() { if (s.node.isDown) throw new Error('down'); return HEIGHT; },
    async getIdentityAt(who, h) { if (s.node.isDown) throw new Error('down'); return stateOf(s.chain[who], h); },
    async getIdentityNow(who) { if (s.node.isDown) throw new Error('down'); return s.chain[who] ? { iAddress: who, identity: s.chain[who] } : null; },
  };
  s.client = new J41Client({ app: APP, apiUrl: s.j41.url, sessionToken: BUYER, maxRetries: 1 });
  s.known = createKnownSellers({ dir: s.root });
  const now = () => s.clock.at;
  s.makeAsk = (more = {}) => createSellerSays({
    network: NETWORK, node: () => s.node, client: () => s.client, known: s.known, now,
    checkerFor: (state) => createKeyChecker({ j41: j41Source(s.client), chainvue: s.node, client: s.client, state, network: NETWORK, now: () => Math.floor(now() / 1000) }), ...more,
  });
  s.ask = s.makeAsk();
  return s;
}

module.exports = { createBuyerScene, stateOf, mark, HEIGHT, SINCE, SELLER, BUYER, LISTING, NETWORK, createSealedHires, keystore, path };
