'use strict';
/**
 * Data and skills sold in a sealed hire, on the seller's side: the order is opened and held against the catalog here, because nobody else can; its parts go up
 * and the yes to the order goes with the delivery in one call. Junction41 (the stand-in) never hears what it was.
 */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { refundOwed } = require('../src/sealed-hires/disputes');
const { until } = require('./helpers/relay');
const { createSaleScene, RED, rowsTo } = require('./helpers/sealed-sale-scene');
const { noAwardAndNoHelpers } = require('./helpers/no-award');

const RED_ROWS = rowsTo(40).split('\n').filter((l) => l.includes('"red"')).map((l) => `${l}\n`).join('');
/** What Junction41 says of the sale of this order. */
const job = (o) => o.job.sale;
const standsAt = ({ status, sale }) => [status, sale.stage];

test('a whole dataset and some rows of one: made ready without a worker, paid, opened. Junction41 never hears what was bought', async (t) => {
  const s = await createSaleScene(t);
  const whole = await s.order();
  const rows = await s.order({ question: RED });
  await s.program.poll();
  for (const [o, content] of [[whole, rowsTo(40)], [rows, RED_ROWS]]) {
    assert.deepEqual(standsAt(o.job), ['accepted', 'sealed'], s.lines.join('\n'));
    // The buyer can hold it against the order before anything is paid.
    await s.opened(o, { isPaid: false });
    s.j41.release(o.job.id);
    assert.equal((await s.opened(o)).content.toString(), content);
  }
  assert.deepEqual(s.events.filter(([e]) => e === 'job.accepted').map(([, d]) => d.jobId).sort(), [whole.job.id, rows.job.id].sort());
  assert.equal(s.j41.seen.join('\n').includes('apples'), false);
  assert.equal(s.program.payers.length, 2);
});

/** Orders that can't be, each with the word that the buyer gets and what the seller's own log says of it. */
const NOT_SO = {
  'an edition that is not for sale': [{ terms: { edition: 9 } }, 'edition_gone', 'edition'],
  'a dataset that nobody here has': [{ terms: { dataset: 'pears' } }, 'edition_gone', 'dataset'],
  'another edition under its number': [{ terms: { editionSha256: 'c'.repeat(64) } }, 'terms_invalid', 'editionSha256'],
  'a price that isn\'t the one of the listing': [{ terms: { price: '0.01' } }, 'terms_invalid', 'price'],
  'another amount than its price gives': [{ line: { amount: 0.02, fee: 0.001 } }, 'terms_invalid', 'amount'],
  'fewer rows than the copy here has': [{ question: RED, terms: { rows: 3 } }, 'count_differs'],
  'other bytes than the copy here has': [{ question: RED, terms: { bytes: 100 } }, 'count_differs'],
  'a text that is no order for data': [{ text: 'Translate this into Dutch.' }, 'terms_invalid'],
};
test('an order that can\'t be is declined with its reason, and nothing of it is made ready', async (t) => {
  const s = await createSaleScene(t);
  for (const [why, [order, reason, field]] of Object.entries(NOT_SO)) {
    const { job } = await s.order(order);
    await s.program.poll();
    assert.deepEqual([...standsAt(job), job.sale.declineReason, job.sale.declineNote], ['cancelled', 'declined', reason, null], `${why}\n${s.lines.join('\n')}`);
    assert.deepEqual([job.stored, job.accept, job.entries.filter((e) => e.frame).length], [{}, null, 0], why);
    if (field) assert.match(s.lines.at(-1), new RegExp(`declined \\(${reason}, ${field}\\)`), why);
  }
  assert.deepEqual(s.j41.hits.filter((h) => h.path.endsWith('/seal') || h.path.includes('/sealed/')), []);
});

