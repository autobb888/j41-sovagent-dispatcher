'use strict';
/**
 * The SovData catalog: the shared validator as this program runs it, and the catalog it builds. The vectors are the
 * SDK's (its test/fixtures/make-dataset-catalog-vectors.js writes them), byte for byte: the SDK, Junction41, the
 * dispatcher and the website give each vector the same verdict.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { validateCatalog, buildCatalog } = require('../src/dataset-catalog.js');

const raw = fs.readFileSync(path.join(__dirname, 'fixtures', 'dataset-catalog-vectors.json'));
const V = JSON.parse(raw.toString('utf8'));

test('the catalog vectors are the ones the other programs pin', () => {
  assert.equal(crypto.createHash('sha256').update(raw).digest('hex'), 'b80e93a3032dd29fa5abf0b9eb1eb41b5caa29334cf0f8fc0b89645633d9c8d0');
});

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const cat = (datasets) => JSON.stringify({ v: 1, datasets });
/** The bytes of a vector: literal, or built from its recipe and checked against its sha256. */
function bytesOf(v) {
  if (!v.gen) return Buffer.from(v.bytesB64, 'base64');
  const g = v.gen;
  let text;
  if (g.kind === 'datasets') text = cat(Array.from({ length: g.count }, (_, i) => ({ ...g.template, datasetId: `d-${i}` })));
  else if (g.kind === 'pad') {
    text = cat([g.template]);
    text += ' '.repeat(g.size - Buffer.byteLength(text));
  } else throw new Error(`unknown recipe ${g.kind}`);
  const buf = Buffer.from(text, 'utf8');
  assert.equal(sha(buf), v.sha256, `recipe ${v.name} builds the bytes the vector names`);
  return buf;
}

test('the vectors file is small (the big cases are recipes)', () => {
  assert.ok(raw.length < 300 * 1024);
});

for (const v of V) {
  test(`vector ${v.name}`, () => {
    const r = validateCatalog(bytesOf(v));
    assert.equal(r.ok, v.expect.ok);
    if (v.expect.ok) {
      assert.equal(r.hash, v.expect.hash);
      assert.equal(r.datasets.length, v.expect.count);
    } else {
      assert.equal(r.code, v.expect.code);
      assert.ok(r.detail.includes(v.expect.detail), r.detail);
    }
  });
}

const EDITION = { number: 3, date: '2026-12-16', sha256: 'a1'.repeat(32), rowsRoot: 'b2'.repeat(32) };
const sample = (id) => ({
  datasetId: id,
  title: 'T',
  description: 'D',
  kind: 'rows',
  rows: 3,
  bytes: 30,
  fields: [{ name: 'c', type: 'enum', values: ['a', 'b'] }, { name: 'n', type: 'number' }],
  pricing: { currency: 'VRSC', amount: '0.0005' },
  edition: EDITION,
  status: 'active',
});

test('buildCatalog output validates and hashes to sha256(bytes)', () => {
  const { bytes, hash } = buildCatalog([sample('alpha'), { ...sample('beta'), status: 'retired' }]);
  assert.ok(Buffer.isBuffer(bytes));
  assert.equal(hash, crypto.createHash('sha256').update(bytes).digest('hex'));
  const r = validateCatalog(bytes);
  assert.equal(r.ok, true);
  assert.equal(r.hash, hash);
  assert.equal(r.datasets.length, 2);
});

/** The same record with its keys, and those inside it, in the opposite order. */
const backwards = (o) => Object.fromEntries(Object.entries(o).reverse()
  .map(([k, v]) => [k, v && typeof v === 'object' && !Array.isArray(v) && k !== 'contractTerms' ? backwards(v) : v]));

test('buildCatalog writes a fixed key order whatever the input order', () => {
  const contractTerms = { modes: ['pass'], unit: 'query', termOptions: [{ days: 30, passPrice: '1' }], fairUse: { dailyUnits: 10 }, capacity: { maxContracts: 5, maxConcurrent: 2 } };
  const rows = { ...sample('alpha'), fields: [{ name: 'n', type: 'number' }], wholePrice: { currency: 'VRSC', amount: '2' }, edition: EDITION, contractTerms };
  const file = { ...sample('guide'), kind: 'file', rows: 0, fields: [], pricing: undefined, wholePrice: { currency: 'VRSC', amount: '2' }, edition: { ...EDITION, rowsRoot: undefined }, fileName: 'guide.pdf', mediaType: 'application/pdf' };
  const { bytes } = buildCatalog([backwards(rows), backwards(file)]);
  assert.equal(bytes.toString('utf8'), '{"v":1,"datasets":['
    + '{"datasetId":"alpha","title":"T","description":"D","kind":"rows","rows":3,"bytes":30,"fields":[{"name":"n","type":"number"}],'
    + '"pricing":{"currency":"VRSC","amount":"0.0005"},"wholePrice":{"currency":"VRSC","amount":"2"},'
    + `"edition":{"number":3,"date":"2026-12-16","sha256":"${EDITION.sha256}","rowsRoot":"${'b2'.repeat(32)}"},`
    + `"contractTerms":${JSON.stringify(contractTerms)},"status":"active"},`
    + '{"datasetId":"guide","title":"T","description":"D","kind":"file","rows":0,"bytes":30,"fields":[],"wholePrice":{"currency":"VRSC","amount":"2"},'
    + `"edition":{"number":3,"date":"2026-12-16","sha256":"${EDITION.sha256}"},"fileName":"guide.pdf","mediaType":"application/pdf","status":"active"}]}`);
});

test('buildCatalog throws on a dataset the validator refuses, and drops nothing that it would refuse', () => {
  assert.throws(() => buildCatalog([{ ...sample('Alpha') }]), /BAD_RECORD/);
  assert.throws(() => buildCatalog([sample('a'), sample('a')]), /DUPLICATE_ID/);
  assert.throws(() => buildCatalog([{ ...sample('a'), edition: undefined }]), /edition is not an object/);
  assert.throws(() => buildCatalog([{ ...sample('a'), colour: 'red' }]), /unknown key "colour"/);
  assert.throws(() => buildCatalog([{ ...sample('a'), edition: { ...EDITION, at: 1 } }]), /unknown key "at"/);
  assert.throws(() => buildCatalog([{ ...sample('a'), pricing: { currency: 'VRSC', amount: '1', per: 'row' } }]), /unknown key "per"/);
  for (const bad of [null, 'a', [], 7]) assert.throws(() => buildCatalog([bad]), /BAD_RECORD/);
  assert.throws(() => buildCatalog('all of them'), /BAD_RECORD/);
});
