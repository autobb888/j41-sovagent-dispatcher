'use strict';
// 1F Task 1: the two proof rules over revealed receipts, pinned to the vectors the backend check (Task 3) shares.
const test = require('node:test');
const assert = require('node:assert/strict');
const VECTORS = require('./fixtures/contract-proof-vectors.json');
const { findContradiction } = require('../src/contract-proof');

for (const v of VECTORS) {
  test(`proof vector "${v.name}" gives ${v.expect}`, () => {
    const found = findContradiction(v.packs, { unitPriceSats: BigInt(v.unitPriceSats) });
    assert.equal(found ? found.rule : null, v.expect);
    if (found) {
      assert.ok(found.packs.length >= 1 && found.packs.length <= 2);
      assert.equal(findContradiction(found.packs, { unitPriceSats: BigInt(v.unitPriceSats) }).rule, v.expect, 'the returned packs prove it alone');
    }
  });
}

test('the vectors cover every rule and the honest cases', () => {
  assert.deepEqual([...new Set(VECTORS.map((v) => v.expect))].sort(), [null, 'chain', 'price'].sort());
  assert.ok(VECTORS.some((v) => v.name === 'omission' && v.expect === null));
});

test('a pack that is not a receipt is skipped, never thrown on', () => {
  assert.equal(findContradiction([{ frame: 'x', kf: '00', plaintext: Buffer.from('not json').toString('base64') }], { unitPriceSats: 1n }), null);
});

test('every pack in the vectors reads as a receipt (a null is never a parse failure)', () => {
  const { readReceipt } = require('../src/contract-proof');
  for (const v of VECTORS) for (const p of v.packs) assert.ok(readReceipt(p), `${v.name}: a pack did not read`);
});

// Synthetic receipts (plaintext only: findContradiction reads checked packs) pin each condition on its own.
const crypto = require('node:crypto');
const P = 100n;
const fake = (x) => ({ frame: '-', kf: '-', plaintext: Buffer.from(JSON.stringify({ reqId: 'r', reqCommit: 'c', receipt: x })).toString('base64') });
const hashOf = (p) => crypto.createHash('sha256').update(Buffer.from(p.plaintext, 'base64')).digest('hex');
const A = fake({ unitsIn: 1, unitsOut: 1, price: '0.000002', cumUnits: 2, cumPrice: '0.000002', balance: '1', calls: 1, prev: '0'.repeat(64) });
const next = (over) => fake({ unitsIn: 2, unitsOut: 1, price: '0.000003', cumUnits: 5, cumPrice: '0.000005', balance: '1', calls: 2, prev: hashOf(A), ...over });

test('chain: an honest successor is no contradiction', () => {
  assert.equal(findContradiction([A, next({})], { unitPriceSats: P }), null);
});
for (const [what, over] of [['calls', { calls: 3 }], ['cumUnits', { cumUnits: 6 }], ['cumPrice', { cumPrice: '0.000006' }]]) {
  test(`chain: a successor whose ${what} does not add up is a contradiction`, () => {
    const found = findContradiction([A, next(over)], { unitPriceSats: P });
    assert.equal(found && found.rule, 'chain');
  });
}
test('price: a receipt charged at another rate is a contradiction on its own', () => {
  assert.equal(findContradiction([next({ price: '0.000004', cumPrice: '0.000006' })], { unitPriceSats: P }).rule, 'price');
});
test('chain: a successor that is not linked proves nothing, whatever its numbers', () => {
  assert.equal(findContradiction([A, next({ prev: 'ab'.repeat(32), cumUnits: 50, cumPrice: '0.000050', calls: 9, price: '0.000003' })], { unitPriceSats: P }), null);
});
