'use strict';
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { reworkAwaitingPayment, isReworkPaid } = require('../src/rework-payment');

// WS5: a priced rework is paid before it starts.

test('a rework_accepted webhook with awaitingPayment holds the start', () => {
  assert.equal(reworkAwaitingPayment({ jobId: 'j', awaitingPayment: true, extensionId: 'e', reworkCost: 2 }), true);
  assert.equal(reworkAwaitingPayment({ jobId: 'j' }), false); // free rework: start as today
});

test('a polled rework job with an open invoice holds the start; none or paid does not', () => {
  assert.equal(reworkAwaitingPayment({ status: 'rework', reworkInvoice: { extensionId: 'e', amount: 2, fee: 0.1, status: 'approved' } }), true);
  assert.equal(reworkAwaitingPayment({ status: 'rework', reworkInvoice: { status: 'unpaid' } }), true);
  assert.equal(reworkAwaitingPayment({ status: 'rework', reworkInvoice: null }), false);
  assert.equal(reworkAwaitingPayment({ status: 'rework', reworkInvoice: { status: 'paid' } }), false);
  assert.equal(reworkAwaitingPayment(null), false);
});

test('only job.extension_paid with kind rework starts the rework', () => {
  assert.equal(isReworkPaid({ extensionId: 'e', kind: 'rework' }), true);
  assert.equal(isReworkPaid({ extensionId: 'e', kind: 'extension' }), false);
  assert.equal(isReworkPaid({ extensionId: 'e' }), false);
});

test('cli wiring: webhook, poll and extension_paid all go through the rework-payment gate', () => {
  const cli = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
  const hook = cli.split("case 'job.dispute.rework_accepted': {")[1].split('case ')[0];
  assert.match(hook, /if \(reworkAwaitingPayment\(data\)\)/);
  assert.ok(hook.indexOf('reworkAwaitingPayment(data)') < hook.indexOf('sendToJobAgent('));
  const poll = cli.split("} else if (currentJob.status === 'rework') {")[1].split('} else if')[0];
  assert.match(poll, /if \(reworkAwaitingPayment\(currentJob\)\)/);
  assert.ok(poll.indexOf('reworkAwaitingPayment(currentJob)') < poll.indexOf('sendToJobAgent('));
  const paid = cli.split("case 'job.extension_paid': {")[1].split("case 'job.extension_rejected'")[0];
  assert.match(paid, /isReworkPaid\(data\)/);
  assert.match(paid, /type: 'dispute.rework_accepted'/);
  assert.match(paid, /state\._lastSentStatus\.get\(jobId\) !== 'rework'/);
});
