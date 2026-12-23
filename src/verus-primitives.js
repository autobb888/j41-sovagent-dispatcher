'use strict';
/**
 * Verus' library that reads and writes identities and sealed data: the SDK's own copy of it.
 *
 * It isn't on npm, and npm 12 refuses packages from GitHub. The SDK's package carries it as files (see also verus-utxo-lib.js).
 */
const { createRequire } = require('node:module');

const ofSdk = createRequire(require.resolve('@junction41/sovagent-sdk'));

module.exports = {
  ...ofSdk('verus-typescript-primitives'),
  fromBase58Check: ofSdk('verus-typescript-primitives/dist/utils/address.js').fromBase58Check,
};