test('an order for data is no award of a bounty and has no helpers: it is declined as no order, and nothing of it is made ready', async (t) => {
  const { s, orders } = await noAwardAndNoHelpers(t, createSaleScene);
  assert.deepEqual(orders.map(({ job }) => [job.sale.stage, job.sale.declineReason, job.stored]), [['declined', 'terms_invalid', {}], ['declined', 'terms_invalid', {}]]);
  assert.deepEqual(s.j41.hits.filter((h) => h.path.endsWith('/seal') || h.path.includes('/sealed/')), []);
});

test('an order whose signature isn\'t the buyer\'s is declined as such; one that can\'t be looked at now waits', async (t) => {
  let is = { ok: false, code: 'HIRE_CHAIN_UNREAD', isLater: true };
  const s = await createSaleScene(t, { checks: () => ({ ofBuyer: async () => is, signedBy: async () => true }) });
  const { job } = await s.order();
  await s.program.poll();
  assert.deepEqual(standsAt(job), ['requested', 'hired'], s.lines.join('\n'));
  is = { ok: false, code: 'HIRE_SIGNATURE_WRONG' };
  await s.restart();
  await s.program.poll();
  assert.deepEqual([...standsAt(job), job.sale.declineReason], ['cancelled', 'declined', 'signature_invalid'], s.lines.join('\n'));
});

test('an order on other terms than the listing has waits an hour, because the seller may just have changed it, and is declined then', async (t) => {
  let late = 0;
  const s = await createSaleScene(t, { now: () => Date.now() + late });
  const { job } = await s.order({ line: { termsHash: 'c'.repeat(64) } });
  await s.program.poll();
  assert.deepEqual(standsAt(job), ['requested', 'hired'], s.lines.join('\n'));
  late = 3601_000;
  await s.program.poll();
  assert.deepEqual([...standsAt(job), job.sale.declineReason], ['cancelled', 'declined', 'terms_invalid'], s.lines.join('\n'));
});

test('wrong data: it is made ready once more for the same order, as another message, and the buyer has it', async (t) => {
  const s = await createSaleScene(t);
  const o = await s.order({ question: RED });
  await s.program.poll();
  const first = job(o).manifestHash;
  s.j41.release(o.job.id);
  await s.program.poll();
  s.j41.askAgain(o.job.id);
  await s.program.poll();
  assert.deepEqual([o.job.status, job(o).deliveryNumber, job(o).deliverAgainBy], ['delivered', 2, null], s.lines.join('\n'));
  assert.notEqual(job(o).manifestHash, first);
  assert.equal((await s.opened(o)).content.toString(), RED_ROWS);
  assert.equal(o.job.sales, 2);
  // Heard again and again, it isn't sent a third time.
  await s.program.poll();
  await s.restart();
  await s.program.poll();
  assert.equal(o.job.sales, 2);
  assert.deepEqual(s.events.filter(([e]) => e === 'job.delivered_again').length, 1);
  assert.equal(s.lines.some((l) => l.includes('another program')), false);
});

test('the right data didn\'t come: all of what the buyer signed is owed, and what Junction41 says it is only counts where it is the same', async (t) => {
  const s = await createSaleScene(t);
  const o = await s.order({ question: RED });
  await s.program.poll();
  s.j41.release(o.job.id);
  s.j41.askAgain(o.job.id);
  Object.assign(o.job, { status: 'defaulted' });
  Object.assign(o.job.sale, { deliverAgainBy: null });
  const { seller } = s.program.service.of(s.program.sovagent);
  const view = await s.program.client.getJob(o.job.id);
  const owed = (percent, more) => refundOwed({ seller, job: { ...view, ...more }, dispute: { action: 'refund', refund_percent: percent } });
  assert.deepEqual(owed(100), { isSure: true, code: null, amount: '0.02', percent: 100, to: o.job.buyer });
  assert.deepEqual([owed(50), owed(100, { amount: 0.5 }), owed(100, { status: 'disputed' })].map((x) => x.isSure), [false, false, false]);
});

