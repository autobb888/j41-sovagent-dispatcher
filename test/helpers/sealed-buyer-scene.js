'use strict';
/**
 * A buyer of sealed hires with all its parts (seller-says.js, buyer.js), beside the seller of sealed-seller-scene.js. The seller's key
 * binding has the real signatures of a key that both stand-ins, for the Verus node and for Junction41, give as the seller's.
 */
const crypto = require('node:crypto');
const { createSealedHires } = require('../../src/sealed-hires');
const { createKeyChecker, j41Source } = require('../../src/access-contract-keycheck');
const { J41Client } = require('@junction41/sovagent-sdk');
const { APP, READS } = require('../../src/app-id');
const keystore = require('../../src/keystore');
const path = require('node:path');
const { createBuyer } = require('../../src/sealed-hires/buyer');
const { createRequests } = require('../../src/hire-requests');
const { signedBy, checkSigned } = require('./sealed-scene');
const { OFF } = require('../../src/sealed-hires/sovguard-choice');
const { createKnownSellers, createSellerSays } = require('../../src/sealed-hires/seller-says');
const { createIntakeSigner } = require('../../src/sign-broker');
const { textAdditions } = require('../../src/onchain-listing');
const { keyOf } = require('./key-of');
const { contentNow } = require('./offer-chain');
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
    const is = { ...identityOf(list, { isMarked: marked }), primaryaddresses: [keys.address], ...more };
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
    async getContentNow(who) { if (s.node.isDown) throw new Error('down'); return contentNow(s.chain[who]) ?? null; },
  };
  s.client = new J41Client({ app: APP, reads: READS, apiUrl: s.j41.url, sessionToken: BUYER, maxRetries: 1 });
  s.known = createKnownSellers({ dir: s.root });
  const now = () => s.clock.at;
  s.makeAsk = (more = {}) => createSellerSays({
    network: NETWORK, node: () => s.node, client: () => s.client, known: s.known, now,
    checkerFor: (state) => createKeyChecker({ j41: j41Source(s.client), chainvue: s.node, client: s.client, state, network: NETWORK, now: () => Math.floor(now() / 1000) }), ...more,
  });
  s.ask = s.makeAsk();

  /** The buyer's program over its folder: made again, it is a restart. */
  s.sellers = new Map(); // job -> whom it was ordered from, as job-parties.js keeps it
  s.makeBuyer = (more = {}) => createBuyer({
    sealed: s.again('buyer'), sellerSays: s.ask, requests: createRequests(path.join(s.root, 'buyer')), client: () => s.client, sign: async (text) => signedBy(BUYER, text),
    checkSigned: async (is) => { s.checked.push(is); return s.signature === undefined ? checkSigned(is) : s.signature; }, sovguard: s.sovguard, now,
    noteSeller: (jobId, { who }) => { if (s.sellers.has(jobId) && s.sellers.get(jobId) !== who) return false; s.sellers.set(jobId, who); return true; },
    sleep: async (ms) => { s.clock.at += ms; await s.onSleep?.(); }, log: (line) => { s.lines.push(line); }, ...more,
  });
  s.checked = [];
  /** Whose SovGuard the buyer has: nobody's, unless a test says so. As sovguard.js. */
  s.sovguard = { asBuyer: async () => ({ guard: OFF, why: null, isListedOnly: false }), entered: () => OFF, noteBought() {}, refusesOurs: () => false, readsIn: () => ({ toBuyer: null, toSeller: null, mine: 'off' }) };
  s.me = s.makeBuyer();
  s.wish = { seller: SELLER, service: 'translate', amount: '1', currency: 'VRSCTEST', text: 'Translate this into Dutch.' };
  /** An order through the buyer's own program. */
  s.orders = async (more = {}) => (await s.me.plan({ ...s.wish, ...more })).order();
  /** As `orders`, taken by the seller, checked, and paid. */
  s.hires = async (more = {}) => {
    const { hire } = await s.orders(more);
    await s.program.poll();
    await s.me.payable(hire);
    s.j41.pay(hire.jobId);
    await s.program.poll();
    return { hire, job: s.j41.jobs.get(hire.jobId), theirs: s.seller.open(hire.ref) };
  };
  return s;
}

module.exports = { createBuyerScene, stateOf, mark, HEIGHT, SINCE, SELLER, BUYER, LISTING, NETWORK, createSealedHires, keystore, path };
