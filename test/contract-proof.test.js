'use strict';
// 1F Task 1: the two proof rules over revealed receipts, pinned to the vectors the backend check (Task 3) shares.
const test = require('node:test');
const assert = require('node:assert/strict');
const VECTORS = require('./fixtures/contract-proof-vectors.json');
const { findContradiction, readReceipt } = require('../src/contract-proof');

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

// ── 1F final review I2/M8: the dispatcher reads a receipt exactly as Junction41 does ──
test('1F review I2: readReceipt accepts only the shape Junction41 accepts', () => {
  const base = { reqId: 'r1', reqCommit: 'a'.repeat(64), receipt: { unitsIn: 1, unitsOut: 2, price: '0.0003', cumUnits: 3, cumPrice: '0.0003', balance: '0.9997', calls: 1, prev: '0'.repeat(64) } };
  const pack = (o) => ({ frame: 'f', kf: 'k', plaintext: Buffer.from(JSON.stringify(o)).toString('base64') });
  const withR = (patch) => ({ ...base, receipt: { ...base.receipt, ...patch } });
  const drop = (k) => { const r = { ...base.receipt }; delete r[k]; return { ...base, receipt: r }; };
  assert.ok(readReceipt(pack(base)), 'a well-formed receipt');
  assert.ok(readReceipt(pack({ ...base, kc: 'ab'.repeat(32) })), 'the first frame\'s key confirmation is allowed');
  const refused = {
    'calls 0': withR({ calls: 0 }), 'no balance': drop('balance'), 'no reqId': (() => { const o = { ...base }; delete o.reqId; return o; })(),
    'no reqCommit': (() => { const o = { ...base }; delete o.reqCommit; return o; })(), 'nine decimals': withR({ price: '0.000300001' }),
    'leading zero': withR({ cumPrice: '00.0003' }), 'a number price': withR({ price: 0.0003 }), 'unsafe integer': withR({ cumUnits: 2 ** 53 }),
    'extra receipt key': withR({ note: 'x' }), 'extra top-level key (content)': { ...base, answer: 'the model said hello' },
    'balance not a string': withR({ balance: 1 }), 'kc not hex': { ...base, kc: 'zz' },
    'over 2048 bytes': { ...base, reqId: 'r'.repeat(2100) },
  };
  for (const [name, o] of Object.entries(refused)) assert.equal(readReceipt(pack(o)), null, name);
});

test('1F review I2: a receipt Junction41 would refuse never makes a contradiction', () => {
  const r = { reqId: 'r1', reqCommit: 'a'.repeat(64), receipt: { unitsIn: 1, unitsOut: 2, price: '0.9', cumUnits: 3, cumPrice: '0.9', calls: 1, prev: '0'.repeat(64) } }; // no balance, mispriced
  const p = { frame: 'f', kf: 'k', plaintext: Buffer.from(JSON.stringify(r)).toString('base64') };
  assert.equal(findContradiction([p], { unitPriceSats: 10000n }), null);
});

// ── Owner round: the buyer checks each receipt once as it arrives (the kept set is never re-read) ──
const { createReceiptChain } = require('../src/contract-proof');

test('owner round: the receipt chain reads each receipt once and finds what the whole set does, in either order', () => {
  for (const v of VECTORS) {
    const opts = { unitPriceSats: BigInt(v.unitPriceSats) };
    for (const order of [v.packs, [...v.packs].reverse()]) {
      const c = createReceiptChain(opts);
      let found = null;
      for (const p of order) { const f = c.add(p); found = found || f; }
      assert.equal(found ? found.rule : null, v.expect, v.name);
      if (found) assert.equal(findContradiction(found.packs, opts).rule, v.expect, `${v.name}: the packs prove it alone`);
      assert.equal(c.reads, order.length, `${v.name}: each receipt read once`);
      assert.deepEqual(c.packs(), order, 'kept oldest first');
    }
  }
});

