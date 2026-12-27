'use strict';
/**
 * The hires that Junction41 can read, by its routes (order-j41.js), in a scene of sealed-cli-scene.js or door-scene.js: `readableIn(x)` takes them
 * from there on. `agent` is the seller's, signed in as a dispatcher signs in; `isOldSeller`: their program says nothing of what it reads.
 */
const assert = require('node:assert/strict');
const { READS } = require('../../src/app-id');
const { newAgent } = require('../../src/signer/session');
const { keyOf } = require('./key-of');
const { createOrders } = require('./order-j41');
const { BUYER, SELLER, LISTING } = require('./sealed-cli-scene');

/** What createCliScene and createDoorScene take for a seller of such hires. */
const READABLE = { isOn: false, isMarked: false, sellerIsOn: false };

async function readableIn(x, { isOldSeller = false } = {}) {
  const j = createOrders({ buyer: BUYER, seller: SELLER, addressOf: (by) => (by === BUYER ? x.me.address : x.s.keys.address), entry: { ...LISTING, price: '1' }, feeAddress: x.me.address });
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
  x.front = async (call) => (isBuyersKeys(call) ? keys() : j.answer(call));
  const agent = newAgent(keyOf({ wif: x.s.keys.wif, iAddress: SELLER, identity: 'shop.agentplatform@' }), { apiUrl: x.url });
  await agent.authenticate();
  if (!isOldSeller) { // their dispatcher asks for its work
    await agent.client.getMyJobs({ role: 'seller' });
    assert.deepEqual(j.reads, READS);
  }
  return { j, agent };
}

module.exports = { READABLE, readableIn };
