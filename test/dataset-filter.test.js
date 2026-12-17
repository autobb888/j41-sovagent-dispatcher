'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DATASET_ID_RE } = require('../src/dataset-filter');

// 2B final fix wave (M3): `-` alone is the contract text's "no dataset" (Dataset:-): never a dataset id. The same rule as
// Junction41's DATASET_ID_RE (src/marketplace/dataset-terms.ts) and the catalog's (both validators: vector id_dash_alone).
test('a dataset id is 1 to 48 of a-z, 0-9 and -, and never `-` alone', () => {
  for (const ok of ['a', '--', '-a', 'a-', 'orchard-2026', '0', 'x'.repeat(48)]) assert.equal(DATASET_ID_RE.test(ok), true, ok);
  for (const no of ['-', '', 'A', 'a b', 'a\n', '-\n', 'x'.repeat(49)]) assert.equal(DATASET_ID_RE.test(no), false, JSON.stringify(no));
});
