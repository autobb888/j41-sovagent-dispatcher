'use strict';
/** What a sovagent shows on the chain is asked for once for all who want it at the same moment (published.js). */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createPublished } = require('../src/sealed-hires/published');
const { identityOf, LISTING, SELLER } = require('./helpers/sealed-seller-scene');

const GUARDED = { ...LISTING, sovguard: true };

/** A node and Junction41 that show `x.is`, count who asks, and answer when `x.answer()` or `x.fail()` is called. */
function scene() {
  const waiting = [];
  const x = { is: identityOf([GUARDED]), node: 0, j41: 0, at: 1_000_000 };
  const when = (answer) => new Promise((ok, no) => { waiting.push({ ok: () => ok(answer), no }); });
  x.published = createPublished({
    me: { iAddress: SELLER }, network: 'verustest', now: () => x.at,
    node: () => ({ describe: () => ({ state: 'configured' }), getIdentityNow: () => { x.node += 1; return when({ identity: x.is }); } }),
    client: () => ({ getIdentityRaw: () => { x.j41 += 1; return when({ data: { identity: x.is } }); } }),
  });
  x.answer = () => { for (const { ok } of waiting.splice(0)) ok(); };
  x.fail = () => { for (const { no } of waiting.splice(0)) no(Object.assign(new Error('busy'), { code: 'RATE_LIMITED' })); };
  return x;
}
const codeOf = (e) => e.code;

test('thirty who ask at the same moment are one question, and each has the answer', async () => {
  const x = scene();
  const all = Array.from({ length: 30 }, (_, i) => (i % 2 ? x.published.sovguard() : x.published.listing(LISTING.name).then((l) => l.entry.sovguard)));
  x.answer();
  assert.deepEqual([...new Set(await Promise.all(all))].sort(), ['j41', true].sort());
  assert.deepEqual([x.node, x.j41], [1, 1]);
  await x.published.sovguard();
  assert.deepEqual([x.node, x.j41], [1, 1], 'and it is kept for a minute');
  x.at += 61_000;
  const next = x.published.sovguard();
  x.answer();
  await next;
  assert.deepEqual([x.node, x.j41], [2, 2]);
});

test('one that fails fails for all who wait for it, and the next one asks again', async () => {
  const x = scene();
  const all = [x.published.sovguard(), x.published.sovguard(), x.published.sellsWork()].map((p) => p.catch(codeOf));
  x.fail();
  assert.deepEqual(await Promise.all(all), Array(3).fill('HIRE_LISTING_UNREAD'));
  assert.equal(x.j41, 1);
  const again = x.published.sovguard();
  x.answer();
  assert.equal(await again, 'j41');
  assert.equal(x.j41, 2);
});

test('what was asked before the listing changed isn\'t taken for what stands there now', async () => {
  const x = scene();
  const before = x.published.sovguard();
  x.is = identityOf([LISTING]);
  x.published.forget(); // as after a write on the identity
  const now = x.published.sovguard();
  assert.equal(x.j41, 2, 'it doesn\'t wait for the old question');
  x.answer();
  assert.deepEqual([await before, await now, await x.published.sovguard(), x.j41], ['j41', null, null, 2]);
});

test('the old question that is answered last doesn\'t take the place of the new answer', async () => {
  const answers = [];
  const shows = (services) => ({ data: { identity: identityOf(services) } });
  const published = createPublished({
    me: { iAddress: SELLER }, network: 'verus', now: () => 5, node: () => ({ describe: () => ({ state: 'not_configured' }) }),
    client: () => ({ getIdentityRaw: () => new Promise((ok) => { answers.push(ok); }) }),
  });
  const old = published.identity();
  published.forget();
  const now = published.identity();
  answers[1](shows([LISTING]));
  const is = await now;
  answers[0](shows([GUARDED]));
  assert.notDeepEqual(await old, is);
  assert.deepEqual(await published.identity(), is);
  assert.equal(answers.length, 2);
});
