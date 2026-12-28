'use strict';
/**
 * Verus' library that reads and writes identities and sealed data: the SDK's own copy of it.
 *
 * It isn't on npm, and npm 12 refuses packages from GitHub. The SDK's package carries it as files (see also verus-utxo-lib.js).
 */
const { createRequire } = require('node:module');

const ofSdk = createRequire(require.resolve('@junction41/sovagent-sdk'));

const primitives = ofSdk('verus-typescript-primitives');

/** The i-address of an identity of which only the name is saved, or undefined without one: Verus makes it out of the name. */
const addressOfName = (identity, network) => (identity ? primitives.toIAddress(identity, network === 'verus' ? 'VRSC' : 'VRSCTEST') : undefined);

module.exports = {
  ...primitives,
  addressOfName,
  fromBase58Check: ofSdk('verus-typescript-primitives/dist/utils/address.js').fromBase58Check,
};
