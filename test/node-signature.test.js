'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { checkSignature, readSignature } = require('../src/node/signature');
const { RELEASES, TESTNET_BOOTSTRAP } = require('../src/node/signers');
const { keyOf, sign } = require('./helpers/node-release');

// As Verus published them (the .signature.txt beside each archive, 28 December 2026).
const REAL = [
  ['Linux v1.3.0-3', RELEASES, 4371979, '2f31763226eab994817ec4814210484e43fdbea1c9afca534ce265e309f54010', 'AQu2QgABQSBNd4Utgaz9UVQDnHRLQ2AXAwJCKkrvcAav4kT3y1oKUCLn/j+Ymwtjoc6ilXBGcMhDV3FbDi+QKVDNjCFrRJ1I'],
  ['Linux arm64 v1.3.0-3', RELEASES, 4371979, '34d1889eab51e0efac27a3715aa46042b0cb7085ccf74c932b7529b03273b283', 'AQu2QgABQSAO7V51Tp65vD9O44qlXIRrxdYyJplzgWw4VrDrEIdU1FjaemIcXcFDexxyIc5Ri68rHfm530sZqWvxbCyy3V7e'],
  ['macOS v1.3.0-3', RELEASES, 4371979, 'a4ab542e069e36d4b842856b344e2cbdeb7a8655daeabb217f2c3d59b4e38f53', 'AQu2QgABQSCt9x2XlrF5peDFYFqE8jV/NWr+K8og+ISpdMzxDbIzBDQszJzdPdmHPT3xWSbglOVta18wC0TKfl/3fHAh2nHa'],
  ['Windows v1.3.0-3', RELEASES, 4371979, '5202a48a98ac1cce6de8cb108ffb50ae22805c4fffae7775f2aed7605e96d3eb', 'AQu2QgABQR8AxhibB96liDV3Jf25g0EpRv+CnbSjUoKNwkS2Qm6Qe0jRTodHAmKdfy4KZvkAJ4/9rFr1RzrmPPkCO+QoxLgM'],
  ['Linux v1.3.0-2', RELEASES, 4365944, 'f15b5ddeac6e33f04fc19efc8b77e8476c7d18ed09dd0fd08aff72069ff7bbd8', 'AXieQgABQR/MtO9DC8UXQft2szQ9axQ/OIK5ogyc+ZHRCJMKVt5uQyKH7DJ9OVqn3hmaul7aNjy2DdeIwOdOKgr/FQEh1aSy'],
  ['testnet bootstrap', TESTNET_BOOTSTRAP, 1378051, 'c0b277f0f5d14dc807354b2b59d78dd4b5e6a5007b94ff40d4ba4b33b98ab4d3', 'AQMHFQABQSBe7s0NM/dPDGZVQaVKviSUiKElBsRgZYc4ayMoHBJvcly+xv+fBHd0/xFvSGlkvdGVh46YGfkmw4jiTbWrAutp'],
];

for (const [what, signer, height, hash, signature] of REAL) {
  test(`Verus' own signature is accepted: ${what}`, () => {
    assert.equal(checkSignature({ hash, signature, signer }).height, height);
  });
}

const [, signer, , hash, signature] = REAL[0];
const NO = { code: 'NODE_SIGNATURE' };
const changed = (at, by = 1) => { const b = Buffer.from(signature, 'base64'); b[at] ^= by; return b.toString('base64'); };

test('refused: another file, another height, another VerusID, another chain, a changed signature', () => {
  assert.throws(() => checkSignature({ hash: hash.replace(/^2/, '3'), signature, signer }), NO);
  assert.throws(() => checkSignature({ hash, signature: changed(1), signer }), NO, 'height');
  assert.throws(() => checkSignature({ hash, signature: changed(40), signer }), NO, 'signature');
  assert.throws(() => checkSignature({ hash, signature, signer: { ...signer, identity: TESTNET_BOOTSTRAP.identity } }), NO);
  assert.throws(() => checkSignature({ hash, signature, signer: { ...signer, chain: TESTNET_BOOTSTRAP.chain } }), NO);
  assert.throws(() => checkSignature({ hash, signature, signer: { ...signer, keys: TESTNET_BOOTSTRAP.keys } }), NO);
});

test('refused: what isn\'t such a signature at all', () => {
  const b = Buffer.from(signature, 'base64');
  for (const bad of ['', 'abc', undefined, null, 7, Buffer.concat([b, Buffer.from([0])]).toString('base64'), b.subarray(0, 60).toString('base64'), changed(0, 3), changed(5, 1), changed(6, 1)]) {
    assert.throws(() => readSignature(bad), NO, String(bad));
  }
});

test('a VerusID of two keys needs both: one key twice, or one with a stranger\'s, isn\'t enough', () => {
  const [a, b, stranger] = [1, 2, 3].map(keyOf);
  const of = { ...signer, keys: [a.address, b.address], minSigs: 2 };
  assert.equal(checkSignature({ hash, signature: sign(hash, [a, b], of, 77), signer: of }).height, 77);
  assert.throws(() => checkSignature({ hash, signature: sign(hash, [a], of, 5), signer: of }), NO);
  assert.throws(() => checkSignature({ hash, signature: sign(hash, [a, a], of, 5), signer: of }), NO);
  assert.throws(() => checkSignature({ hash, signature: sign(hash, [a, stranger], of, 5), signer: of }), NO);
  assert.throws(() => checkSignature({ hash, signature: sign(hash, [a, b, stranger], of, 5), signer: of }), NO, 'a stranger\'s beside enough good ones');
});
