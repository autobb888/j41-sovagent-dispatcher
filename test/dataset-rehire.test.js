'use strict';
// A second dataset question is a new hire at that question's price.
// Nothing in the quote accepts a leftover row count.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { quoteDataset, assertDatasetHireAmount } = require('../src/dataset-price');

test('a second question is priced from the second quote only', () => {
  const first = quoteDataset({ matchCount: 2, unitPrice: '0.0001' });
  const second = quoteDataset({ matchCount: 5, unitPrice: '0.0001' });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(assertDatasetHireAmount({ amount: second.amount, quote: second }).ok, true);
  assert.equal(assertDatasetHireAmount({ amount: first.amount, quote: second }).code, 'DATASET_PRICE');
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'dataset-price.js'), 'utf8');
  assert.equal(src.includes('leftover'), false);
  assert.equal(src.includes('remainingRows'), false);
  assert.match(quoteDataset.toString(), /matchCount/);
  assert.equal(/remainder|unused/.test(quoteDataset.toString()), false);
  assert.equal(/remainder|unused/.test(assertDatasetHireAmount.toString()), false);
});

// Stage 2A Task 8: a second question on a catalog dataset is a new hire with its own terms, hash and quote.
test('a second v2 question on the same dataset: its own terms hash, its own quote, priced from that quote only', async () => {
  const { datasetTermsV2 } = require('../src/dataset-terms');
  const { fetchDatasetQuote } = require('../src/dataset-quote');
  const seller = 'iGo1denSe11erAAAAAAAAAAAAAAAAAAAA';
  const first = datasetTermsV2({ dataset: 'orchard-2026', where: [{ field: 'color', op: 'eq', value: 'red' }] });
  const second = datasetTermsV2({ dataset: 'orchard-2026', where: [{ field: 'color', op: 'eq', value: 'green' }] });
  assert.notEqual(first.hash, second.hash);
  const counts = new Map([[first.canonical, 2], [second.canonical, 5]]);
  const quoteOf = (built) => fetchDatasetQuote({
    origin: 'https://seller.example', seller, datasetId: 'orchard-2026', terms: { canonical: built.canonical },
    fetchImpl: async (url) => {
      const canonical = Buffer.from(new URL(String(url)).searchParams.get('terms'), 'base64url').toString('utf8');
      const n = counts.get(canonical);
      const q = quoteDataset({ matchCount: n, unitPrice: '0.0001' });
      return { ok: true, status: 200, json: async () => ({ quote: true, dataset: 'orchard-2026', currency: 'VRSCTEST', matchCount: n, unitPrice: q.unitPrice, units: n, amount: q.amount }) };
    },
  });
  const q1 = await quoteOf(first);
  const q2 = await quoteOf(second);
  assert.equal(q1.ok && q2.ok, true);
  assert.equal(assertDatasetHireAmount({ amount: q2.quote.amount, quote: q2.quote }).ok, true);
  assert.equal(assertDatasetHireAmount({ amount: q1.quote.amount, quote: q2.quote }).code, 'DATASET_PRICE');
});
