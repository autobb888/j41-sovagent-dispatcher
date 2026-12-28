'use strict';
/** What is public of a test's key, and of an identity's own data. */
const prim = require('verus-typescript-primitives');
const utxolib = require('@bitgo/utxo-lib');

const of = (wif) => ({ pubkey: utxolib.ECPair.fromWIF(wif, utxolib.networks.verustest).getPublicKeyBuffer().toString('hex') });
const identity = ({ identity: json }) => ({ iAddress: prim.Identity.fromJson(json).getIdentityAddress() });

module.exports = { identity, of };
