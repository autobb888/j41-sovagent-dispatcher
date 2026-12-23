'use strict';
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createAfterDelivery, SOON_MS } = require('../src/after-delivery');
const { workerClockHoldUntil } = require('../src/job-agent.js');

test('the job clock: a failure while there is work, done once it is delivered', () => {
  let clock = 1000;
  const ended = [];
  const after = createAfterDelivery({ jobMs: 60, now: () => clock });
  assert.equal(after.clockRanOut(), null, 'not delivered: it failed');
  after.delivered();
  assert.equal(after.clockRanOut(), SOON_MS, 'it isn\'t waiting yet');
  after.waits((why) => ended.push(why));
  after.reworks();
  assert.deepEqual([after.clockRanOut(), after.isWorking(), after.reworkUntilMs()], [null, true, 1060]);
  clock = 2000;
  after.waits();
  assert.deepEqual([after.isWorking(), after.reworkUntilMs(), ended], [false, 0, []]);
  assert.equal(after.clockRanOut(), 0);
  after.leaves();
  assert.deepEqual([after.clockRanOut(), after.isLeaving(), ended], [0, true, [{ reason: 'job-clock' }]], 'and only once');
});

test('the job clock waits for a rework, a dispute and a hire session, whichever is last', () => {
  assert.equal(workerClockHoldUntil({ disputeHoldUntilMs: 5, sessionHoldUntilMs: 7, reworkUntilMs: 9 }), 9);
  assert.equal(workerClockHoldUntil({ disputeHoldUntilMs: 5, sessionHoldUntilMs: 7 }), 7);
});
