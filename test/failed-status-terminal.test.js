'use strict';
// Payment integrity 3.0: the backend's new 'failed' job status (payment never landed) is
// terminal wherever 'cancelled' is. A failed job must never be crash-refunded (no payment
// landed) and must not accept chat.
const test = require('node:test');
const assert = require('node:assert/strict');
const { shouldRefundOrphan, FINISHED_STATUSES } = require('../src/refund');
const { JOB_CHAT_TERMINAL } = require('../src/buyer-job-chat');

test("'failed' is finished for crash-recovery refunds", () => {
  assert.ok(FINISHED_STATUSES.includes('failed'));
  assert.equal(shouldRefundOrphan({ status: 'failed' }), false);
});

test("'failed' is terminal for job chat", () => {
  assert.ok(JOB_CHAT_TERMINAL.includes('failed'));
});
