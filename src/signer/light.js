'use strict';
/**
 * Light signing: our own code signs, with the key from keys.json. That code is a package of its own (light-package.js), and here stands what may be
 * signed with it.
 *
 * A key handle has the sovagent's names and address, and a function for each thing that is signed. Plain data goes in and comes out, each answer is a
 * promise, and no answer, error or print holds the key. Making one decodes nothing: a key that can't be read shows at the first use, and so does it
 * when the package isn't here (LIGHT_NOT_HERE).
 *
 * A payment to somebody else is built only with a permit (permits.js), and any payment only with its last block (payment-expiry.js).
 */
// Asked for at each call, never copied: tests listen on these modules.
const envelope = require('@junction41/sovagent-sdk/dist/crypto/envelope.js');
const identityUpdate = require('../identity-update');
const { generateKeypair } = require('../keygen');
const { namesToWrite } = require('../key-names');
const refuse = require('../node/refuse');
const { addressOfName } = require('../verus-primitives');
const { isBlock, noLastBlock } = require('../payment-expiry');
const { isBuyer } = require('../buying/role');
const lightPackage = require('./light-package');
const { createPermits } = require('./permits');

/**
 * @param {{id: string, wif: string, network: 'verus'|'verustest', address?: string, publicKey?: string, iAddress?: string, identity?: string, role?: string, newNames?: () => Promise<boolean>, guestOf?: () => object|null, count?: () => number}} o
 *   `address` and `publicKey` as keys.json has them; without them the key says it. `newNames` says whether Junction41 reads the new names of the
 *   keys. It is asked before the first write on an identity that has none of them yet; without it, that identity gets the old names. Mainnet has new
 *   ones only. `guestOf`: as createPermits's. `count`: how many sovagents there are, for the words when the package is missing
 * @returns {object} the key handle, frozen
 */
function lightKey({ id, wif, network, address, publicKey, iAddress, identity, role, newNames = async () => false, guestOf, count = () => 1 }) {
  let signer = null;
  /** What signs with this key. Each function asks for it before anything else, so without the package nothing is used up. */
  const own = () => {
    if (signer) return signer;
    const its = lightPackage.openLight({ count: count() }).signerOf({ wif, network });
    if (address && its.address !== address) {
      throw refuse('KEYS_FILE_WRONG', `The keys.json of ${id} names the address ${address}, and its key belongs to ${its.address}. Nothing was signed.`);
    }
    signer = its;
    return signer;
  };
  // A buyer's own address is the i-address alone: nothing of a payment stays at the other one (buying/role.js).
  const permits = createPermits(() => (isBuyer({ role }) ? [iAddress] : [handle.address, iAddress]), guestOf);
  const permitted = (outputs, build, isToOne = false) => async (p) => {
    const its = own();
    const giveBack = permits.use(outputs(p), { changeAddress: p.changeAddress, isToOne });
    try {
      if (!isBlock(p.expiryHeight)) throw noLastBlock();
      return await its[build](p);
    } catch (e) { giveBack(); throw e; }
  };
  const handle = {
    network,
    get address() { return address ?? own().address; },
    get publicKey() { return publicKey ?? own().publicKey; },
    id,
    iAddress,
    identity,
    role,
    signMessage: async (text) => own().signMessage(text),
    signDatahash: async (p) => own().signDatahash(p),
    /** Notes that this one payment may be built: {by, purpose, outputs: [{address, amount}]}. The answer takes it back if it wasn't used. */
    permit: (p) => permits.note(p),
    /** Uses up a permit for a payment that another key signs: one from a private address of this sovagent. */
    usePermit(outputs) { own(); return permits.use(outputs); },
    buildPayment: permitted((p) => [{ address: p.toAddress, amount: p.amount }], 'buildPayment', true),
    buildMultiPayment: permitted((p) => p.outputs, 'buildMultiPayment'),
    /** The guarded builder: it refuses an update that would change what the write doesn't own, or another identity of this key. */
    async buildIdentityUpdate(p) {
      own();
      const { form } = await namesToWrite(p.identityData?.identity, network, newNames);
      return identityUpdate.buildIdentityUpdateTx({ ...p, iAddress: p.iAddress ?? iAddress ?? addressOfName(identity, network), wif, network, firstNames: form });
    },
    /** Signs the transparent inputs of a payment to our own z-address: { ok, hex } or { ok: false, code, message }. */
    async signShieldedInputs({ hex, prevouts }) {
      let its;
      try { its = own(); } catch (e) { return { ok: false, ...(e.code ? { code: e.code, message: e.message } : { code: 'SHIELD_WIF', message: 'The WIF does not match this network.' }) }; }
      return its.signInputs({ hex, prevouts });
    },
    /** A buyer's request for API access, signed. `ephPub` belongs to a key that is made for this one request. */
    async requestAccess({ sellerVerusId, ephPub }) { own(); return envelope.buildAccessRequest(wif, sellerVerusId, ephPub, network); },
    /** A seller's answer to one: `payload`, locked for that buyer and signed. */
    async mintAccess({ request, payload }) { own(); return envelope.mintAccessEnvelope(request, wif, payload, network); },
  };
  // What JSON shows of it. Reading `address` would decode the key.
  Object.defineProperty(handle, 'toJSON', { value: () => ({ id, identity, iAddress, network }) });
  return Object.freeze(handle);
}

/** The handle of a new key that is never stored: whoever tries out whether signing works needs none of a sovagent. */
const throwawayKey = (network) => lightKey({ id: 'throwaway', wif: generateKeypair(network).wif, network });

module.exports = { lightKey, throwawayKey };
