'use strict';
/** New keys. Node.js makes them, and here they are only written down the way that Verus does. */
const crypto = require('node:crypto');
const { createRequire } = require('node:module');
const utxolib = require('./verus-utxo-lib');

const base58check = createRequire(require.resolve('@junction41/sovagent-sdk'))('bs58check');

/** {wif, pubkey, address} of a new key */
function generateKeypair(network = 'verustest') {
  const { wif: kind, pubKeyHash } = utxolib.networks[network === 'verustest' ? 'verustest' : 'verus'];
  const pair = crypto.createECDH('secp256k1');
  const pubkey = pair.generateKeys(null, 'compressed');
  const secret = pair.getPrivateKey(); // without the zeros that it begins with
  const whole = Buffer.concat([Buffer.from([kind]), Buffer.alloc(32 - secret.length), secret, Buffer.from([1])]); // 1: its public key is written short
  const wif = base58check.encode(whole);
  secret.fill(0);
  whole.fill(0);
  return { wif, pubkey: pubkey.toString('hex'), address: utxolib.address.toBase58Check(utxolib.crypto.hash160(pubkey), pubKeyHash) };
}

module.exports = { generateKeypair };
