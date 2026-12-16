'use strict';
/**
 * Stage 2A Task 7 fix round 1 (I3, M1): the dispatcher's v2 terms check agrees with Junction41's, pinned by the
 * backend's own goldens, byte for byte. Every accepted case gives the same canonical text and hash; every refused case
 * the same code.
 *
 * These are the goldens from before the sale of sealed files (stage 3): the v2 terms that this program still posts,
 * with no edition. dataset-terms-goldens.json has the terms of such a sale (test/sovdata-hashes.test.js), and refuses
 * these. The v1 terms are the same in both.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { checkV2Terms } = require('../src/dataset-filter');

const FIXTURE = path.join(__dirname, 'fixtures', 'dataset-terms-goldens-before-sales.json');
const FIXTURE_SHA256 = '42482d99f7dd47d83aceefecaa888c21d60d2f7fc247fb205f268fb44b96f13c';
const bytes = fs.readFileSync(FIXTURE);
const goldens = JSON.parse(bytes.toString('utf8'));

test('the fixture is the backend\'s, byte for byte', () => {
  assert.equal(crypto.createHash('sha256').update(bytes).digest('hex'), FIXTURE_SHA256);
  assert.ok(goldens.v2.length >= 10 && goldens.v2Refused.length >= 35);
});

test('the v1 terms are the same in the newer goldens', () => {
  const newer = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'dataset-terms-goldens.json'), 'utf8'));
  assert.equal(newer.v1.length, 5);
  assert.deepEqual(newer.v1, goldens.v1);
});

test('every accepted v2 case: accepted, with the backend\'s canonical text and hash', () => {
  for (const c of goldens.v2) {
    const r = checkV2Terms(c.input, goldens.records[c.record]);
    assert.equal(r.ok, true, `${c.name}: ${r.message}`);
    assert.equal(r.canonical, c.canonical, c.name);
    assert.equal(r.hash, c.hash, c.name);
    assert.equal(crypto.createHash('sha256').update(Buffer.from(r.canonical, 'utf8')).digest('hex'), c.hash, c.name);
  }
});

test('every refused v2 case: refused with the backend\'s code', () => {
  for (const c of goldens.v2Refused) {
    const r = checkV2Terms(c.input, goldens.records[c.record]);
    assert.equal(r.ok, false, `${c.name} was accepted`);
    assert.equal(r.code, c.code, c.name);
  }
});

test('as the backend: a present q that is not "" must be a string (q: null is refused); "" is no question', () => {
  const record = goldens.records['orchard-2026'];
  for (const q of [null, 0, false, [], {}]) {
    const r = checkV2Terms({ v: 2, dataset: 'orchard-2026', where: [], q }, record);
    assert.equal(r.ok, false, JSON.stringify(q));
    assert.equal(r.code, 'VALIDATION_ERROR', JSON.stringify(q));
  }
  const empty = checkV2Terms({ v: 2, dataset: 'orchard-2026', where: [], q: '' }, record);
  assert.equal(empty.ok, true, empty.message);
  assert.equal(empty.canonical, '{"dataset":"orchard-2026","v":2,"where":[]}');
});

test('as the backend: canonical terms over 8,192 bytes are refused; 8,192 is accepted', () => {
  const record = { datasetId: 'big', fields: [{ name: 'variety', type: 'string' }] };
  const termsOf = (values) => ({ v: 2, dataset: 'big', where: [{ field: 'variety', op: 'in', value: values }] });
  const sizeOf = (values) => {
    const r = checkV2Terms(termsOf(values), record);
    return r.ok ? Buffer.byteLength(r.canonical, 'utf8') : null;
  };
  // 32 values; grow the last one until the canonical form is exactly 8,192 bytes, then one more.
  const base = Array.from({ length: 31 }, (_, i) => `${String(i).padStart(2, '0')}${'v'.repeat(254)}`);
  const probe = sizeOf([...base, 'x']);
  assert.ok(probe !== null && probe < 8192, `probe ${probe}`);
  const exact = [...base, 'x'.repeat(1 + 8192 - probe)];
  assert.ok([...exact[31]].length <= 256, 'the last value stays within 256 code points');
  const at = checkV2Terms(termsOf(exact), record);
  assert.equal(at.ok, true, at.message);
  assert.equal(Buffer.byteLength(at.canonical, 'utf8'), 8192);
  const over = checkV2Terms(termsOf([...base, 'x'.repeat(2 + 8192 - probe)]), record);
  assert.equal(over.ok, false);
  assert.equal(over.code, 'VALIDATION_ERROR');
  assert.match(over.message, /too large/);
});
