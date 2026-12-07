'use strict';
// Final review lane C M7: one rule per refusal, whichever spelling the backend sends.
const test = require('node:test');
const assert = require('node:assert/strict');
const { definiteRefusal, refusedForGood } = require('../src/money-outcome');

const failed = (statusCode, code) => ({ ok: false, error: Object.assign(new Error(code), { statusCode, code }) });

test('M7: TXID_REUSED (refund-txid) is definite, like TXID_ALREADY_USED (pay routes)', () => {
  assert.equal(definiteRefusal('TXID_ALREADY_USED'), true);
  assert.equal(definiteRefusal('TXID_REUSED'), true);
  assert.equal(refusedForGood(failed(409, 'TXID_REUSED')), true);
});

test('M7: INVALID_STATE and INVALID_STATUS are both status races, judged by the platform state', () => {
  assert.equal(definiteRefusal('INVALID_STATE'), false);
  assert.equal(definiteRefusal('INVALID_STATUS'), false);
  // Both are refusals the record path stops on (a 400), and neither is cleared without a state check.
  assert.equal(refusedForGood(failed(400, 'INVALID_STATE')), refusedForGood(failed(400, 'INVALID_STATUS')));
});
