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

// ── pinned by the backend's goldens, copied byte for byte (sovdata-hashes.test.js holds their hash) ─────────────
const goldens = require('./fixtures/dataset-terms-goldens.json');
const { hireTerms } = require('../src/dataset-terms');

test('v1 bytes and hashes are unchanged (the v1 goldens)', () => {
  assert.equal(goldens.v1.length, 5);
  for (const c of goldens.v1) {
    assert.equal(datasetTermsCanonical(c.input), c.canonical, c.name);
    assert.equal(datasetTermsHash(c.input), c.hash, c.name);
  }
});

test('the hire line goldens: the hash of the terms rides in DataFilter, the line is otherwise the platform\'s', () => {
  assert.equal(goldens.hireLines.length, 2);
  for (const c of goldens.hireLines) {
    if (!('v' in c.datasetTerms)) {
      const t = hireTerms(c.datasetTerms);
      assert.deepEqual([t.hash, t.posted], [c.termsHash, c.datasetTerms], c.name);
    }
    const base = c.line.replace(`DataFilter:${c.termsHash}|`, '');
    assert.notEqual(base, c.line);
    assert.equal(jobLineWithDataFilter(base, c.termsHash), c.line, c.name);
  }
});
