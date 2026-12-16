'use strict';
/**
 * Stage 2A Task 7: the form of v2 dataset terms, as Junction41's acceptV2 has it (src/marketplace/dataset-terms.ts,
 * binding rulings of Task 5): eq/in fit every type, gte/lte a number field only, contains a string field only; at most 8
 * conditions, an `in` list of 1 to 32 values, a string value of at most 256 code points; C0, C1, DEL, lone surrogates
 * and U+2028/U+2029 are refused. Which rows fit is the SDK's to say and to test (sovdata, rowTest).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  checkFilter, checkV2Terms, normalizeV2Terms,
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

const cond = (field, op, value) => ({ field, op, value });

test('at most 8 conditions: 8 pass, 9 are refused', () => {
  const eight = Array.from({ length: V2_MAX_CONDITIONS }, (_, i) => cond('weight_g', 'gte', i));
  assert.deepEqual(checkFilter({ where: eight }, FIELDS), { ok: true, where: eight, q: '' });
  assert.equal(checkFilter({ where: [...eight, cond('weight_g', 'gte', 8)] }, FIELDS).code, 'VALIDATION_ERROR');
});

test('a field the dataset does not declare is refused', () => {
  const r = checkFilter({ where: [cond('note', 'eq', 'tart')] }, FIELDS);
  assert.equal(r.code, 'VALIDATION_ERROR');
  assert.match(r.message, /declare/);
  assert.equal(checkFilter({ where: [cond('toString', 'eq', 'x')] }, FIELDS).ok, false, 'nor one that every object inherits');
  // No declared fields: every condition is refused (fail closed).
  assert.equal(checkFilter({ where: [cond('color', 'eq', 'red')] }).ok, false);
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
