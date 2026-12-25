'use strict';
/**
 * Light signing: this program's own code signs, with the key from keys.json. Here is the only place that calls the SDK's
 * signing functions.
 *
 * A key handle is the SDK's KeyHolder (address, publicKey, signMessage, signDatahash, buildPayment, buildMultiPayment,
 * buildIdentityUpdate) with the sovagent's names and three more functions. Plain data goes in and comes out, each answer is
 * a promise, and no answer, error or print holds the key. Making one decodes nothing: a key that can't be read shows at the
 * first use.
 */
const { localKeyHolder } = require('@junction41/sovagent-sdk/dist/identity/key-holder.js');
// Asked for at each call, never copied: tests listen on these modules.
const envelope = require('@junction41/sovagent-sdk/dist/crypto/envelope.js');
const identityUpdate = require('../identity-update');
const { generateKeypair } = require('../keygen');
const { namesToWrite } = require('../key-names');
const saplingSign = require('../sapling-sign');
const { toIAddress } = require('../verus-primitives');

/** Which identity a write goes to, when only the name is saved: Verus makes the i-address out of the name. */
const addressOfName = (identity, network) => (identity ? toIAddress(identity, network === 'verus' ? 'VRSC' : 'VRSCTEST') : undefined);

/**
 * @param {{id: string, wif: string, network: 'verus'|'verustest', iAddress?: string, identity?: string, newNames?: () => Promise<boolean>}} o
 *   `newNames` says whether Junction41 reads the new names of the keys. It is asked before the first write on an identity that has
 *   none of them yet; without it, that identity gets the old names. Mainnet has new ones only.
 * @returns {object} the key handle, frozen
 */
function lightKey({ id, wif, network, iAddress, identity, newNames = async () => false }) {
  const handle = Object.assign(Object.defineProperties({}, Object.getOwnPropertyDescriptors(localKeyHolder(wif, network))), {
    id,
    iAddress,
    identity,
    /** The guarded builder: it refuses an update that would change what the write doesn't own, or another identity of this key. */
    buildIdentityUpdate: async (p) => identityUpdate.buildIdentityUpdateTx({
      ...p, iAddress: p.iAddress ?? iAddress ?? addressOfName(identity, network), wif, network, firstNames: (await namesToWrite(p.identityData?.identity, network, newNames)).form,
    }),
    /** Signs the transparent inputs of a payment to our own z-address: { ok, hex } or { ok: false, code, message }. */
    signShieldedInputs: async ({ hex, prevouts }) => saplingSign.signTransparentInputs({ hex, prevouts, wif, networkName: network }),
    /** A buyer's request for API access, signed. `ephPub` belongs to a key that is made for this one request. */
    requestAccess: async ({ sellerVerusId, ephPub }) => envelope.buildAccessRequest(wif, sellerVerusId, ephPub, network),
    /** A seller's answer to one: `payload`, locked for that buyer and signed. */
    mintAccess: async ({ request, payload }) => envelope.mintAccessEnvelope(request, wif, payload, network),
  });
  // What JSON shows of it. Reading `address` would decode the key.
  Object.defineProperty(handle, 'toJSON', { value: () => ({ id, identity, iAddress, network }) });
  return Object.freeze(handle);
}

/** The handle of a new key that is never stored: whoever tries out whether signing works needs none of a sovagent. */
const throwawayKey = (network) => lightKey({ id: 'throwaway', wif: generateKeypair(network).wif, network });

module.exports = { lightKey, throwawayKey };
