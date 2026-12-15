'use strict';
/**
 * Stage 2A Task 7: the v2 dataset filter the seller's door runs over a dataset's rows (and plan 2B's contract queries).
 * The rules mirror Junction41's acceptV2 (wt-j41-contracts src/marketplace/dataset-terms.ts, binding rulings of Task 5):
 * eq/in fit every type, gte/lte a number field only, contains a string field only; at most 8 conditions, an `in` list
 * of 1 to 32 values, a string value of at most 256 code points; C0, C1, DEL, lone surrogates and U+2028/U+2029 are
 * refused. A refused filter matches nothing: it throws, so no row is ever returned for it.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  applyFilter, checkFilter, compileFilter, checkV2Terms, normalizeV2Terms, FilterRefusal,
  V2_MAX_CONDITIONS, V2_MAX_IN_VALUES, V2_MAX_STRING_CHARS,
} = require('../src/dataset-filter');

// The goldens' record (test/fixtures/dataset-terms-goldens.json in the backend: "orchard-2026").
const FIELDS = [
  { name: 'color', type: 'enum', values: ['red', 'green', 'yellow'] },
  { name: 'variety', type: 'string' },
  { name: 'weight_g', type: 'number' },
  { name: 'organic', type: 'boolean' },
];
const RECORD = { datasetId: 'orchard-2026', fields: FIELDS };

const ROWS = [
  { id: 1, color: 'red', variety: 'Honeycrisp', weight_g: 180, organic: true },
  { id: 2, color: 'green', variety: 'Granny Smith', weight_g: 150, organic: false },
  { id: 3, color: 'yellow', variety: 'Golden Crisp', weight_g: 220.5, organic: true, note: 'tart' },
  { id: 4, color: 'red', variety: 'Fuji', weight_g: 140, organic: false },
  // Values of the wrong type never match a typed condition: "160" is not a number, "true" is not a boolean.
  { id: 5, color: 'red', variety: 'Pink Lady® — 苹果', weight_g: '160', organic: 'true' },
];

const ids = (rows) => rows.map((r) => r.id);
const run = (where, q) => ids(applyFilter(ROWS, { where, q }, FIELDS));
const cond = (field, op, value) => ({ field, op, value });

test('eq fits every type, and compares with the declared type (no coercion)', () => {
  assert.deepEqual(run([cond('color', 'eq', 'red')]), [1, 4, 5], 'enum');
  assert.deepEqual(run([cond('variety', 'eq', 'Fuji')]), [4], 'string');
  assert.deepEqual(run([cond('variety', 'eq', 'fuji')]), [], 'eq on a string is exact');
  assert.deepEqual(run([cond('weight_g', 'eq', 150)]), [2], 'number');
  assert.deepEqual(run([cond('weight_g', 'eq', 160)]), [], 'the text "160" is not the number 160');
  assert.deepEqual(run([cond('organic', 'eq', true)]), [1, 3], 'boolean ("true" text is not true)');
  assert.deepEqual(run([cond('organic', 'eq', false)]), [2, 4]);
  assert.deepEqual(run([cond('variety', 'eq', 'Pink Lady® — 苹果')]), [5], 'non-ASCII text');
});

test('in fits every type: any of 1 to 32 values', () => {
  assert.deepEqual(run([cond('color', 'in', ['red', 'yellow'])]), [1, 3, 4, 5]);
  assert.deepEqual(run([cond('variety', 'in', ['Fuji', 'Granny Smith'])]), [2, 4]);
  assert.deepEqual(run([cond('weight_g', 'in', [150, 220.5])]), [2, 3]);
  assert.deepEqual(run([cond('organic', 'in', [false])]), [2, 4]);
});

test('gte and lte take a number field: inclusive bounds, text values never match', () => {
  assert.deepEqual(run([cond('weight_g', 'gte', 150)]), [1, 2, 3]);
  assert.deepEqual(run([cond('weight_g', 'lte', 150)]), [2, 4]);
  assert.deepEqual(run([cond('weight_g', 'gte', 145), cond('weight_g', 'lte', 200)]), [1, 2]);
  assert.deepEqual(run([cond('weight_g', 'gte', -3)]), [1, 2, 3, 4]);
});

test('contains takes a string field: a substring, any case', () => {
  assert.deepEqual(run([cond('variety', 'contains', 'crisp')]), [1, 3]);
  assert.deepEqual(run([cond('variety', 'contains', 'CRISP')]), [1, 3]);
  assert.deepEqual(run([cond('variety', 'contains', '苹果')]), [5]);
});

test('q is a substring of the declared string and enum fields, any case; undeclared columns are not searched', () => {
  assert.deepEqual(run([], 'crisp'), [1, 3]);
  assert.deepEqual(run([], 'red'), [1, 4, 5], 'enum values are searched');
  assert.deepEqual(run([], 'tart'), [], 'the undeclared "note" column is not searched');
  assert.deepEqual(run([], '180'), [], 'numbers are not text');
  assert.deepEqual(run([], ''), [1, 2, 3, 4, 5], 'an empty q is no question');
  assert.deepEqual(run([cond('color', 'eq', 'red')], 'fuji'), [4], 'q and the conditions all hold');
});

test('no conditions and no q is the whole dataset (a bulk pull); conditions are all required', () => {
  assert.deepEqual(run([]), [1, 2, 3, 4, 5]);
  assert.deepEqual(run(undefined), [1, 2, 3, 4, 5]);
  assert.deepEqual(run([cond('color', 'eq', 'red'), cond('weight_g', 'gte', 150)]), [1]);
});

test('at most 8 conditions: 8 filter, 9 are refused', () => {
  const eight = Array.from({ length: V2_MAX_CONDITIONS }, (_, i) => cond('weight_g', 'gte', i));
  assert.deepEqual(run(eight), [1, 2, 3, 4]);
  const nine = [...eight, cond('weight_g', 'gte', 8)];
  assert.throws(() => run(nine), (e) => e instanceof FilterRefusal && e.code === 'VALIDATION_ERROR');
  assert.equal(checkFilter({ where: nine }, FIELDS).ok, false);
});

test('a field the dataset does not declare is refused, never matched', () => {
  assert.throws(() => run([cond('note', 'eq', 'tart')]), (e) => e.code === 'VALIDATION_ERROR' && /declare/.test(e.message));
  assert.throws(() => run([cond('size', 'eq', 'big')]), FilterRefusal);
  // A declared name that is also an Object.prototype member matches only the row's own value.
  const fields = [{ name: 'toString', type: 'string' }];
  assert.deepEqual(applyFilter([{ id: 1 }, { id: 2, toString: 'x' }], { where: [cond('toString', 'eq', 'x')] }, fields).map((r) => r.id), [2]);
  // No declared fields: every condition is refused (fail closed).
  assert.throws(() => applyFilter(ROWS, { where: [cond('color', 'eq', 'red')] }), FilterRefusal);
});

test('the op/type contract: gte and lte only on a number field, contains only on a string field', () => {
  const refused = [
    cond('variety', 'gte', 'a'), cond('variety', 'lte', 'z'),
    cond('color', 'gte', 'red'), cond('color', 'lte', 'red'),
    cond('organic', 'gte', true), cond('organic', 'lte', false),
    cond('weight_g', 'contains', 150), cond('color', 'contains', 'red'), cond('organic', 'contains', true),
    cond('variety', 'like', 'crisp'),
  ];
  for (const c of refused) {
    const r = checkFilter({ where: [c] }, FIELDS);
    assert.equal(r.ok, false, `${c.op} on ${c.field} is refused`);
    assert.equal(r.code, 'VALIDATION_ERROR');
    assert.throws(() => run([c]), FilterRefusal);
  }
  for (const c of [cond('color', 'eq', 'red'), cond('color', 'in', ['red']), cond('organic', 'eq', true), cond('organic', 'in', [true]),
    cond('weight_g', 'eq', 1), cond('weight_g', 'in', [1]), cond('variety', 'eq', 'x'), cond('variety', 'in', ['x'])]) {
    assert.equal(checkFilter({ where: [c] }, FIELDS).ok, true, `${c.op} on ${c.field} fits`);
  }
});

test('a value must be of the declared type; in lists hold 1 to 32 values; strings at most 256 code points', () => {
  const bad = [
    cond('weight_g', 'gte', '150'), cond('weight_g', 'eq', Infinity), cond('color', 'eq', 'blue'), cond('organic', 'eq', 'true'),
    cond('variety', 'eq', 5), cond('variety', 'in', []), cond('variety', 'in', 'Fuji'),
    cond('variety', 'in', Array.from({ length: V2_MAX_IN_VALUES + 1 }, (_, i) => `v${i}`)),
    cond('variety', 'eq', 'x'.repeat(V2_MAX_STRING_CHARS + 1)),
    { field: 'color', op: 'eq', value: 'red', not: true },
    'color=red',
  ];
  for (const c of bad) assert.equal(checkFilter({ where: [c] }, FIELDS).ok, false, JSON.stringify(c).slice(0, 80));
  assert.equal(checkFilter({ where: [cond('variety', 'in', Array.from({ length: V2_MAX_IN_VALUES }, (_, i) => `v${i}`))] }, FIELDS).ok, true);
  // 256 apples are 512 UTF-16 units and 256 code points: allowed (counted as the validators count).
  assert.equal(checkFilter({ where: [cond('variety', 'eq', '🍎'.repeat(V2_MAX_STRING_CHARS))] }, FIELDS).ok, true);
  assert.equal(checkFilter({ where: [cond('variety', 'eq', '🍎'.repeat(V2_MAX_STRING_CHARS + 1))] }, FIELDS).ok, false);
  assert.equal(checkFilter({ where: 'color=red' }, FIELDS).ok, false, 'where is a list');
});

test('unsafe text is refused in a value and in q: C0, DEL, C1, U+2028/U+2029, lone surrogates', () => {
  for (const s of ['crisp\u0000', 'a\tb', 'a\nb', 'a\u001fb', 'a\u007fb', 'a\u0085b', 'a\u009fb', 'a\u2028b', 'a\u2029b', 'a\ud83cb', 'a\udf4eb']) {
    assert.equal(checkFilter({ where: [cond('variety', 'eq', s)] }, FIELDS).ok, false, JSON.stringify(s));
    assert.equal(checkFilter({ where: [cond('variety', 'in', ['ok', s])] }, FIELDS).ok, false, `in ${JSON.stringify(s)}`);
    assert.equal(checkFilter({ where: [], q: `ripe${s}` }, FIELDS).ok, false, `q ${JSON.stringify(s)}`);
  }
  assert.equal(checkFilter({ where: [cond('variety', 'eq', 'apple 🍎')] }, FIELDS).ok, true, 'a surrogate pair is one character');
});

test('q is a question as Junction41 accepts it (lower case, up to 200 characters)', () => {
  assert.equal(checkFilter({ q: 'which apples are red?' }, FIELDS).ok, true);
  assert.equal(checkFilter({ q: 'Crisp' }, FIELDS).ok, false);
  assert.equal(checkFilter({ q: 'a'.repeat(201) }, FIELDS).ok, false);
  assert.equal(checkFilter({ q: 5 }, FIELDS).ok, false);
});

test('compileFilter is the same rule, one row at a time; applyFilter keeps order and never copies a row', () => {
  const match = compileFilter({ where: [cond('color', 'eq', 'red')] }, FIELDS);
  assert.deepEqual(ROWS.filter(match).map((r) => r.id), [1, 4, 5]);
  assert.equal(match(null), false);
  assert.equal(match(['red']), false);
  assert.equal(match('red'), false);
  const out = applyFilter(ROWS, { where: [] }, FIELDS);
  assert.equal(out[0], ROWS[0]);
  assert.notEqual(out, ROWS);
});

test('checkV2Terms gives Junction41\'s verdicts on the goldens\' cases', () => {
  const ok = (input) => checkV2Terms(input, RECORD);
  assert.deepEqual(ok({ v: 2, dataset: 'orchard-2026', where: [cond('color', 'eq', 'red')] }).terms,
    { v: 2, dataset: 'orchard-2026', where: [cond('color', 'eq', 'red')] });
  assert.deepEqual(ok({ v: 2, dataset: 'orchard-2026', where: [cond('color', 'eq', 'green')], q: '' }).terms,
    { v: 2, dataset: 'orchard-2026', where: [cond('color', 'eq', 'green')] }, 'an empty q is omitted');
  assert.equal(ok({ v: 2, dataset: 'orchard-2026', where: [] }).ok, true, 'a catalog dataset with no filter (bulk pull)');
  assert.equal(ok({ v: 2, dataset: 'orchard-2026', where: [], q: 'ripe firm' }).terms.q, 'ripe firm');
  for (const [name, input] of [
    ['a dataset other than the record', { v: 2, dataset: 'other-set', where: [] }],
    ['an unknown top-level key', { v: 2, dataset: 'orchard-2026', where: [], extra: 1 }],
    ['v1 terms on a catalog dataset', { color: 'red' }],
    ['v is not 2', { v: 3, dataset: 'orchard-2026', where: [] }],
    ['not an id', { v: 2, dataset: 'Orchard', where: [] }],
    ['not an object', [1]],
  ]) {
    const r = ok(input);
    assert.equal(r.ok, false, name);
  }
  const def = { datasetId: 'default', fields: [] };
  assert.equal(checkV2Terms({ v: 2, dataset: 'default', where: [] }, def).ok, false, 'default needs a filter');
  assert.equal(checkV2Terms({ v: 2, dataset: 'default', where: [], q: '' }, def).ok, false);
  assert.equal(checkV2Terms({ v: 2, dataset: 'default', where: [], q: 'ripe' }, def).ok, true);
});

test('normalizeV2Terms reads a job\'s v2 terms (shape only) and refuses anything else', () => {
  assert.deepEqual(normalizeV2Terms({ v: 2, dataset: 'orchard-2026', where: [cond('color', 'eq', 'red')], q: 'ripe' }),
    { v: 2, dataset: 'orchard-2026', where: [cond('color', 'eq', 'red')], q: 'ripe' });
  assert.deepEqual(normalizeV2Terms({ v: 2, dataset: 'orchard-2026', where: [] }), { v: 2, dataset: 'orchard-2026', where: [], q: '' });
  for (const bad of [null, { color: 'red' }, { v: 1 }, { v: 2, dataset: 'X', where: [] }, { v: 2, dataset: 'a', where: {} }, { v: 2, dataset: 'a', where: [], q: 3 }]) {
    assert.equal(normalizeV2Terms(bad), null, JSON.stringify(bad));
  }
});

// 2B final fix wave (M3): `-` alone is the contract text's "no dataset" (Dataset:-): never a dataset id. The same rule as
// Junction41's DATASET_ID_RE (src/marketplace/dataset-terms.ts) and the catalog's (both validators: vector id_dash_alone).
test('a dataset id is 1 to 48 of a-z, 0-9 and -, and never `-` alone', () => {
  const { DATASET_ID_RE } = require('../src/dataset-filter');
  for (const ok of ['a', '--', '-a', 'a-', 'orchard-2026', '0', 'x'.repeat(48)]) assert.equal(DATASET_ID_RE.test(ok), true, ok);
  for (const no of ['-', '', 'A', 'a b', 'a\n', '-\n', 'x'.repeat(49)]) assert.equal(DATASET_ID_RE.test(no), false, JSON.stringify(no));
});
