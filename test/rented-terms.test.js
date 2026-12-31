'use strict';
/** What a buyer reads before they rent a computer or hire a model: what holds for these, and none of the lines that are about work (src/door/terms.js, src/terms-shown.js). */
const test = require('node:test');
const assert = require('node:assert/strict');
const { termsOf } = require('../src/door/terms');
const { readBefore } = require('../src/terms-shown');

const computer = { serviceType: 'gpu-rental' };
const model = { serviceType: 'api-endpoint' };
const said = (listing) => termsOf(listing).lines.join('\n');

test('a computer can be complained about as long as the rented time runs, and nothing is sent back', () => {
  const { complainMinutes, rework, redoHours, refundHours, feeComesBack } = termsOf(computer);
  assert.deepEqual([complainMinutes, rework, redoHours, refundHours, feeComesBack], [null, null, null, 72, 'never']);
  assert.match(said(computer), /You can complain as long as the rented time runs\. \(Junction41's rule\)/);
  assert.doesNotMatch(said(computer), /send the work back|after a delivery/);
});

test('a model is paid by use: there is no delivery to look at, and nothing is sent back', () => {
  const { complainMinutes, rework } = termsOf(model);
  assert.deepEqual([complainMinutes, rework], [null, null]);
  assert.doesNotMatch(said(model), /complain up to|send the work back|after a delivery/);
  assert.match(said(model), /^Money back: the seller promises none[\s\S]*A refund is paid within 72 hours[\s\S]*Junction41's fee doesn't come back\.$/);
});

test('what the seller of one says about money back stands apart as ever, and their longer time for a refund in its line', () => {
  for (const listing of [computer, model]) {
    const { lines, sellerSays, refundHours } = termsOf({ ...listing, sessionParams: { resolutionWindow: 60 * 96, refundPolicy: { policy: 'half', percent: 50 } } });
    assert.deepEqual([sellerSays, refundHours], ['half, 50%', 96]);
    assert.ok(!lines.some((line) => line.startsWith('Money back')), lines.join('\n'));
    assert.ok(lines.includes('A refund is paid within 4 days.') || lines.includes('A refund is paid within 96 hours.'), lines.join('\n'));
  }
});

test('the command shows the same lines, and a program gets the same numbers', () => {
  const { lines, terms } = readBefore({ service: computer, facts: null, warning: null });
  assert.ok(lines.some((line) => /as long as the rented time runs/.test(line)), lines.join('\n'));
  assert.deepEqual([terms.rework, terms.complainMinutes], [null, null]);
});

test('work is as it was', () => {
  const { complainMinutes, rework } = termsOf({ serviceType: 'agent' });
  assert.deepEqual([complainMinutes, rework], [24 * 60, 3]);
  assert.deepEqual(termsOf({}).lines, termsOf({ serviceType: 'agent' }).lines);
});