test('owner round: the chain forgets its oldest past the limit; load() keeps without judging', () => {
  const c = createReceiptChain({ unitPriceSats: P, max: 1 });
  assert.equal(c.add(A), null);
  assert.equal(c.add(fake({ unitsIn: 1, unitsOut: 0, price: '0.000001', cumUnits: 9, cumPrice: '0.000009', balance: '1', calls: 5, prev: 'ab'.repeat(32) })), null);
  assert.equal(c.packs().length, 1);
  assert.equal(c.add(next({ calls: 9 })), null, 'A was forgotten: no pair');
  // A forgotten receipt never pairs with the one it named, arriving late.
  const e = createReceiptChain({ unitPriceSats: P, max: 1 });
  e.add(next({ calls: 9 }));
  e.add(fake({ unitsIn: 1, unitsOut: 0, price: '0.000001', cumUnits: 9, cumPrice: '0.000009', balance: '1', calls: 5, prev: 'cd'.repeat(32) }));
  assert.equal(e.add(A), null, 'the receipt naming A was forgotten');
  const d = createReceiptChain({ unitPriceSats: P });
  d.load([A, next({ calls: 9 })]);
  assert.equal(d.reads, 2);
  assert.equal(d.add(fake({ unitsIn: 1, unitsOut: 1, price: '0.000002', cumUnits: 4, cumPrice: '0.000004', balance: '1', calls: 2, prev: hashOf(A) })), null,
    'what was kept is not judged again; a new honest receipt finds nothing');
  assert.equal(d.add(next({ calls: 7 })).rule, 'chain', 'a new receipt still pairs with a kept one');
  assert.deepEqual(d.top().pack, next({ calls: 9 }), 'the furthest kept receipt (the seller\'s count)');
  assert.equal(createReceiptChain({ unitPriceSats: P }).top(), null);
});

// ── 2B Task 2: a data receipt carries `resultHash` (sha256 of the answer bytes), appended last, after `prev` ──
const MODEL_KEYS = ['unitsIn', 'unitsOut', 'price', 'cumUnits', 'cumPrice', 'balance', 'calls', 'prev'];
const H = 'ab'.repeat(32);
const base2b = { reqId: 'r1', reqCommit: 'a'.repeat(64), receipt: { unitsIn: 1, unitsOut: 0, price: '0.0001', cumUnits: 1, cumPrice: '0.0001', balance: '0.9999', calls: 1, prev: '0'.repeat(64) } };
const pack2b = (o) => ({ frame: 'f', kf: 'k', plaintext: Buffer.from(JSON.stringify(o)).toString('base64') });
const withRH = (v, more = {}) => ({ ...base2b, receipt: { ...base2b.receipt, resultHash: v, ...more } });

test('a receipt with resultHash reads', () => {
  const r = readReceipt(pack2b(withRH(H)));
  assert.ok(r, 'it reads');
  assert.equal(r.resultHash, H);
  assert.equal(r.cumUnits, 1);
  assert.equal(readReceipt(pack2b({ ...withRH(H), kc: 'cd'.repeat(32) })).resultHash, H, 'with the first frame\'s key confirmation too');
  assert.equal('resultHash' in readReceipt(pack2b(base2b)), false, 'a model receipt reads without one');
});

test('resultHash that is not 64 lowercase hex is refused', () => {
  for (const bad of ['AB'.repeat(32), 'ab'.repeat(31) + 'a', H + 'a', '', 'zz'.repeat(32), ` ${H.slice(1)}`, 7, null, true, [H], { h: H }]) {
    assert.equal(readReceipt(pack2b(withRH(bad))), null, JSON.stringify(bad));
  }
});

test('any other extra key is still refused', () => {
  const r = base2b.receipt;
  const drop = (k) => { const o = { ...r, resultHash: H }; delete o[k]; return { ...base2b, receipt: o }; };
  const refused = {
    'another receipt key': { ...base2b, receipt: { ...r, note: 'x' } },
    'resultHash and another receipt key': withRH(H, { note: 'x' }),
    'resultHash at the top level': { ...base2b, resultHash: H },
    'resultHash in another case': { ...base2b, receipt: { ...r, resulthash: H } },
    'resultHash standing in for balance': drop('balance'),
    'resultHash standing in for prev': drop('prev'),
  };
  for (const [name, o] of Object.entries(refused)) assert.equal(readReceipt(pack2b(o)), null, name);
});