test('another program with the same key has answered: this one says so, and sends nothing over it', async (t) => {
  const s = await createSaleScene(t, { sales: SOON });
  const o = await s.order();
  onceAtSeal(s, () => {
    Object.assign(o.job, { accepted: true, status: 'accepted', accept: { text: 'theirs' } });
    Object.assign(o.job.sale, { stage: 'sealed', sealedAt: new Date().toISOString(), manifestHash: 'd'.repeat(64) });
    return { status: 409, code: 'SALE_SEALED' };
  });
  await s.program.poll();
  await s.program.poll();
  assert.equal(o.job.sales, undefined);
  assert.equal(s.lines.filter((l) => l.includes('another program has answered')).length, 1, s.lines.join('\n'));
});

/** For the sales: what waits is tried again at once. */
const SOON = { sleep: () => new Promise((go) => { setTimeout(go, 5); }) };
/** Once, right before Junction41 looks at the delivery: `then` changes what it has, or answers in its place. */
const onceAtSeal = (s, then, at = 'before') => {
  let isDone = false;
  s.j41.lie.answer = ({ path: p, stage }) => {
    if (isDone || stage !== at || !p.endsWith('/seal')) return null;
    isDone = true;
    return then();
  };
};
/** What the delivery's one call may meet, and that the sale stands once in the end. */
const AT_THE_CALL = {
  'its answer is lost': [() => 'cut', 'after'],
  'Junction41 has lost a part': [(o) => { o.job.stored[1].delete(1); return null; }],
  'Junction41 has parts that aren\'t of it': [(o) => { o.job.stored[1].set(3, { bytes: Buffer.from('x'), sha256: 'x' }); return null; }],
  'two calls crossed, and the yes stands already': [() => ({ status: 409, code: 'ACCEPT_EXISTS' })],
  'the clock was wrong for a moment': [() => ({ status: 400, code: 'INVALID_TIMESTAMP' })],
};
test('whatever the call with the delivery meets: one yes and one delivery stand, and nothing is said twice', async (t) => {
  const s = await createSaleScene(t, { sales: SOON });
  for (const [why, [then, at]] of Object.entries(AT_THE_CALL)) {
    const o = await s.order({ question: RED });
    const events = s.events.length;
    onceAtSeal(s, () => then(o), at);
    await s.program.poll();
    assert.deepEqual([...standsAt(o.job), o.job.sales, o.job.entries.filter((e) => e.frame).length], ['accepted', 'sealed', 1, 1], `${why}\n${s.lines.join('\n')}`);
    await s.opened(o, { isPaid: false });
    assert.deepEqual(s.events.slice(events).filter(([e]) => e !== 'job.seal_waiting'), [['job.accepted', { jobId: o.job.id, agentId: 'shop' }]], why);
  }
});

test('the seller\'s folder is an old copy, and Junction41 has another message with the number of this one: it is sealed again under the next, and the buyer has both', async (t) => {
  const s = await createSaleScene(t, { sales: SOON });
  const o = await s.order({ question: RED });
  await s.program.poll();
  s.j41.release(o.job.id);
  const folder = path.join(s.agentDir, 'sealed-hires');
  fs.cpSync(folder, `${folder}.before`, { recursive: true });
  await s.program.service.of(s.program.sovagent).sealed.open(o.mine.ref).say({ id: 'hello', kind: 'chat', text: 'Thank you.' });
  await s.program.service.stop();
  fs.rmSync(folder, { recursive: true });
  fs.renameSync(`${folder}.before`, folder);
  s.j41.askAgain(o.job.id);
  let calls = 0;
  onceAtSeal(s, () => { calls += 1; return null; });
  s.j41.lie.page = (entries) => (calls ? entries : entries.filter((e) => e.no < 2)); // it isn't heard of any earlier
  await s.restart();
  await s.program.poll();
  assert.deepEqual([job(o).deliveryNumber, o.job.sales, o.job.entries.filter((e) => e.frame).length], [2, 2, 3], s.lines.join('\n'));
  assert.equal(s.events.filter(([e]) => e === 'job.seal_waiting').length, 0, s.lines.join('\n'));
  assert.equal((await s.opened(o)).content.toString(), RED_ROWS);
});

