'use strict';
/**
 * The key for one purchase of data. It is made from the agent's secret (seal-seed.json), the buyer's and the seller's
 * identity and the sale's number: the same in every run, so it is never written down. Who has the secret can open what
 * this agent bought, and without it nobody can.
 */
const path = require('node:path');
const { keyFitsAddress, toHex } = require('@junction41/sovagent-sdk/sovdata');
const { iAddressHash } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/keys.js');
const verusLib = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/verus-lib.js');
const { SEED_NAME, ensureSeed } = require('./seal-address-store');

/** The library cuts a higher number to one that another sale may have, and says nothing. */
const LAST_SALE = 2147483647;

/**
 * The address that goes into the order, and the key that opens what is sealed to it. Only a pair that was tried is given out.
 * @param {{buyer: string, seller: string, sale: number}} o - `buyer` and `seller` are i-addresses
 * @returns {Promise<{addressHex: string, ivk: Uint8Array}>}
 */
async function saleKey(agentDir, { buyer, seller, sale }) {
  if (!Number.isInteger(sale) || sale < 1 || sale > LAST_SALE) {
    throw Object.assign(new Error(`The number of this sale isn't one from 1 to ${LAST_SALE}, so no key can be made for it`), { code: 'SALE_NUMBER_INVALID' });
  }
  const lib = await verusLib.sharedVerusLib();
  const { address, ivk } = lib.zGetEncryptionAddress(new Uint8Array(ensureSeed(agentDir)), iAddressHash(buyer), iAddressHash(seller), sale);
  if (!keyFitsAddress(lib, address, ivk)) {
    throw Object.assign(new Error('This computer can\'t open what is meant for the address it made, so nothing was ordered with it. Update this program, or tell support'), { code: 'SALE_KEY_DOES_NOT_OPEN' });
  }
  return { addressHex: toHex(address), ivk };
}

const CANT_OPEN = { SEAL_SEED_MISSING: 'is missing', SEAL_SEED: 'is damaged', SEAL_SEED_OTHER: 'isn\'t the one that this was ordered with' };

/**
 * The key that opens what is sealed to the address in this order. Where the agent's secret is at fault it throws with
 * `isSecret`, and says what is wrong with it: what that means depends on whether it is paid for.
 * @param {string} buyer - the i-address
 * @param {{seller: string, terms: {sale: number, sealTo: string}}} purchase - as its file has it
 */
async function purchaseKey(agentDir, buyer, { seller, terms }) {
  let code = 'SEAL_SEED_OTHER';
  try {
    const { addressHex, ivk } = await saleKey(agentDir, { buyer, seller, sale: terms.sale });
    if (addressHex === terms.sealTo) return ivk;
  } catch (e) {
    if (!CANT_OPEN[e.code]) throw e;
    code = e.code;
  }
  throw Object.assign(new Error(`${path.join(agentDir, SEED_NAME)} ${CANT_OPEN[code]}`), { code, isSecret: true });
}

/** Throws unless this computer can open the data of this order. For before anybody is told to pay, and once more before money moves. */
async function mustOpen(agentDir, buyer, purchase) {
  try { await purchaseKey(agentDir, buyer, purchase); } catch (e) {
    if (e.isSecret) {
      e.message += ', so the data of this order can\'t be opened here. Put the right one back from a backup. '
        + 'If you haven\'t paid for it, don\'t pay before that. Without a backup nobody can open it any more, and an order that isn\'t paid ends by itself.';
    }
    throw e;
  }
}

module.exports = { saleKey, purchaseKey, mustOpen };
