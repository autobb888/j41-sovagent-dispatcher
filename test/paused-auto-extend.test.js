'use strict';
// Payment integrity task 3.1: the dispatcher's automatic free extension on job.paused must
// not try to resume a job the platform parked on a payment hold (pauseReason
// 'PAYMENT_NOT_MINED'). Only the payment being mined releases that hold.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { shouldAutoExtendPaused } = require('../src/reactivation-poll.js');

const free = { reactivationFee: 0 };

test('an idle auto-pause on a free-lifecycle job auto-extends', () => {
  assert.strictEqual(shouldAutoExtendPaused({ auto: true, reason: 'idle_timeout', pauseReason: null }, free), true);
  assert.strictEqual(shouldAutoExtendPaused({ auto: true }, free), true);
});
test('skips when the event carries pauseReason PAYMENT_NOT_MINED', () => {
  assert.strictEqual(shouldAutoExtendPaused({ auto: true, pauseReason: 'PAYMENT_NOT_MINED' }, free), false);
});
test('skips when the paused job carries pauseReason PAYMENT_NOT_MINED', () => {
  assert.strictEqual(shouldAutoExtendPaused({ auto: true }, free, { pauseReason: 'PAYMENT_NOT_MINED' }), false);
});
test('keeps the existing gates: auto only, free lifecycle only', () => {
  assert.strictEqual(shouldAutoExtendPaused({ auto: false }, free), false);
  assert.strictEqual(shouldAutoExtendPaused({ auto: true }, { reactivationFee: 1 }), false);
  assert.strictEqual(shouldAutoExtendPaused(null, free), false);
});
test('wiring: the job.paused handler gates requestExtension on shouldAutoExtendPaused', () => {
  const src = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
  const s = src.indexOf("case 'job.paused':");
  const block = src.slice(s, src.indexOf("case 'job.delivered':", s));
  assert.match(block, /if \(shouldAutoExtendPaused\(data, pauseInfo, data\?\.job\)\)/);
  assert.doesNotMatch(block, /data\?\.auto && pauseInfo\.reactivationFee === 0/);
});
