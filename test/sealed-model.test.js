'use strict';
/**
 * Calls of a model in a sealed hire, from the order to its end, at the seller's: the service of the sealed hires and the real door for calls. Junction41 is a stand-in that takes
 * only what the real one takes, and keeps all that it got.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-sealed-model-'));
os.homedir = () => process.env.HOME;
process.env.NODE_ENV = 'test';
process.env.J41_ALLOW_LOCAL_UPSTREAM = '1';

const assert = require('node:assert/strict');
const test = require('node:test');
const { createModelScene, LISTING, ONE } = require('./helpers/sealed-model-scene');
const { noAwardAndNoHelpers } = require('./helpers/no-award');

const COIN = 1e8;
const other = 'iOtherOtherOtherOtherOtherOtherOt1';

test('ordered, paid and called: the calls go to the seller\'s own door, and Junction41 hears of none', async (t) => {
  const s = await createModelScene(t);
  const hired = await s.hired({ note: 'I write a book about the sea.' });
  assert.equal(hired.job.status, 'in_progress', 'nothing is delivered: Junction41 would close the hire some time after that');
  const before = s.j41.seen.length;
  assert.deepEqual(await s.call(hired, { text: 'What do whales eat?' }), { status: 200, code: null, text: 'answer 1', left: '0.99995000' });
  assert.equal((await s.call(hired)).text, 'answer 2');
  assert.equal(s.j41.seen.length, before);
  assert.deepEqual([s.book(hired).spentSats, s.book(hired).sealed.paidSats, s.book(hired).used], [2 * ONE, COIN, { calls: 2, input: 6, output: 4 }]);
  assert.equal(hired.job.attached, 1);
  assert.equal(s.said(hired).stage, 'working');
  for (const text of [JSON.stringify(s.j41.seen), s.lines.join('\n'), JSON.stringify(s.events)]) for (const secret of ['book about the sea', 'whales', 'answer 1']) assert.ok(!text.includes(secret), `${secret} is readable`);
});

test('nobody calls it before the hire is paid, nor another buyer after it. A call that comes right after the payment has the program look', async (t) => {
  const s = await createModelScene(t);
  const hired = await s.taken();
  assert.deepEqual([(await s.call(hired)).code, s.model.asked], ['SESSION_NOT_OPEN', 0]);
  s.j41.pay(hired.job.id);
  await s.program.settled();
  assert.equal((await s.call(hired)).code, 'SESSION_NOT_OPEN');
  for (let i = 0; i < 100 && !s.book(hired)?.sealed.isOpen; i++) await new Promise((r) => { setTimeout(r, 10); });
  assert.equal((await s.call(hired)).status, 200, 'without a poll');
  assert.equal((await s.call(hired, { buyer: other })).code, 'SESSION_NOT_OPEN');
});

test('what was used and what was paid stand after a new start, also while Junction41 doesn\'t answer', async (t) => {
  const s = await createModelScene(t);
  const hired = await s.hired();
  await s.call(hired);
  await s.restart();
  s.door.get(s.id).getJob = async () => { throw new Error('nobody there'); };
  assert.equal((await s.call(hired)).left, '0.99990000');
  await s.program.poll();
  assert.deepEqual([s.book(hired).spentSats, s.book(hired).sealed.isOpen], [2 * ONE, true]);
});

test('more that the buyer pays is added once, also after a new start, and when the program was off as it was paid', async (t) => {
  const s = await createModelScene(t);
  const hired = await s.hired();
  await s.call(hired);
  await s.more(hired, 2);
  assert.equal(s.book(hired).sealed.paidSats, 3 * COIN);
  await s.restart();
  await s.program.poll();
  assert.equal(s.book(hired).sealed.paidSats, 3 * COIN);
  const row = await s.more(hired, 0.5, { isPaid: false });
  assert.equal(s.book(hired).sealed.paidSats, 3 * COIN, 'not before it is paid');
  await s.program.service.stop();
  s.paid(hired, row);
  await s.restart();
  await s.program.poll();
  await s.look(hired);
  assert.deepEqual([s.book(hired).sealed.paidSats, s.book(hired).spentSats], [3.5 * COIN, ONE]);
  row.status = 'cancelled'; // that payment died
  await s.look(hired);
  assert.equal(s.book(hired).sealed.paidSats, 3 * COIN);
});

test('at the end the calls are refused, and Junction41 gets the sums once', async (t) => {
  const s = await createModelScene(t);
  const hired = await s.hired();
  await s.call(hired);
  await s.call(hired);
  assert.equal(hired.job.usage, undefined);
  hired.job.status = 'completed';
  await s.look(hired);
  assert.deepEqual(hired.job.usage, { promptTokens: 6, completionTokens: 4, totalTokens: 10, llmCalls: 2 });
  assert.deepEqual([(await s.call(hired)).code, s.model.asked], ['SESSION_CLOSED', 2]);
  await s.look(hired);
  await s.restart();
  await s.look(hired);
  assert.equal(hired.job.usage.llmCalls, 2);
});

test('while a complaint is open nobody calls it. When both agree that it goes on it answers again, which is a delivery', async (t) => {
  const s = await createModelScene(t);
  const hired = await s.hired();
  await s.call(hired);
  await assert.rejects(s.complains(hired, { cost: 0.5 }), { code: 'HIRE_MODEL_NO_REWORK', message: /--action refund/ });
  hired.job.status = 'delivered'; // from here on the seller says it with another program
  await s.complains(hired, { cost: 0.5, isElsewhere: true });
  assert.deepEqual([hired.job.status, s.book(hired).sealed.isOpen], ['rework', false], 'it costs something, and isn\'t paid yet');
  s.j41.pay(hired.job.id);
  await s.look(hired);
  assert.equal(hired.job.status, 'delivered');
  assert.match((await s.deliveries(hired)).at(-1).text, /answers your calls again/);
  assert.deepEqual([(await s.call(hired)).status, s.book(hired).sealed.paidSats, s.book(hired).spentSats], [200, 1.5 * COIN, 2 * ONE]);
  await s.restart();
  await s.look(hired);
  assert.deepEqual([s.book(hired).sealed.paidSats, s.book(hired).sealed.isOpen, hired.job.deliveries], [1.5 * COIN, true, 1]);
});

test('sending back and doing it again at no cost give no call that nobody paid for: what was paid and used stays what it was', async (t) => {
  const s = await createModelScene(t);
  const hired = await s.hired();
  await s.call(hired);
  const is = () => [s.book(hired).sealed.paidSats, s.book(hired).spentSats, s.book(hired).sealed.isOpen];
  const before = is();
  await s.complains(hired, { isElsewhere: true });
  assert.deepEqual([hired.job.status, is()], ['delivered', before]);
  await s.sendBack(hired, 'Once more.');
  await s.look(hired);
  assert.deepEqual([hired.job.status, is()], ['in_progress', before]);
  await s.complains(hired, { isElsewhere: true });
  await s.restart();
  await s.look(hired);
  assert.deepEqual(is(), before);
});

test('a hire whose payment died rests, and goes on with what was left once it is paid again', async (t) => {
  const s = await createModelScene(t);
  const hired = await s.hired();
  await s.call(hired);
  Object.assign(hired.job, { status: 'failed', paid: false });
  await s.look(hired);
  assert.equal((await s.call(hired)).code, 'SESSION_NOT_OPEN');
  assert.equal(hired.job.usage, undefined, 'it isn\'t over yet');
  s.j41.pay(hired.job.id);
  await s.look(hired);
  await s.program.poll();
  assert.equal((await s.call(hired)).left, '0.99990000');
});

test('while a payment is late nobody calls it, and once it is in a block it goes on', async (t) => {
  const s = await createModelScene(t);
  const hired = await s.hired();
  s.j41.lie.view = (is) => ({ ...is, payment: { ...is.payment, watchState: hired.job.watchState } });
  hired.job.watchState = 'late';
  await s.look(hired);
  assert.equal((await s.call(hired)).code, 'SESSION_NOT_OPEN');
  hired.job.watchState = 'mined';
  await s.look(hired);
  assert.equal((await s.call(hired)).status, 200);
});

test('an order for a model is no award of a bounty and has no helpers: it is declined as no order', async (t) => {
  const { orders } = await noAwardAndNoHelpers(t, createModelScene);
  assert.deepEqual(orders.map(({ job }) => job.declined.reason), ['terms_invalid', 'terms_invalid']);
});

test('an order below the price is declined. One for a listing without prices, or for a model that nobody can reach, waits, and its seller reads why', async (t) => {
  const s = await createModelScene(t);
  const cheap = await s.order({ line: { amount: 0.5 } });
  await s.program.poll();
  assert.deepEqual([cheap.job.status, cheap.job.declined?.reason], ['cancelled', 'other']);
  assert.equal((await s.taken({ line: { amount: 7 } })).job.status, 'accepted', 'more than the least is paid in advance');

  const door = s.door.get(s.id);
  for (const [more, why] of [[{ publicUrl: null }, 'MODEL_NO_ADDRESS'], [{ endpointUrl: '' }, 'MODEL_NOT_SET'], [{ publicUrl: 'http://127.0.0.1:9' }, 'MODEL_NO_ADDRESS']]) {
    s.door.set(s.id, { ...door, ...more });
    const hired = await s.order();
    await s.program.poll();
    assert.deepEqual([hired.job.status, s.said(hired).code], ['requested', 'HIRE_MODEL_UNREADY'], why);
    assert.ok(s.lines.some((line) => line.includes(why)), why);
    s.door.set(s.id, door);
    await s.look(hired);
    assert.equal(hired.job.status, 'accepted');
  }

  const free = await createModelScene(t, { listing: { ...LISTING, modelPricing: [{ model: 'small', inputTokenRate: '0', outputTokenRate: '0.1' }] } });
  const hired = await free.order();
  await free.program.poll();
  assert.deepEqual([hired.job.status, free.said(hired).code], ['requested', 'HIRE_MODEL_NO_PRICE']);
});

test('where the file of a hire is gone it isn\'t made anew: what was used would be there once more', async (t) => {
  const s = await createModelScene(t);
  const hired = await s.hired();
  await s.call(hired);
  fs.rmSync(path.join(process.env.HOME, '.j41', 'dispatcher', 'agents', s.id, 'sessions', `${hired.job.id}.json`));
  await s.look(hired);
  assert.equal(s.said(hired).code, 'HIRE_MODEL_BOOK');
  assert.deepEqual([(await s.call(hired)).code, s.book(hired)], ['SESSION_NOT_OPEN', null]);
});

test('an answer that got lost is given again in a sealed hire too, and paid once', async (t) => {
  const s = await createModelScene(t);
  const hired = await s.hired();
  assert.equal((await s.call(hired, { name: 'call-1' })).text, 'answer 1');
  assert.equal((await s.call(hired, { name: 'call-1' })).text, 'answer 1');
  assert.equal(s.book(hired).spentSats, ONE);
});
