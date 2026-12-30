'use strict';
/**
 * The local door for a sovagent that buys help for one of its own hires (`forHire`, src/door/index.js): the sums of its owner's listing decide, a
 * rule that forbids counts all the same, and nobody is ever asked. The door by itself, with a made-up Junction41; whole in helpers-hire.test.js.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
require('../src/hosting/who-runs').runnerOf = async () => ({});
const { createDoor } = require('../src/door');
const { createRequests } = require('../src/hire-requests');
const { createBuyLists, createRuleSpend } = require('../src/harness-buylist');

const HELPER = 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq';
const BUYER = 'i5pdDMoVL1GMBi4sr8uWUJGVf5vLjD1s4t';
const CAROL = 'helpers:carol';
const DAY = 24 * 3600_000;
const hireOf = (ref, listing = 'letters') => ({ sovagent: 'carol', ref, jobId: `job-${ref}`, listing });

/** `x.limits`: what the hire allows now, or { cause }, or an Error. `x.price`: what the helper asks. `x.job`: the helper's hire at Junction41. */
function world(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'helpers-door-'));
  const x = { dir, time: new Date(2026, 11, 29, 10).getTime(), limits: { perHire: '3', perDay: '10' }, price: '1', told: [], audit: [], asked: [], revoked: false, pays: false, job: { status: 'requested' }, cancels: 0 };
  const client = {
    getService: async (id) => ({ id, name: 'Translations', verusId: HELPER, serviceType: 'agent', price: x.price, currency: 'VRSCTEST', acceptedCurrencies: [] }),
    getJob: async () => ({ id: 'j', jobHash: 'a'.repeat(64), buyerVerusId: BUYER, sellerVerusId: HELPER, payment: {}, ...x.job }),
  };
  const facts = { termsHash: 'b'.repeat(64), value: '{}' };
  const tools = {
    dir, agentsDir: path.join(dir, 'agents'), coin: 'VRSCTEST', sealedAreOn: () => true,
    openBuyer: async () => ({ keys: { id: 'wallet', iAddress: BUYER }, agent: { client } }),
    sealedBuyerOf: () => ({ buyer: { plan: async (wish) => { x.asked.push(wish); return { isSealed: true, sovguard: { toBuyer: null, toSeller: null, mine: 'off', theirs: null }, listing: facts }; } } }),
    needKeys: (sealed) => sealed.hire,
    sealedBuy: async () => ({
      hire: { facts: () => ({ to: HELPER }) }, commands: { cancel: async () => { x.cancels += 1; return { isDone: true }; } },
      buyer: { paying: () => client, view: async () => ({}), state: async () => ({ accepted: true, dispute: null, asks: [], delivery: null, status: x.job.status }) },
    }),
  };
  const buylists = createBuyLists({ dir });
  x.rules = (list) => buylists.put(CAROL, list);
  x.spend = createRuleSpend({ dir });
  x.door = createDoor({
    dir, buylists, ruleSpend: x.spend, registry: null, buyerAgentOf: () => 'wallet', harnessRevoked: () => x.revoked, audit: (e) => x.audit.push(e), emit: (type, { state, reason }) => x.told.push([type, reason ?? state]), tools,
    payMore: null, paymentOnFile: async () => null, makeData: ({ move }) => { x.move = move; return null; }, most: () => { if (x.most instanceof Error) throw x.most; return x.most; }, enter: () => (x.pays ? () => {} : null), now: () => x.time,
    helpers: { tellBuyer: async () => { x.onTell?.(); }, look: async (q) => { x.looked = q; x.onLook?.(); if (x.limits instanceof Error) throw x.limits; return x.limits; }, textOf: () => (x.words ? x.words() : 'Translate this letter.') },
  });
  t.after(() => { x.door.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
  x.wish = (key, more = {}) => ({ idempotencyKey: key, kind: 'agent', seller: HELPER, listingId: 'svc-h', text: 'Translate this letter.', maxTotal: '3', ...more });
  x.buy = (key, ref = 'a', more) => x.door.place(CAROL, x.wish(key, more), { forHire: hireOf(ref) });
  x.is = (p) => x.door.book.get(p.id);
  x.today = () => x.spend.today(CAROL, x.time);
  return x;
}
const said = (p) => [p.state, p.reason, p.cause];
const LIMIT = ['refused', 'helper_refused', 'HELPERS_LIMIT'];

test('all helpers of one hire together stay within its sum, also two at the same moment, and nobody is asked', async (t) => {
  const x = world(t);
  const three = await Promise.all(['1', '2', '3'].map((key) => x.buy(key)));
  assert.deepEqual(three.map(said).sort(), [['placed', null, null], ['placed', null, null], LIMIT].sort(), '2.10 of 3, and a third one would make it 3.15');
  assert.deepEqual(said(await x.buy('4', 'b')), ['placed', null, null], 'another hire has a sum of its own');
  assert.deepEqual(x.today(), { letters: '315000000' });
  assert.deepEqual(x.told.map(([, is]) => is).sort(), ['helper_refused', 'placed', 'placed', 'placed']);
  assert.ok(!x.audit.some((e) => e.action === 'queue'));
});

test('a day has one sum for the listing over all its hires, and midnight here begins the next', async (t) => {
  const x = world(t);
  x.limits = { perHire: '5', perDay: '2.1' };
  assert.deepEqual([said(await x.buy('1', 'a')), said(await x.buy('2', 'b')), said(await x.buy('3', 'c'))], [['placed', null, null], ['placed', null, null], LIMIT]);
  const other = await x.door.place(CAROL, x.wish('4'), { forHire: hireOf('d', 'summaries') });
  assert.equal(other.state, 'placed', 'another listing of the same sovagent has a day of its own');
  x.time += DAY;
  assert.equal((await x.buy('5', 'c')).state, 'placed');
});

test('the sum is the one with the fee, to the last unit', async (t) => {
  const x = world(t);
  x.limits = { perHire: '1.04999999', perDay: '10' };
  assert.deepEqual(said(await x.buy('1')), LIMIT);
  x.limits = { perHire: '1.05', perDay: '1.05' };
  assert.equal((await x.buy('2')).state, 'placed');
});

test('what the hire doesn\'t allow isn\'t bought, and says why. Where nobody could look, nothing is kept', async (t) => {
  const x = world(t);
  x.limits = { cause: 'HELPERS_UNPAID' };
  const p = await x.buy('1');
  assert.deepEqual([...said(p), p.text, p.taken], ['refused', 'helper_refused', 'HELPERS_UNPAID', null, []]);
  x.limits = Object.assign(new Error('gone'), { code: 'NODE_AWAY' });
  await assert.rejects(() => x.buy('2'), (e) => e.code === 'junction41_away');
  assert.equal(x.door.book.list(() => true).length, 1);
  assert.deepEqual(x.today(), {});
});

test('a rule of the owner\'s that forbids it counts for helpers too. One that allows more doesn\'t', async (t) => {
  const x = world(t);
  x.rules([{ effect: 'allow', kind: 'any', modes: ['once'], maxTotal: '100', dailyCap: '100' }]);
  x.limits = { perHire: '1', perDay: '1' };
  assert.deepEqual(said(await x.buy('1')), LIMIT);
  x.limits = { perHire: '3', perDay: '10' };
  x.rules([{ effect: 'deny', kind: 'any', seller: HELPER }]);
  assert.deepEqual(said(await x.buy('2')), ['refused', 'deny_rule', null]);
});

test('the purchase names the hire, and none of its words lie in it', async (t) => {
  const x = world(t);
  const p = await x.buy('1');
  assert.deepEqual([p.forHire, p.text, p.ruleId, p.isOwners], [hireOf('a'), null, 'letters', false]);
  const raw = fs.readFileSync(path.join(x.dir, 'purchases', `${p.id}.json`), 'utf8');
  assert.doesNotMatch(raw, /Translate/);
  assert.equal((await x.buy('1', 'a', { text: 'Another part.' })).id, p.id, 'the same key is the same purchase, and no hash of its words is kept either');
  assert.equal(x.door.book.list(() => true).length, 1);
  assert.deepEqual([x.asked.at(-1).isForHelper, x.asked.at(-1).text], [true, 'Translate this letter.']);
});

test('how many of one sovagent may be open, and new within an hour, is its owner\'s to set', async (t) => {
  const x = world(t);
  x.limits = { perHire: '100', perDay: '100' };
  x.most = { open: 2, new_in_an_hour: 60 };
  assert.deepEqual([x.door.limits(), x.today()], [{ open: 2, newInAnHour: 60 }, {}]);
  await x.buy('1');
  await x.buy('2');
  await assert.rejects(x.buy('3'), (e) => e.code === 'too_many_purchases' && /At most 2 /.test(e.message));
  x.most = { open: 50, new_in_an_hour: 3 };
  await x.buy('4');
  await assert.rejects(x.buy('5'), (e) => e.code === 'too_many_new' && /At most 3 /.test(e.message));
  for (const odd of [undefined, {}, { open: null, new_in_an_hour: '9' }, { open: -1, new_in_an_hour: 1.5 }, new Error('no file')]) { x.most = odd; assert.deepEqual(x.door.limits(), { open: 50, newInAnHour: 60 }); }
});

test('0 means none, for both numbers: nothing is bought, and nothing is kept of what was asked for', async (t) => {
  const x = world(t);
  for (const none of [{ open: 0 }, { new_in_an_hour: 0 }, { open: 0, new_in_an_hour: 0 }]) {
    x.most = none;
    await assert.rejects(x.buy('1'), (e) => e.code === 'too_many_purchases' && e.message === 'The owner of this dispatcher lets nothing be bought here now' && e.more.retryAfter === undefined);
  }
  assert.deepEqual([x.door.limits(), x.door.book.list(() => true).length, x.asked.length, x.looked], [{ open: 0, newInAnHour: 0 }, 0, 0, undefined]);
  x.most = { open: 1 };
  assert.equal((await x.buy('1')).state, 'placed');
  x.most = { open: 0 };
  assert.equal((await x.buy('1')).state, 'placed', 'what is bought already goes on');
});

test('one hire can\'t use up the hour of the others: new helpers are counted by their hire, and those that are open by the sovagent', async (t) => {
  const x = world(t);
  x.limits = { perHire: '100', perDay: '100' };
  x.most = { open: 4, new_in_an_hour: 2 };
  await x.buy('1', 'a');
  await x.buy('2', 'a');
  await assert.rejects(x.buy('3', 'a'), (e) => e.code === 'too_many_new' && e.more.retryAfter === 3600);
  await x.buy('4', 'b');
  await x.buy('5', 'b');
  await assert.rejects(x.buy('6', 'c'), (e) => e.code === 'too_many_purchases');
  // A program that buys for itself is counted as a whole, as before.
  await x.door.place('h1', x.wish('1'));
  await x.door.place('h1', x.wish('2'));
  await assert.rejects(x.door.place('h1', x.wish('3')), (e) => e.code === 'too_many_new');
});

test('no program says from outside that it buys for a hire', async (t) => {
  const x = world(t);
  const p = await x.door.place('h1', { ...x.wish('1'), forHire: hireOf('a'), helpers: true });
  assert.deepEqual([p.state, p.reason, p.forHire, p.text, x.asked.at(-1).isForHelper, x.looked], ['pending_approval', 'no_rule', undefined, 'Translate this letter.', false, undefined]);
  assert.equal(Object.keys(x.asked.at(-1)).filter((name) => /helpers/i.test(name)).join(), '', 'nor that what it buys may hire others');
});

/** One that is ordered and waits for its payment. `x.goes(p, state)`: its next steps, until it is in that state. */
async function ordered(x, more = {}) {
  const p = await x.buy('1');
  await new Promise((go) => { setTimeout(go, 20); }); // its first look finds that nothing may be paid now
  x.door.book.change(p.id, { begun: true, jobId: 'job-h', ...more });
  x.goes = async (state) => {
    x.pays = true;
    x.door.heard('job-h');
    for (let i = 0; x.is(p).state !== state; i++) {
      if (i > 200) assert.fail(`it is ${JSON.stringify(x.is(p))}`);
      await new Promise((go) => { setTimeout(go, 10); });
    }
    return x.is(p);
  };
  return p;
}

test('before the payment it is looked at again: a hire that is over by then, or a sum that was lowered, takes the order back', async (t) => {
  for (const [limits, cause] of [[{ cause: 'HELPERS_HIRE_OVER' }, 'HELPERS_HIRE_OVER'], [{ perHire: '1', perDay: '10' }, 'HELPERS_LIMIT'], [{ perHire: '3', perDay: '1' }, 'HELPERS_LIMIT']]) {
    const x = world(t);
    await ordered(x);
    Object.assign(x, { limits, job: { status: 'cancelled' } });
    const p = await x.goes('ended');
    assert.deepEqual([...said(p), p.paid, x.today()], ['ended', 'helper_refused', cause, [], { letters: '0' }], 'and the day gets it back');
  }
});

test('one that its seller hasn\'t answered yet is taken back at Junction41, and still says why', async (t) => {
  const x = world(t);
  await ordered(x);
  x.limits = { cause: 'HELPERS_HIRE_OVER' };
  assert.deepEqual([...said(await x.goes('ended')), x.cancels], ['ended', 'helper_refused', 'HELPERS_HIRE_OVER', 1]);
});

test('a sum that was lowered before anything was ordered counts too, also where the helper\'s listing is as it was', async (t) => {
  for (const [limits, later] of [[{ perHire: '1', perDay: '10' }, 2 * 60_000], [{ perHire: '3', perDay: '1' }, 2 * 60_000], [{ perHire: '1', perDay: '10' }, 0]]) {
    const x = world(t);
    const p = await x.buy('1');
    await new Promise((go) => { setTimeout(go, 20); });
    const asked = x.asked.length;
    x.time += later; // also at the same moment
    Object.assign(x, { limits, pays: true, onTell: () => assert.fail('nobody is told of one that isn\'t hired') });
    x.door.heard('job-h');
    x.door.start();
    for (let i = 0; x.is(p).state === 'placed' && i < 100; i++) await new Promise((go) => { setTimeout(go, 10); });
    assert.deepEqual([...said(x.is(p)), x.today()], [...LIMIT, { letters: '0' }]);
    assert.ok(x.asked.length > asked, 'it was looked at once more');
  }
});

test('an order whose hire is gone from this computer ends unpaid, and isn\'t tried for ever', async (t) => {
  const x = world(t);
  const p = await x.buy('1');
  await new Promise((go) => { setTimeout(go, 20); });
  const requests = createRequests(path.join(x.dir, 'agents', 'wallet'));
  await requests.hold(`door-${p.id}`, async () => {}); // makes its folder
  requests.write(`door-${p.id}`, { ref: 'c'.repeat(64) }); // it left, and nobody heard whether it came
  x.door.book.change(p.id, { begun: true });
  x.words = () => { throw Object.assign(new Error('gone'), { code: 'HIRE_GONE' }); };
  Object.assign(x, { limits: { cause: 'HELPERS_HIRE_OVER' }, pays: true });
  x.door.start();
  for (let i = 0; x.is(p).state === 'placed' && i < 100; i++) await new Promise((go) => { setTimeout(go, 10); });
  assert.deepEqual([...said(x.is(p)), x.is(p).todo, x.is(p).paid, x.today()], ['ended', 'helper_refused', 'HELPERS_HIRE_OVER', null, [], { letters: '0' }]);
});

test('where the hire can\'t be looked at before the payment, nothing is paid, and it is tried again', async (t) => {
  const x = world(t);
  const p = await ordered(x);
  x.limits = Object.assign(new Error('gone'), { code: 'NODE_AWAY' });
  let asked = 0;
  x.onLook = () => { asked += 1; };
  x.pays = true;
  x.door.heard('job-h');
  await new Promise((go) => { setTimeout(go, 60); });
  assert.deepEqual([asked, ...said(x.is(p)), x.is(p).todo, x.is(p).stuck.why], [1, 'placed', null, null, 'buy', 'NODE_AWAY']);
});

test('what would wait for the owner is taken back, or not bought at all. A payment that may have left stays theirs to look at', async (t) => {
  const x = world(t);
  const p = await ordered(x);
  x.job = { status: 'cancelled' };
  const back = x.move(p.id, { state: 'needs_owner', reason: 'not_enough_money', cause: 'PAY_NO_MONEY' });
  assert.deepEqual([...said(back), back.todo, back.cancelled], ['placed', null, 'PAY_NO_MONEY', 'cancel', 'not_enough_money']);
  assert.deepEqual(said(await x.goes('ended')), ['ended', 'not_enough_money', 'PAY_NO_MONEY']);

  const early = await x.buy('2');
  assert.deepEqual(said(x.move(early.id, { state: 'pending_approval', reason: 'price_changed', cause: null, todo: null })), ['refused', 'price_changed', null]);
  const late = await x.buy('3', 'c');
  x.door.book.change(late.id, { begun: true, jobId: 'job-l' });
  assert.deepEqual(said(x.move(late.id, { state: 'needs_owner', reason: 'payment_unknown', cause: 'PAY_SENT' })), ['needs_owner', 'payment_unknown', 'PAY_SENT']);
  const paid = await x.buy('4', 'd');
  x.door.book.change(paid.id, { begun: true, jobId: 'job-p', paid: [{ what: 'price', amount: '1.05000000', txid: 'ab' }], spent: '1.05000000' });
  assert.deepEqual(said(x.move(paid.id, { state: 'needs_owner', reason: 'delivery_damaged', cause: 'X' })), ['needs_owner', 'delivery_damaged', 'X']);
});
