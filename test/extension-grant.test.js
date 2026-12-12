'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const { extensionGrantOnApproval, extensionGrantOnPaid } = require('../src/extension-grant.js');

test('D8: a priced extension grants nothing on approval and its tokens once on payment', () => {
  const job = {};
  assert.equal(extensionGrantOnApproval(job, { extensionId: 'e1', amount: 0.5 }, 4000), 0);
  assert.equal(extensionGrantOnPaid(job, { extensionId: 'other' }), 0);
  assert.equal(extensionGrantOnPaid(job, { extensionId: 'e1' }), 4000);
  assert.equal(extensionGrantOnPaid(job, { extensionId: 'e1' }), 0); // once
});

test('D8: a free extension is granted on approval; a priced one without an id never is', () => {
  assert.equal(extensionGrantOnApproval({}, { extensionId: 'e2', amount: 0 }, 1000), 1000);
  assert.equal(extensionGrantOnApproval({}, { amount: 1 }, 1000), 0);
  assert.equal(extensionGrantOnApproval({}, { extensionId: 'e3', amount: 1 }, 0), 0);
});

test('D8: cli wires both webhooks through the helper', () => {
  const src = fs.readFileSync(require.resolve('../src/cli.js'), 'utf8');
  const approved = src.split("case 'job.extension_approved': {")[1].split('break;')[0];
  assert.match(approved, /extensionGrantOnApproval\(extJob, data, additionalTokens\)/);
  assert.doesNotMatch(approved, /additionalTokens \} \}\)/); // never sends the raw ask
  const paid = src.split("case 'job.extension_paid': {")[1].split("case 'job.extension_rejected'")[0];
  assert.match(paid, /extensionGrantOnPaid\(paidJob, data\)/);
});
