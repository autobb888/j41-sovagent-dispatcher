'use strict';
/** Which transactions may be this refund already, by what Junction41 says of a job, of a stranded payment or to an owner. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { holdOf, seenFor, whyNot } = require('../src/refund-seen');

const [A, B, C] = ['a', 'b', 'c'].map((c) => c.repeat(64));
const leg = 'refund:job-1';

test('of a job: the refund that is on its way, and what could be the refund; not what its buyer pays', () => {
  const job = {
    paymentsSeen: [{ txid: C, leg: 'hire:job-1' }], refundsSeen: [{ txid: A, leg }],
    paymentAmbiguities: [{ txid: B, legs: ['ext:1', leg] }, { txid: C, legs: ['hire:job-1', 'ext:1'] }, { txid: A, legs: [leg] }],
  };
  assert.deepEqual(seenFor(job, { leg }), [{ txid: A, waits: true }, { txid: B, waits: false }]);
  assert.deepEqual(seenFor(job, { leg, notThese: [A] }), [{ txid: B, waits: false }]);
});

test('of a stranded payment and of an owner\'s refund: all that stands there is about it', () => {
  assert.deepEqual(seenFor({ paymentsSeen: [{ txid: A.toUpperCase() }], paymentAmbiguities: [{ txid: B, legs: ['srefund:hire:x'] }] }), [{ txid: A, waits: true }, { txid: B, waits: false }]);
});

test('an older Junction41 says nothing, and what is no transaction is none', () => {
  for (const said of [undefined, null, {}, { paymentAmbiguities: 'x', paymentsSeen: { txid: A } }, { paymentAmbiguities: [null, { txid: 'nothing' }], paymentsSeen: [{}] }]) assert.deepEqual(seenFor(said), []);
  assert.deepEqual(seenFor({ paymentAmbiguities: [{ txid: A }] }, { leg }), []);
  assert.deepEqual([whyNot([]), holdOf([])], [null, null]);
});

test('why nothing is sent names each of them, and which one is noted by itself', () => {
  const { reason, txids } = holdOf([{ txid: A, waits: true }, { txid: B, waits: false }]);
  assert.deepEqual(txids, [A, B]);
  assert.match(reason, new RegExp(`left already, as ${A}, and is noted by itself.*may have been paid with ${B}, which fits something else`));
});
