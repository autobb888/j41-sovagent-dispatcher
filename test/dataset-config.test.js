'use strict';
/** Stage 3 plan 2 Task 5: what agent-config.json `datasets` may say of a dataset's edition, kind and prices. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { MEDIA_TYPES } = require('@junction41/sovagent-sdk/sovdata');
const { readDatasetsConfig } = require('../src/data-setup');

const ROWS = { id: 'orchard-2026', file: 'orchard.jsonl', title: 'Orchard 2026', edition: 1, price: { currency: 'VRSCTEST', amount: '0.0001' } };
const FILE = { id: 'guide', file: 'guide.pdf', title: 'A guide', edition: 2, kind: 'file', whole_price: { currency: 'VRSCTEST', amount: '5' }, file_name: 'A guide.pdf', media_type: 'application/pdf' };
const read = (...datasets) => readDatasetsConfig({ datasets }, '/agents/tester');
const refused = (d) => { const r = read(d); assert.equal(r.ok, false, 'it was accepted'); return r; };

test('a dataset of rows, as before and with its edition', () => {
  assert.deepEqual(read({ ...ROWS, fields: [{ name: 'n', type: 'number' }] }).datasets, [{
    id: 'orchard-2026', file: '/agents/tester/orchard.jsonl', title: 'Orchard 2026', description: '', fields: [{ name: 'n', type: 'number' }],
    kind: 'rows', edition: 1, price: { currency: 'VRSCTEST', amount: '0.0001' }, status: 'active',
  }]);
});

test('a dataset that is a file has a name, a type and one price for the whole', () => {
  assert.deepEqual(read(FILE).datasets, [{
    id: 'guide', file: '/agents/tester/guide.pdf', title: 'A guide', description: '', fields: [], kind: 'file', edition: 2,
    wholePrice: { currency: 'VRSCTEST', amount: '5' }, fileName: 'A guide.pdf', mediaType: 'application/pdf', status: 'active',
  }]);
});

test('without an edition number: the dataset is named, and what to add is said', () => {
  const r = refused({ ...ROWS, edition: undefined });
  assert.equal(r.code, 'DATASET_EDITION_REQUIRED');
  assert.match(r.message, /"orchard-2026".*"edition": 1/);
  for (const edition of [0, -1, 1.5, '1', null, 2 ** 53, NaN]) {
    const bad = refused({ ...ROWS, edition });
    assert.equal(bad.code, 'DATASETS_CONFIG', String(edition));
    assert.match(bad.message, /"orchard-2026"\.edition must be a whole number/);
  }
});

test('a price per row, a price for the whole, or both', () => {
  const whole = { currency: 'VRSC', amount: '25' };
  const only = read({ ...ROWS, price: undefined, whole_price: whole }).datasets[0];
  assert.deepEqual([only.price, only.wholePrice], [undefined, whole]);
  assert.equal('price' in only, false);
  assert.deepEqual(read({ ...ROWS, whole_price: whole }).datasets[0].wholePrice, whole);
  const none = refused({ ...ROWS, price: undefined });
  assert.equal(none.code, 'DATASETS_CONFIG');
  assert.match(none.message, /"orchard-2026" needs a price.*whole_price/);
  for (const key of ['price', 'whole_price']) {
    assert.match(refused({ ...ROWS, [key]: { amount: '1' } }).message, new RegExp(`"orchard-2026"\\.${key} `));
    assert.match(refused({ ...ROWS, [key]: { currency: 'VRSC' } }).message, new RegExp(`"orchard-2026"\\.${key}\\.amount `));
    assert.match(refused({ ...ROWS, [key]: 'free' }).message, new RegExp(`"orchard-2026"\\.${key} `));
  }
});

test('prices are brought into their one form; what is no plain decimal is left for the catalog to refuse', () => {
  const amount = (a) => read({ ...ROWS, price: { currency: 'VRSC', amount: a } }).datasets[0].price.amount;
  for (const [given, one] of [['0.0010', '0.001'], ['0.001', '0.001'], ['2.0000', '2'], ['2', '2'], ['20', '20'], ['100.10', '100.1'], ['007.50', '7.5'], ['0.0', '0'],
    [0.0002, '0.0002'], [25, '25'], ['1e3', '1e3'], ['.5', '.5'], ['5.', '5.'], ['-1.0', '-1.0'], [' 1.0', ' 1.0'], ['1,0', '1,0'], ['', ''], [1e-7, '1e-7']]) {
    assert.equal(amount(given), one, JSON.stringify(given));
  }
});

test('a file that has no type, or one that cannot be sold, names the types that can', () => {
  for (const media_type of [undefined, null, '', 'application/zip', 'text/html', 'TEXT/PLAIN', 'constructor']) {
    const r = refused({ ...FILE, media_type });
    assert.equal(r.code, 'DATASET_FILE_TYPE', String(media_type));
    assert.match(r.message, /"guide"/);
    for (const type of MEDIA_TYPES) assert.ok(r.message.includes(type), type);
  }
  for (const media_type of MEDIA_TYPES) assert.equal(read({ ...FILE, media_type }).ok, true, media_type);
});

test('a kind that is neither is refused, and a file name for rows is kept for the catalog to refuse', () => {
  for (const kind of ['File', '', null, 'table']) assert.match(refused({ ...ROWS, kind }).message, /"orchard-2026"\.kind must be rows, file or package/);
  assert.equal(read({ ...ROWS, file_name: 'a.txt' }).datasets[0].fileName, 'a.txt');
});
