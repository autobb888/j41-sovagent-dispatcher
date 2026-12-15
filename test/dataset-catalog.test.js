'use strict';
/**
 * Stage 2A Task 2: the SovData catalog validator. The vectors are shared with the backend (its
 * src/marketplace/dataset-catalog.ts), byte for byte: both sides give each vector the same verdict.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { validateCatalog, buildCatalog } = require('../src/dataset-catalog.js');

const raw = fs.readFileSync(path.join(__dirname, 'fixtures', 'dataset-catalog-vectors.json'));
const V = JSON.parse(raw.toString('utf8'));

test('the catalog vectors are the ones the backend pins', () => {
  assert.equal(crypto.createHash('sha256').update(raw).digest('hex'), 'c2393eac93db053a8fa2078829cd59ab44b935e9828e8c202c6e54931e34d2c7');
});

for (const v of V) {
  test(`vector ${v.name}`, () => {
    const r = validateCatalog(Buffer.from(v.bytesB64, 'base64'));
    assert.equal(r.ok, v.expect.ok);
    if (v.expect.ok) {
      assert.equal(r.hash, v.expect.hash);
      assert.equal(r.datasets.length, v.expect.count);
    } else {
      assert.equal(r.code, v.expect.code);
      assert.equal(typeof r.detail, 'string');
    }
  });
}

const sample = (id) => ({
  datasetId: id,
  title: 'T',
  description: 'D',
  rows: 3,
  bytes: 30,
  fields: [{ name: 'c', type: 'enum', values: ['a', 'b'] }, { name: 'n', type: 'number' }],
  pricing: { currency: 'VRSC', amount: '0.0005' },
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

test('buildCatalog writes a fixed key order whatever the input order', () => {
  const shuffled = { status: 'active', pricing: { amount: '0.0005', currency: 'VRSC' }, fields: [{ type: 'number', name: 'n' }], bytes: 30, rows: 3, description: 'D', title: 'T', datasetId: 'alpha' };
  const { bytes } = buildCatalog([shuffled]);
  assert.equal(bytes.toString('utf8'),
    '{"v":1,"datasets":[{"datasetId":"alpha","title":"T","description":"D","rows":3,"bytes":30,"fields":[{"name":"n","type":"number"}],"pricing":{"currency":"VRSC","amount":"0.0005"},"status":"active"}]}');
});

test('buildCatalog throws on a dataset the validator refuses', () => {
  assert.throws(() => buildCatalog([{ ...sample('Alpha') }]), /BAD_RECORD/);
  assert.throws(() => buildCatalog([sample('a'), sample('a')]), /DUPLICATE_ID/);
});