test('the call with the second delivery fails, and what waits in the hire is sent meanwhile: the delivery still goes with its own call', async (t) => {
  const s = await createSaleScene(t, { sales: SOON });
  const o = await s.order();
  await s.program.poll();
  s.j41.release(o.job.id);
  s.j41.askAgain(o.job.id);
  const hire = () => s.program.service.of(s.program.sovagent).sealed.open(o.mine.ref);
  let tries = 0;
  s.j41.lie.answer = async ({ path: p, stage }) => {
    if (stage !== 'before' || !p.endsWith('/seal') || ++tries > 2) return null;
    await hire().say({ id: `t${tries}`, kind: 'chat', text: 'A moment.' });
    return { status: 503, code: 'SERVICE_UNAVAILABLE' };
  };
  await s.program.poll();
  assert.deepEqual([job(o).deliveryNumber, o.job.sales, o.job.entries.filter((e) => e.frame).length], [2, 2, 4], s.lines.join('\n'));
  assert.equal((await s.opened(o)).content.toString(), rowsTo(40));
});

const NOT_NOW = { 'nothing here is of this hire': () => null, 'its folder can\'t be read': () => ({ open() { throw Object.assign(new Error('EIO'), { code: 'EIO' }); } }) };
for (const [why, hiresOf] of Object.entries(NOT_NOW)) test(`a sealed order that can't be opened just now (${why}) waits and isn't declined, and goes on when it can`, async (t) => {
  const s = await createSaleScene(t);
  await s.restart({ sales: { hiresOf, sleep: () => new Promise(() => {}) } });
  const { job } = await s.order();
  const polled = s.program.poll();
  while (!s.lines.some((l) => l.includes('can\'t be opened on this computer'))) await new Promise((go) => { setTimeout(go, 10); });
  assert.deepEqual(standsAt(job), ['requested', 'hired']);
  assert.equal(s.events.at(-1)[1].why, 'HIRE_CLOSED');
  void polled; // it never comes: that program waits for good
  s.program.sales.idle = async () => {};
  await s.restart();
  await s.program.poll();
  assert.deepEqual(standsAt(job), ['accepted', 'sealed'], s.lines.join('\n'));
});

