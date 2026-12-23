'use strict';
/**
 * The library that builds transactions, with Verus' networks in it: the SDK's own copy of it.
 *
 * Not `require('@bitgo/utxo-lib')`. On npm that name is BitGo's library, which doesn't know Verus ("Invalid network version"),
 * and Verus' fork has the same name and the same version. The SDK's package carries the fork, so whoever has the SDK has it.
 */
const { createRequire } = require('node:module');

const utxolib = createRequire(require.resolve('@junction41/sovagent-sdk'))('@bitgo/utxo-lib');
if (!utxolib.networks.verus || !utxolib.networks.verustest) {
  throw new Error('The transaction library in the SDK does not know Verus. Install the dispatcher again: npm install -g @junction41/dispatcher');
}

module.exports = utxolib;
