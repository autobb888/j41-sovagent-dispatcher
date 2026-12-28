'use strict';
/** New keys (src/keygen.js): Node.js makes them, and they are written down as Verus and the SDK do. */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { keypairFromWIF } = require('@junction41/sovagent-sdk/dist/identity/keypair.js');
const { generateKeypair } = require('../src/keygen');
const { ECPair, networks } = require('../src/verus-utxo-lib');

test('200 new keys: the public key and the address are those that the SDK works out', () => {
  const seen = new Set();
  for (let i = 0; i < 200; i++) {
    const network = i % 2 ? 'verus' : 'verustest';
    const key = generateKeypair(network);
    assert.deepEqual(Object.keys(key).sort(), ['address', 'pubkey', 'wif']);
    const { wif, pubkey, address } = keypairFromWIF(key.wif, network);
    assert.deepEqual(key, { wif, pubkey, address });
    assert.equal(ECPair.fromWIF(key.wif, networks[network]).toWIF(), key.wif, 'written as the library writes it');
    seen.add(key.wif);
  }
  assert.equal(seen.size, 200);
});

test('without a network it is one of the testnet, as before', () => {
  const key = generateKeypair();
  assert.deepEqual(keypairFromWIF(key.wif, 'verustest'), { ...key });
});

test('a key that begins with zeros keeps them', (t) => {
  // One of 256 does. Node gives such a key without them.
  const secret = Buffer.concat([Buffer.alloc(2), Buffer.alloc(30, 7)]);
  const { createECDH } = crypto;
  t.mock.method(crypto, 'createECDH', (curve) => {
    const ecdh = createECDH(curve);
    ecdh.setPrivateKey(secret);
    return { generateKeys: () => ecdh.getPublicKey(null, 'compressed'), getPublicKey: () => ecdh.getPublicKey(null, 'compressed'), getPrivateKey: () => Buffer.from(secret.subarray(2)) };
  });
  const key = generateKeypair('verustest');
  t.mock.restoreAll();
  assert.equal(key.wif.length, 52);
  assert.deepEqual(keypairFromWIF(key.wif, 'verustest'), { ...key });
});
