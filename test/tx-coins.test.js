'use strict';
// What a signed transaction spends is read from its bytes: a payment that takes the place of another has to spend one of its coins.
const test = require('node:test');
const assert = require('node:assert/strict');
const { coinsOf, outpoints } = require('../src/tx-coins');
const { coin, rawTx } = require('./helpers/raw-tx');

test('the coins of a payment that the SDK signed, whatever the number of its inputs and outputs', () => {
  const { buildMultiPayment } = require('@junction41/sovagent-sdk/dist/tx/payment.js');
  const { generateKeypair } = require('@junction41/sovagent-sdk/dist/identity/keypair.js');
  const { wif, address } = generateKeypair('verustest');
  for (const [n, outputs] of [[1, 1], [2, 2], [300, 3]]) { // 300: the count takes three bytes
    const utxos = Array.from({ length: n }, (_, i) => ({ txid: (i + 1).toString(16).padStart(64, '0'), vout: i % 5, satoshis: 1e6, height: 1, address }));
    const rawhex = buildMultiPayment({ wif, utxos, outputs: Array(outputs).fill({ address, amount: (n * 0.01 - 0.001) / outputs }), expiryHeight: 5000 });
    assert.deepEqual(coinsOf(rawhex).sort(), utxos.map((u) => `${u.txid}:${u.vout}`).sort());
  }
});

test('the marks of shielded notes', () => {
  const [a, b] = ['1b'.repeat(32), '2c'.repeat(32)];
  assert.deepEqual(coinsOf(rawTx({ notes: [a, b] }).rawhex), [`note:${a}`, `note:${b}`]);
  assert.deepEqual(coinsOf(rawTx({ ins: [coin(1, 3)], notes: [a] }).rawhex), [coin(1, 3), `note:${a}`]);
  assert.deepEqual(outpoints([coin(1, 3), `note:${a}`]), [{ txid: '01'.repeat(32), vout: 3 }]);
});

test('bytes that aren\'t a whole transaction are an error, and no short list', () => {
  const { rawhex } = rawTx({ ins: [coin(1), coin(2)], notes: ['1b'.repeat(32)] });
  for (const bad of [undefined, null, '', 'xx', 'abc', 'aa1', '00'.repeat(200), rawhex.slice(0, 60), rawhex.slice(0, 200), rawhex.slice(0, 600), `05${rawhex.slice(2)}`]) assert.throws(() => coinsOf(bad), undefined, String(bad).slice(0, 20));
});
