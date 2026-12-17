'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { publicOrchardCard } = require('../src/orchard-dataset');

const doc = JSON.parse(fs.readFileSync(path.join(__dirname, '../templates/orchard-apples.json'), 'utf8'));

test('the public card is only the hire steps, even if the file still has rows', () => {
  const out = publicOrchardCard();
  const blob = JSON.stringify(out);
  assert.match(out.hire, /j41-dispatcher hire/);
  assert.match(out.hire, /pippinapples\.agentplatform@/);
  assert.match(out.hire, /--color/);
  assert.equal(out.hire.includes('--description'), false);
  assert.equal(blob.includes('"<filter>"'), false);
  assert.equal(out.items, undefined);
  assert.equal(out.query, undefined);
  assert.equal(blob.includes('Red Delicious'), false);
  assert.equal(blob.includes(doc.items[0].kind), false);
});

test('the card of a retired dataset says so, and names no command to buy it', () => {
  const { publicDatasetCard } = require('../src/orchard-dataset');
  const card = publicDatasetCard({ seller: 'iSeller', record: { datasetId: 'apples', status: 'retired', pricing: { currency: 'VRSCTEST', amount: '0.001' } } });
  assert.deepEqual([card.dataset, card.hire, card.note], ['apples', undefined, 'This dataset is retired: it is not for sale.']);
});
