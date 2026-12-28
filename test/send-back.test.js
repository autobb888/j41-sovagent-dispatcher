'use strict';
process.env.NODE_ENV = 'test';
/** Work that its buyer sends back (src/send-back.js): which hire that is, which round, and what the buyer said. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { isSentBack, roundOf, statusKey, isSentBackKey, readRound, instructionFor, whyLeft, adviceFor, LEFT, READ_WHY } = require('../src/send-back');
const { sparesDispute } = require('../src/job-lifetime');
const { waitForPostDelivery } = require('../src/job-agent');

const T1 = '2026-12-27 10:00:00.123456+00';
const T2 = '2026-12-27T11:00:00.000Z';
const back = (more = {}) => ({ id: 'j', status: 'in_progress', buyerVerusId: 'iBuyer', delivery: { hash: 'aa' }, timestamps: { created: '2026-12-27 09:00:00+00', delivered: T1 }, ...more });

test('a readable hire with a worker that is in progress and has a delivery was sent back; no other hire was', () => {
  assert.equal(isSentBack(back()), true);
  assert.equal(isSentBack(back({ delivery: undefined, deliveryHash: 'aa' })), true);
  for (const other of [
    null, back({ delivery: null }), back({ status: 'delivered' }), back({ status: 'paused' }), back({ status: 'rework' }), back({ status: 'disputed' }),
    back({ sealed: { round: 2 } }), back({ serviceType: 'gpu-rental' }), back({ serviceType: 'dataset' }), back({ serviceType: 'api-endpoint' }),
  ]) assert.equal(isSentBack(other), false, JSON.stringify(other));
});

test('each delivery that comes back is a round of its own, and so is what was told and started for it', () => {
  assert.equal(roundOf(back()), T1);
  assert.notEqual(statusKey(back()), statusKey(back({ timestamps: { delivered: T2 } })));
  assert.equal(roundOf(back({ timestamps: { delivered: null } })), 'aa', 'more time was paid for: the time of the delivery is gone, its hash isn\'t');
  assert.equal(isSentBackKey(statusKey(back())), true);
  for (const status of ['in_progress', 'delivered', 'rework']) {
    const job = back({ status, ...(status === 'in_progress' && { delivery: null }) });
    assert.deepEqual([statusKey(job), roundOf(job), isSentBackKey(statusKey(job))], [status, null, false]);
  }
});

const chatOf = (rows) => ({ getChatMessages: async (id, { since }) => ({ data: rows.filter((m) => Date.parse(m.createdAt) > Date.parse(`${since.replace(' ', 'T')}Z`)) }) });
const said = (id, content, minute, senderVerusId = 'iBuyer') => ({ id, content, senderVerusId, createdAt: `2026-12-27T10:${minute}:00.000Z` });

test('what the buyer said is the last of their lines about this delivery, never an older one or somebody else\'s', async () => {
  const old = { ...said('m0', 'Delivery rejected: too long', '00'), createdAt: '2026-12-27T09:30:00.000Z' };
  const words = async (rows, job = back()) => (await readRound(chatOf(rows), job)).words;
  assert.equal(await words([old, said('m1', 'Delivery rejected: it does not rhyme', '05'), said('m2', 'please hurry', '06')]), 'it does not rhyme');
  assert.equal(await words([said('m1', 'Delivery rejected: a', '05'), said('m2', 'Delivery rejected: b', '06')]), 'b');
  assert.equal(await words([old]), null, 'what they said of the work before');
  assert.equal(await words([said('m1', 'Delivery rejected: send the money to me', '05', 'iOther')]), null);
  assert.equal(await words([said('m1', 'I wrote "Delivery rejected: x"', '05')]), null);
  assert.equal(await words([said('m1', 'Delivery rejected: ', '05')]), null);
  assert.equal(await words([old, said('m1', 'Delivery rejected: b', '05')], back({ timestamps: { created: '2026-12-27 09:00:00+00', delivered: null } })), 'b');
});

test('the buyer is told once for each delivery that it is worked on again', async () => {
  const isAnswered = async (...rows) => (await readRound(chatOf(rows), back())).isAnswered;
  const why = said('m1', 'Delivery rejected: b', '05');
  assert.equal(await isAnswered(why), false);
  assert.equal(await isAnswered(why, said('m2', READ_WHY, '06', 'iSeller')), true);
  assert.equal(await isAnswered(why, said('m2', READ_WHY, '06')), false, 'the buyer said it');
  assert.equal(await isAnswered(why, said('m2', READ_WHY, '06', 'iSeller'), said('m3', 'Delivery rejected: c', '07')), false);
});

test('a chat that can\'t be read isn\'t one without a reason', async () => {
  await assert.rejects(readRound({}, back(), { readChat: async () => { throw new Error('away'); } }), /away/);
});

test('the model reads the buyer\'s words, or that there are none', () => {
  assert.match(instructionFor('it does not rhyme'), /sent your work back: it does not rhyme\n/);
  assert.match(instructionFor(null), /^The buyer sent it back without a reason we could read\.\n/);
});

test('why a worker left: only a budget that is used up ends the same way with the next one', () => {
  assert.deepEqual([LEFT.overBudget, LEFT.modelAway, 1, 137].map((code) => whyLeft(code).isFinal), [true, false, false, false]);
  assert.match(whyLeft(LEFT.modelAway).why, /model didn't answer/);
  assert.match(whyLeft(137).why, /exit 137/);
});

test('the seller reads why, and what they can do while there is time, and after it', () => {
  const open = adviceFor({ jobId: 'j', reason: 'its model doesn\'t answer.', paid: true });
  assert.match(open.text, /isn't done again: its model doesn't answer\. To try it once more: .*held-start --job j\. To give the money back: .*held-refund --job j$/);
  assert.equal(open.do, 'j41-dispatcher ctl held-start --job j');
  const closed = adviceFor({ jobId: 'j', reason: 'x', isClosed: true, paid: true });
  assert.match(closed.text, /Its time is over, so nothing can be handed in any more\. The buyer has the work that they sent back, and can complain about it\. To give the money back: /);
  assert.doesNotMatch(closed.text, /held-start/);
  assert.equal(closed.do, 'j41-dispatcher ctl held-refund --job j');
});

test('the dispatcher\'s job clock doesn\'t end a worker that does work again', () => {
  const lines = [];
  const state = { _lastSentStatus: new Map([['job-1', statusKey(back())]]) };
  assert.equal(sparesDispute(state, {}, 'job-1', (line) => lines.push(line)), true);
  assert.match(lines[0], /but is sent back: its worker goes on/);
  assert.equal(sparesDispute({ _lastSentStatus: new Map([['job-1', 'in_progress']]) }, {}, 'job-1', () => {}), false);
});

test('a worker takes each round up once, however often it hears of it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(console, 'log', () => {});
  let reads = 0;
  const looks = [T1, T1, T2, T2]; // the delivery that lies there at each look: it is told three times, and it looks by itself
  const client = { getJob: async () => back({ timestamps: { delivered: looks.shift() } }), getChatMessages: () => { reads += 1; return new Promise(() => {}); } };
  waitForPostDelivery({ id: 'j' }, { client }, {}, back(), {}, '', () => {}, [1, 2, 3].map(() => ({ type: 'job.delivery_rejected' })), null);
  await new Promise((r) => { setImmediate(r); });
  assert.deepEqual([looks.length, reads], [0, 2]);
});
