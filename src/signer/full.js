'use strict';
/**
 * Full signing: the Verus node of this dispatcher signs (src/node/), and our own code doesn't.
 *
 * A key handle with exactly the names of light.js's. Its address and public key are the public fields of keys.json: no key is decoded for them, so an
 * encrypted pool stays locked. Whatever it can't do is an error with `isSignerAway`: nothing was signed, nothing left, and nothing is wrong with what
 * was to be signed. There is no way from here back to our own code.
 */
const { isBuyer } = require('../buying/role');
const refuse = require('../node/refuse');
const { createPermits } = require('./permits');

const away = (code, message) => refuse(code, `${message} Nothing was signed.`, { isSignerAway: true });

/**
 * @param {{id: string, address?: string, publicKey?: string, network: 'verus'|'verustest', iAddress?: string, identity?: string, role?: string, node: () => object|null, guestOf?: () => object|null}} o
 *   `node`: this dispatcher's (src/node/index.js), asked for at each use. `guestOf`: as createPermits's
 * @returns {object} the key handle, frozen
 */
function fullKey({ id, address, publicKey, network, iAddress, identity, role, node, guestOf }) {
  const permits = createPermits(() => (isBuyer({ role }) ? [iAddress] : [address, iAddress]), guestOf);
  const told = (value, name) => { if (!value) throw refuse('KEYS_FILE_INCOMPLETE', `The keys.json of ${id} doesn't say its ${name}.`); return value; };
  const notYet = () => {
    if (!node()) throw away('SIGNER_NO_NODE', 'This program doesn\'t know your Verus node.');
    throw away('SIGNER_NOT_YET', 'This version can\'t sign with your Verus node yet.');
  };
  const sign = async () => notYet();
  const handle = {
    network,
    get address() { return told(address, 'address'); },
    get publicKey() { return told(publicKey, 'public key'); },
    signMessage: sign, signDatahash: sign, buildPayment: sign, buildMultiPayment: sign, buildIdentityUpdate: sign,
    id, iAddress, identity, role,
    permit: (p) => permits.note(p),
    usePermit: notYet,
    signShieldedInputs: sign, requestAccess: sign, mintAccess: sign,
  };
  Object.defineProperty(handle, 'toJSON', { value: () => ({ id, identity, iAddress, network }) });
  return Object.freeze(handle);
}

module.exports = { fullKey };