test('a program that doesn\'t know data touches no sale that another one took: it says so, and the other one goes on with it', async (t) => {
  const s = await createSaleScene(t);
  const o = await s.order();
  await s.program.poll();
  s.j41.release(o.job.id);
  const sent = o.job.entries.length;
  await s.restart({ takes: ['work'], ways: {} });
  await s.program.poll();
  assert.match(s.lines.join('\n'), /doesn't know this kind of hire/);
  assert.deepEqual([o.job.entries.length, ...standsAt(o.job)], [sent, 'delivered', 'released']);
  await s.restart();
  await s.program.poll();
  assert.equal((await s.opened(o)).content.toString(), rowsTo(40));
});

test('a new order for data at a program that has nothing that does data: it says so and declines nothing, and the next program takes it', async (t) => {
  const s = await createSaleScene(t);
  const o = await s.order();
  const ways = { data: () => () => assert.fail('it is gone') };
  await s.restart({ ways });
  delete ways.data; // no program is made like that: the last thing that stands between such an order and a worker
  await s.program.poll();
  assert.match(s.lines.join('\n'), /doesn't know this kind of hire/);
  assert.deepEqual([o.job.accepted, o.job.sale.stage, s.program.service.of(s.program.sovagent).sealed.byJob(o.job.id) ?? null], [false, 'hired', null], `it isn't opened here either\n${s.lines.join('\n')}`);
  await s.restart();
  await s.program.poll();
  assert.deepEqual([o.job.accepted, o.job.sale.stage], [true, 'sealed'], s.lines.join('\n'));
});

test('Junction41 shows a sale under another number than the hire has: nothing is made ready for that one', async (t) => {
  const s = await createSaleScene(t, { sales: SOON });
  const o = await s.order();
  await s.program.poll();
  const id = '99999999-9999-4999-8999-999999999999';
  const twin = { ...structuredClone(o.job), id, accepted: false, accept: null, status: 'requested', stored: {}, sale: { ...o.job.sale, stage: 'hired', sealedAt: null, manifestHash: null } };
  s.j41.jobs.set(id, twin);
  s.program.sales.offer(s.program.sovagent, await s.program.client.getJob(id));
  const waits = () => s.program.sales.waiting().find((w) => w.jobId === id)?.text;
  await until(() => waits() || twin.sale.stage !== 'hired');
  const is = [waits(), twin.accepted, twin.sale.stage, Object.keys(twin.stored)];
  Object.assign(twin, { status: 'cancelled', sale: { ...twin.sale, stage: 'closed' } }); // else it waits for ever
  await until(() => !s.program.sales.isOpen(id));
  assert.deepEqual(is.slice(1), [false, 'hired', []]);
  assert.match(is[0], /can't be opened on this computer just now \(HIRE_OTHER_JOB\)/);
});

test('what the seller hears of a sale: the lists say how far it is, a message of the buyer is told, a complaint is heard with the job', async (t) => {
  const heard = [];
  const s = await createSaleScene(t, { complained: (_, is) => { heard.push([is.status, is.id]); } });
  const stage = () => s.program.service.of(s.program.sovagent).seller.list().map((h) => h.stage);
  const o = await s.order();
  await s.program.poll();
  await s.program.poll();
  assert.deepEqual(stage(), ['ready']);
  await s.opened(o, { isPaid: false });
  await o.mine.say({ id: 'q', kind: 'chat', text: 'Is this from 2026?' });
  s.j41.release(o.job.id);
  await s.program.poll();
  await s.program.poll();
  assert.deepEqual(stage(), ['sold']);
  assert.deepEqual(s.events.filter(([e]) => e === 'job.released').map(([, d]) => [d.jobId, d.buyerVerusId, d.amount, d.currency]), [[o.job.id, o.job.buyer, 0.03, 'VRSCTEST']]);
  assert.equal(s.lines.filter((l) => l.includes(`j41-dispatcher sealed show ${o.job.id}`)).length, 1, s.lines.join('\n'));
  assert.equal(s.lines.join('\n').includes('Is this from 2026?'), false);
  // The message with the delivery went with it, and isn't sent by itself.
  assert.deepEqual(s.j41.hits.filter((h) => h.method === 'POST' && h.path.endsWith('/frames') && h.by === o.job.seller), []);
  s.j41.dispute(o.job.id, o.job.buyer, 'signed');
  s.j41.event(o.job.id, o.job.buyer, 'dispute_opened', `J41-DISPUTE|v:2|${o.job.ref}|Reason:-|Ts:${Math.floor(Date.now() / 1000)}`, 'signed');
  const before = s.j41.hits.length;
  const isRead = () => s.j41.hits.slice(before).some((h) => h.by === o.job.seller && h.path === `/v1/jobs/${o.job.id}/frames`);
  for (let i = 0; i < 50 && !isRead(); i++) await s.program.poll();
  assert.ok(isRead());
  await s.program.poll();
  assert.deepEqual(heard.at(-1), ['disputed', o.job.id]);
  assert.equal(s.events.filter(([e]) => e === 'job.disputed').length, 1, 'it was heard');
  assert.equal(s.lines.some((l) => l.includes('the buyer opened a dispute')), false, s.lines.join('\n'));
});