test('model receipts unchanged: the 1F entries are byte for byte the 1F file, and the data vectors are appended after them', () => {
  const raw = require('node:fs').readFileSync(require('node:path').join(__dirname, 'fixtures', 'contract-proof-vectors.json'), 'utf8');
  const isData = (v) => v.name.startsWith('data: ');
  const model = VECTORS.filter((v) => !isData(v));
  const data = VECTORS.filter(isData);
  const old = JSON.stringify(model, null, 1) + '\n';
  assert.equal(crypto.createHash('sha256').update(old).digest('hex'), 'cdfbead44cde4a79d5a208dfb9098c57df49bdeb05af0cb76d52f461ef8f064c', 'the 1F file');
  assert.ok(raw.startsWith(old.slice(0, -3) + ',\n {\n  "name": "data: '), 'the 1F bytes come first, unchanged');
  assert.equal(crypto.createHash('sha256').update(raw).digest('hex'), 'ec31c57a578fa479e5ff623bb2f31aa6003d2a0e6d023ed5812e6c45dfb27087', 'byte for byte the backend\'s copy (test/contracts/proof.test.ts pins the same)');
  assert.equal(VECTORS.findIndex(isData), model.length, 'nothing is inserted among them');
  assert.deepEqual([...new Set(data.map((v) => v.expect))].sort(), [null, 'chain', 'price'].sort(), 'data vectors for every rule');
  const keysOf = (p) => Object.keys(JSON.parse(Buffer.from(p.plaintext, 'base64').toString('utf8')).receipt);
  for (const v of model) for (const p of v.packs) {
    assert.deepEqual(keysOf(p), MODEL_KEYS, `${v.name}: a model receipt has no resultHash`);
    assert.equal('resultHash' in readReceipt(p), false);
  }
  for (const v of data) for (const p of v.packs) {
    assert.deepEqual(keysOf(p), [...MODEL_KEYS, 'resultHash'], `${v.name}: resultHash is appended last, after prev`);
    assert.match(String(readReceipt(p).resultHash), /^[0-9a-f]{64}$/);
  }
});

// ── 2B Task 2 review: `prev` must be a 64-hex STRING, as Junction41 reads it (an array whose text is one was accepted
// here and refused there), and each data vector carries the exact answer bytes its receipts hash ──
test('prev that is not a 64-hex string is refused, even an array whose text would be one', () => {
  const Z = '0'.repeat(64);
  for (const bad of [[Z], [[Z]]]) assert.equal(readReceipt(pack2b({ ...base2b, receipt: { ...base2b.receipt, prev: bad } })), null, JSON.stringify(bad));
});

test('each data vector carries the exact answer body its receipts hash (sha256(answer) is resultHash)', () => {
  const data = VECTORS.filter((v) => v.name.startsWith('data: '));
  assert.ok(data.length >= 3);
  for (const v of data) {
    assert.ok(Array.isArray(v.answers) && v.answers.length === v.packs.length, `${v.name}: one answer per receipt`);
    v.packs.forEach((p, i) => {
      const a = v.answers[i];
      assert.deepEqual(Object.keys(JSON.parse(a)), ['rows', 'total', 'nextOffset'], `${v.name}[${i}]: the answer's shape`);
      assert.equal(JSON.stringify(JSON.parse(a)), a, `${v.name}[${i}]: the answer is compact JSON`);
      assert.equal(crypto.createHash('sha256').update(Buffer.from(a, 'utf8')).digest('hex'), readReceipt(p).resultHash, `${v.name}[${i}]`);
    });
  }
  for (const v of VECTORS.filter((x) => !x.name.startsWith('data: '))) assert.equal('answers' in v, false, `${v.name}: a model vector has no answers`);
});
