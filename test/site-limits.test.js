'use strict';
/** How many questions strangers may ask for nothing, and how many answers are made at once. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { networkOf, createCounts, createQueue } = require('../src/site/limits');

const SITE = { placement: 'shop-0001', free: 5, freeAll: 200 };
const NOON = Date.parse('2026-12-26T12:00:00Z');
const counts = (at = { now: NOON }) => createCounts({ now: () => at.now });
/** Asks `n` times and has an answer each time; the last refusal, or null. */
function ask(c, n, visitor, address = '203.0.113.9', site = SITE) {
  for (let i = 0; i < n; i++) {
    const held = c.hold(site, visitor, address);
    if (held.why) return held;
    held.done('answered');
  }
  return null;
}

test('a visitor has so many free questions a day, and new ones at midnight', () => {
  const at = { now: NOON };
  const c = counts(at);
  assert.equal(c.left(SITE, 'ann', '203.0.113.9').left, 5);
  assert.equal(ask(c, 5, 'ann'), null);
  assert.deepEqual(ask(c, 1, 'ann'), { why: 'visitor', isTried: false, backAt: '2026-12-27T00:00:00.000Z' });
  assert.equal(c.left(SITE, 'ann', '203.0.113.9').left, 0);
  assert.equal(c.left(SITE, 'bob', '203.0.113.9').left, 5, 'somebody else has their own');
  assert.equal(ask(c, 5, 'ann', '203.0.113.9', { ...SITE, placement: 'shop-0002' }), null, 'and so has another site');
  at.now += 12 * 3600_000;
  assert.equal(ask(c, 5, 'ann'), null);
});

test('who changes their mark meets the limit of the address: four times as many', () => {
  const c = counts();
  for (let i = 0; i < 20; i++) assert.equal(ask(c, 1, `mark-${i}`), null);
  assert.equal(ask(c, 1, 'mark-20').why, 'address');
  assert.equal(c.left(SITE, 'mark-21', '203.0.113.9').left, 0, 'the page says the same');
  assert.equal(ask(c, 1, 'mark-20', '203.0.113.10'), null);
});

test('who changes the address too meets the limit of the site', () => {
  const c = counts();
  for (let i = 0; i < 200; i++) assert.equal(ask(c, 1, `mark-${i}`, `198.51.100.${i}`), null);
  assert.equal(ask(c, 1, 'one-more', '203.0.113.77').why, 'site');
});

test('all addresses of one IPv6 connection are one', () => {
  assert.equal(networkOf('2001:db8:1:2:aaaa::1'), networkOf('2001:db8:1:2:ffff:1:2:3'));
  assert.equal(networkOf('2001:db8::1'), networkOf('2001:0db8:0:0:9::'));
  assert.equal(networkOf('2001:db8:1:2::1'), networkOf('2001:db8:1:ff:9::1'), 'a line at home has a whole /56');
  assert.notEqual(networkOf('2001:db8:1:2::1'), networkOf('2001:db8:1:102::1'));
  assert.notEqual(networkOf('2001:db8:1:1200::1'), networkOf('2001:db8:1:12::1'));
  assert.equal(networkOf('::ffff:203.0.113.9'), '203.0.113.9');
  assert.equal(networkOf('fe80::1%eth0'), networkOf('fe80::2'));
  assert.equal(networkOf('unknown'), 'unknown');
});

test('a question counts from the moment it is asked: many at once are no more than one after the other', () => {
  const c = counts();
  const held = Array.from({ length: 40 }, () => c.hold(SITE, 'ann', '203.0.113.9'));
  assert.equal(held.filter((h) => !h.why).length, 5);
});

test('without an answer the visitor keeps the question, but the model isn\'t asked for ever', () => {
  const c = counts();
  let asked = 0;
  for (; asked < 1000; asked++) {
    const held = c.hold(SITE, 'ann', '203.0.113.9');
    if (held.why) { assert.equal(held.why, 'address'); break; }
    held.done('nothing');
    held.done('nothing'); // twice changes nothing
    if (asked < 55) assert.equal(c.left(SITE, 'ann', '203.0.113.9').left, 5);
  }
  assert.equal(asked, 60, 'three times what the address may ask');
});

test('a question that never reached the model counts for nothing', () => {
  const c = counts();
  for (let i = 0; i < 500; i++) c.hold(SITE, 'ann', '203.0.113.9').done('not asked');
  assert.equal(c.left(SITE, 'ann', '203.0.113.9').left, 5);
  assert.equal(c.size(), 0, 'and leaves nothing behind');
});

test('an answer that comes after midnight changes nothing of the new day', () => {
  const at = { now: NOON };
  const c = counts(at);
  const late = c.hold(SITE, 'ann', '203.0.113.9');
  at.now += 13 * 3600_000;
  ask(c, 2, 'ann');
  late.done('nothing');
  assert.equal(c.left(SITE, 'ann', '203.0.113.9').left, 3);
});

// ── answers at once ─────────────────────────────────────────────────────────

const soon = () => new Promise((go) => { setImmediate(go); });

test('so many answers at once, so many wait, and the next is told that it is busy', async () => {
  const q = createQueue({ atOnce: 4, most: 30, waitMs: 1000 });
  const all = Array.from({ length: 40 }, () => q.enter());
  const busy = (await Promise.all(all.slice(34))).filter((leave) => leave === null);
  assert.equal(busy.length, 6);
  let most = 0;
  await Promise.all(all.slice(0, 34).map(async (one) => {
    const leave = await one;
    most = Math.max(most, q.running());
    await soon();
    leave();
    leave(); // twice frees one place
  }));
  assert.equal(most, 4);
  assert.equal(q.running(), 0);
});

test('a paid question goes first, and takes the place of a free one where none is left', async () => {
  const q = createQueue({ atOnce: 1, most: 2, waitMs: 1000 });
  const order = [];
  const enter = (name, isPaid) => q.enter({ isPaid }).then((leave) => { order.push(leave ? name : `${name}: busy`); return leave; });
  const first = await enter('first');
  const rest = [enter('free 1'), enter('free 2'), enter('paid', true)];
  first();
  (await rest[2])();
  (await rest[0])();
  assert.equal(await rest[1], null);
  assert.deepEqual(order, ['first', 'free 2: busy', 'paid', 'free 1']);
});

test('nobody waits longer than the time for it', async () => {
  const q = createQueue({ atOnce: 1, most: 5, waitMs: 20 });
  const leave = await q.enter();
  assert.equal(await q.enter(), null);
  leave();
  assert.equal(typeof await q.enter(), 'function');
});
