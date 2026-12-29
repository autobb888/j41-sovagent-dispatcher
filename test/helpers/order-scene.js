'use strict';
/**
 * The hires that Junction41 can read, by its routes (order-j41.js), in a scene of sealed-cli-scene.js or door-scene.js: `readableIn(x)` takes them
 * from there on. `agent` is the seller's, signed in as a dispatcher signs in; `isOldSeller`: their program says nothing of what it reads.
 * With `isModel` the listing is one of a model, whose orders are readable still. No command orders work like that any more, so `before(requestId, {...})` orders it as the version before did, and gives the job: from there on
 * it is a hire like the ones that are open at the update.
 */
const assert = require('node:assert/strict');
const { READS } = require('../../src/app-id');
const { newAgent } = require('../../src/signer/session');
const { factsFor } = require('../../src/order-facts');
const { keyOf } = require('./key-of');
const { createOrders, orderedAsBefore } = require('./order-j41');
const { BUYER, SELLER, LISTING } = require('./sealed-cli-scene');
const { identityOf } = require('./sealed-seller-scene');

/** What createCliScene and createDoorScene take for a seller of such hires. */
const READABLE = { isOn: false, isMarked: false, sellerIsOn: false };

async function readableIn(x, { isOldSeller = false, isModel = false } = {}) {
  const entry = { ...LISTING, price: '1', ...(isModel ? { serviceType: 'api-endpoint' } : {}) };
  if (isModel) x.s.chain[SELLER] = identityOf([entry], { isMarked: false });
  const j = createOrders({ buyer: BUYER, seller: SELLER, addressOf: (by) => (by === BUYER ? x.me.address : x.s.keys.address), entry, feeAddress: x.me.address });
  // This scene's buyer has the i-address of Junction41's own identity: the first question for its keys in a sign-in is about that one.
  let isSignIn = false;
  const isBuyersKeys = ({ at }) => {
    if (at === 'GET /auth/consent/challenge') isSignIn = true;
    if (at !== `GET /v1/identity/${BUYER}/keys`) return false;
    const is = !isSignIn;
    isSignIn = false;
    return is;
  };
  const keys = () => ({ status: 200, body: { data: { iaddress: BUYER, primaryAddresses: [x.me.address], minimumSignatures: 1, cachedAt: new Date().toISOString() } } });
  if (isModel) j.serviceType = 'api-endpoint';
  const model = async (call) => (isModel && call.at === `GET /v1/agents/${SELLER}` ? { data: { id: SELLER, name: 'shop', qualifiedName: 'shop.agentplatform@', kind: 'model', status: 'active' } } : undefined);
  x.front = async (call) => (isBuyersKeys(call) ? keys() : await model(call) ?? j.answer(call));
  const agent = newAgent(keyOf({ wif: x.s.keys.wif, iAddress: SELLER, identity: 'shop.agentplatform@' }), { apiUrl: x.url });
  await agent.authenticate();
  if (!isOldSeller) { // their dispatcher asks for its work
    await agent.client.getMyJobs({ role: 'seller' });
    assert.deepEqual(j.reads, READS);
  }
  const before = async (requestId, { description = 'Translate this.', ...more } = {}) => {
    const mine = newAgent(keyOf({ wif: x.me.wif, iAddress: BUYER, identity: 'buyer.agentplatform@' }), { apiUrl: x.url });
    await mine.authenticate();
    return x.orderedBefore(requestId, { description, ...more, order: async (wish) => {
      const facts = await factsFor(mine.client, await mine.client.getService(wish.serviceId), SELLER);
      return orderedAsBefore(mine, { ...wish, ...(facts ? { termsHash: facts.termsHash } : {}) });
    } });
  };
  return { j, agent, before };
}

module.exports = { READABLE, readableIn };
