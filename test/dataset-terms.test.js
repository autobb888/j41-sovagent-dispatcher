'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {
  datasetTermsCanonical, datasetTermsHash, datasetDeliveryHash, jobLineWithDataFilter, descriptionCarriesFilter,
} = require('../src/dataset-terms');
const { mintDatasetToken, readDatasetToken } = require('../src/dataset-token');
const { jobPaymentReady } = require('../src/job-payment');

test('dataset terms hash is stable and the job line gains DataFilter only as an insert', () => {
  const a = datasetTermsHash({ color: 'red', taste: 'sweet' });
  const b = datasetTermsHash({ taste: 'sweet', color: 'red', kind: '', q: '' });
  assert.equal(a, b);
  assert.equal(a, '002e67c2b74bae7194e9843a7730e614bd16a8432d440713346691b1c64fa5bf');
  assert.equal(datasetTermsCanonical({ color: 'red', taste: 'sweet' }), '{"color":"red","taste":"sweet","v":1}');
  assert.equal(datasetTermsCanonical({ color: 'red', kind: '' }).includes('kind'), false);
  const line = 'J41-JOB|To:seller@|Desc:Dataset hire|Amt:0.0500 VRSCTEST|Pay:prepay|SovGuard:yes|Retain:none|Train:no|3rdParty:no|DelAttest:yes|Deadline:None|Ts:1|I request this job and agree to pay upfront before work begins.';
  const next = jobLineWithDataFilter(line, a);
  assert.equal(next.includes(`|DelAttest:yes|DataFilter:${a}|Deadline:None|Ts:1|`), true);
  assert.equal(datasetDeliveryHash({ datasetTerms: { hash: a, color: 'red' } }), a);
  assert.equal(descriptionCarriesFilter('color=red'), true);
  assert.equal(descriptionCarriesFilter('Dataset hire'), false);
});

test('a dataset job is paid only when payment.verified is true', () => {
  assert.equal(jobPaymentReady({ datasetTerms: { color: 'red' }, status: 'in_progress' }), false);
  assert.equal(jobPaymentReady({ datasetTerms: { color: 'red' }, payment: { status: 'confirmed' } }), false);
  assert.equal(jobPaymentReady({ datasetTerms: { color: 'red' }, payment: { verified: true } }), true);
  assert.equal(jobPaymentReady({ status: 'in_progress' }), true);
});

test('dataset token round-trips and rejects a tampered hash', () => {
  const secret = 'test-secret';
  const token = mintDatasetToken({
    buyer: 'iBuyer', jobId: 'job-1', hash: 'abc', exp: Date.now() + 1000, secret,
  });
  assert.equal(readDatasetToken(token, secret).jobId, 'job-1');
  assert.equal(readDatasetToken(token.slice(0, -2) + 'aa', secret), null);
});

// ── Stage 2A Task 8: v2 terms, built here, pinned by the backend's goldens (copied byte for byte) ─────────────
const goldens = require('./fixtures/dataset-terms-goldens-before-sales.json');
const crypto = require('node:crypto');
const { datasetTermsV2, hireTerms } = require('../src/dataset-terms');

test('v2 goldens match the backend\'s: the builder gives the same canonical bytes and hash for every v2 case', () => {
  assert.ok(goldens.v2.length >= 10);
  for (const c of goldens.v2) {
    const built = datasetTermsV2(c.input);
    assert.equal(built.canonical, c.canonical, c.name);
    assert.equal(built.hash, c.hash, c.name);
    assert.equal(crypto.createHash('sha256').update(Buffer.from(built.canonical, 'utf8')).digest('hex'), c.hash, c.name);
    // The posted terms are the canonical terms (q omitted when empty).
    assert.deepEqual(built.terms, JSON.parse(c.canonical), c.name);
  }
});

test('v2: q is omitted when empty or absent; key order of the input does not matter', () => {
  const a = datasetTermsV2({ dataset: 'orchard-2026', where: [{ value: 'green', op: 'eq', field: 'color' }], q: '' });
  const b = datasetTermsV2({ q: undefined, where: [{ field: 'color', op: 'eq', value: 'green' }], dataset: 'orchard-2026', v: 2 });
  assert.equal(a.canonical, '{"dataset":"orchard-2026","v":2,"where":[{"field":"color","op":"eq","value":"green"}]}');
  assert.equal(b.canonical, a.canonical);
  assert.equal(Object.prototype.hasOwnProperty.call(a.terms, 'q'), false);
});

test('v1 bytes and hashes are unchanged (the v1 goldens)', () => {
  for (const c of goldens.v1) {
    assert.equal(datasetTermsCanonical(c.input), c.canonical, c.name);
    assert.equal(datasetTermsHash(c.input), c.hash, c.name);
  }
});

test('the hire line goldens: v1 and v2 terms ride in DataFilter, the line is otherwise the platform\'s', () => {
  assert.equal(goldens.hireLines.length, 2);
  for (const c of goldens.hireLines) {
    const t = hireTerms(c.datasetTerms);
    assert.equal(t.hash, c.termsHash, c.name);
    assert.deepEqual(t.posted, c.datasetTerms, c.name);
    const base = c.line.replace(`DataFilter:${c.termsHash}|`, '');
    assert.notEqual(base, c.line);
    assert.equal(jobLineWithDataFilter(base, t.hash), c.line, c.name);
  }
  assert.equal(hireTerms({ color: 'red' }).version, 1);
  assert.equal(hireTerms({ v: 2, dataset: 'orchard-2026', where: [] }).version, 2);
});
