'use strict';
/** What a sovagent shows on the chain is asked for once for all who want it at the same moment (published.js). */
const test = require('node:test');
const assert = require('node:assert/strict');
const { READS_ORDERS } = require('@junction41/sovagent-sdk/dist/hires/order.js');
const { READS } = require('../src/app-id');
const { WORDS } = require('../src/sealed-hires/can-take');
const { TAKEN, createKindsThere } = require('../src/sealed-hires/kinds');
const { createPublished } = require('../src/sealed-hires/published');
const { textAdditions } = require('../src/onchain-listing');
const { identityOf, LISTING, NETWORK, SELLER } = require('./helpers/sealed-seller-scene');

const GUARDED = { ...LISTING, sovguard: true };

/** A node and Junction41 that show `x.is`, count who asks, and answer when `x.answer()` or `x.fail()` is called. */
function scene({ request, ...more } = {}) {
  const waiting = [];
  const x = { is: identityOf([GUARDED]), node: 0, j41: 0, at: 1_000_000 };
  const when = (answer) => new Promise((ok, no) => { waiting.push({ ok: () => ok(answer), no }); });
  x.published = createPublished({
    me: { iAddress: SELLER }, network: 'verustest', now: () => x.at,
    node: () => ({ describe: () => ({ state: 'configured' }), getIdentityNow: () => { x.node += 1; return when({ identity: x.is }); } }),
    client: () => ({ request, getIdentityRaw: () => { x.j41 += 1; return when({ data: { identity: x.shown ?? x.is } }); } }),
    ...more,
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
  assert.deepEqual([x.node, x.j41], [2, 1], 'then the node is asked again, and Junction41 only where it shows something else');
});

test('one that fails fails for all who wait for it, and the next one asks again', async () => {
  const x = scene();
  const all = [x.published.sovguard(), x.published.sovguard(), x.published.sells()].map((p) => p.catch(codeOf));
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

/** As `scene`, and everybody answers at once. */
function quick(more) {
  const x = scene(more);
  const look = x.published;
  x.published = Object.fromEntries(Object.entries(look).map(([name, ask]) => [name, async (...a) => {
    const its = Promise.resolve(ask(...a));
    let isDone = false;
    its.catch(() => {}).finally(() => { isDone = true; });
    while (!isDone) { x.answer(); await new Promise((go) => { setImmediate(go); }); }
    return its;
  }]));
  return x;
}

test('what Junction41 showed holds as long as the node shows the same: it gives ten answers a minute, for all sovagents behind one address', async () => {
  const x = quick();
  for (let i = 0; i < 100; i++) { // an order every 6 seconds
    assert.equal(await x.published.sovguard(), 'j41');
    x.at += 6000;
  }
  assert.deepEqual([x.node, x.j41], [10, 1]);
  x.is = identityOf([LISTING]);
  x.at += 60_000;
  assert.equal(await x.published.sovguard(), null, 'the node shows another one, so Junction41 is asked');
  assert.equal(x.j41, 2);
  x.at += 11 * 60_000;
  await x.published.sovguard();
  assert.equal(x.j41, 3, 'and after ten minutes in any case');
});

test('while the two differ Junction41 is asked again, but not for each order that comes', async () => {
  const x = quick();
  x.shown = identityOf([LISTING]);
  for (let i = 0; i < 30; i++) { // one a second
    await assert.rejects(x.published.listing(LISTING.name), { code: 'HIRE_LISTING_UNSURE' });
    x.at += 1000;
  }
  assert.ok(x.j41 >= 2 && x.j41 <= 3, `${x.j41} times in half a minute`);
  x.shown = null;
  x.at += 15_000;
  assert.equal((await x.published.listing(LISTING.name)).entry.sovguard, true, 'it caught up, and the node shows what it showed before');
});

test('orders that name terms which nobody has cost Junction41 nothing', async () => {
  const x = quick();
  for (let i = 0; i < 60; i++) {
    await x.published.listing(LISTING.name, { termsHash: 'f'.repeat(64) });
    x.at += 1000;
  }
  assert.equal(x.j41, 1);
});

const DATA = { name: 'films', description: 'Films', price: '0', currency: 'VRSCTEST', status: 'active', serviceType: 'dataset' };
const RENTAL = { ...DATA, name: 'gpu', price: '1', serviceType: 'gpu-rental' };

test('a listing counts by its kind: only what this program does, and only once Junction41 takes it sealed too', async () => {
  let kinds = null;
  let asked = 0;
  const request = async (method, path) => { assert.equal(`${method} ${path}`, 'GET /v1/version'); asked += 1; return { version: '1', ...(kinds && { sealedKinds: kinds }) }; };
  const at = { now: 1_000_000 };
  const x = quick({ takes: ['work', 'data'], kindsThere: createKindsThere({ now: () => at.now }), request });
  const later = () => { x.at += 61_000; at.now += 61_000; };
  await x.published.sells();
  assert.equal(asked, 0, 'for work nobody has to say it');

  x.is = identityOf([DATA]);
  later();
  assert.deepEqual([await x.published.sells(), await x.published.listing('films'), asked], [false, null, 1], 'a server from before has no such list');
  kinds = ['agent'];
  later();
  assert.deepEqual([await x.published.sells(), asked], [false, 2]);
  kinds = ['agent', 'dataset'];
  later();
  assert.deepEqual([await x.published.sells(), (await x.published.listing('films')).entry.name, asked], [true, 'films', 3]);
  kinds = [];
  later();
  assert.deepEqual([await x.published.sells(), asked], [true, 3], 'what was there once isn\'t asked for again');

  x.is = identityOf([RENTAL]);
  kinds = ['agent', 'dataset', 'gpu-rental'];
  later();
  assert.equal(await x.published.sells(), false, 'nobody here would hand it over');
  x.is = identityOf([RENTAL, { ...DATA, status: 'inactive' }]);
  later();
  assert.equal(await x.published.sells(), false);
});

test('Junction41 doesn\'t say what it takes: nothing counts just now, and nobody hears that nothing is for sale', async () => {
  const x = quick({ takes: ['work', 'data'], kindsThere: createKindsThere(), request: async () => { throw Object.assign(new Error('busy'), { code: 'RATE_LIMITED' }); } });
  x.is = identityOf([DATA]);
  await assert.rejects(x.published.sells(), { code: 'HIRE_LISTING_UNREAD', why: 'RATE_LIMITED' });
});

test('the words of this program are those of the kinds that it takes', () => {
  const said = [...READS, ...WORDS].filter((word) => Object.values(READS_ORDERS).includes(word)); // WORDS: only while a computer or a model is there
  assert.deepEqual(said.sort(), TAKEN.filter((kind) => kind !== 'work').map((kind) => READS_ORDERS[kind]).sort());
});

test('whom it takes hires from is asked for each order at the node alone, and both have to say it', async () => {
  const x = quick();
  const invite = (services, status) => ({ ...identityOf(services), contentmultimap: { ...identityOf(services).contentmultimap, ...textAdditions('listing.status', status, { network: NETWORK, form: 'new' }) } });
  assert.deepEqual(await x.published.salesStatus(), { status: null, present: false, unparseable: false, unread: false });
  x.at += 1;
  const asked = [x.node, x.j41];
  await x.published.salesStatus();
  assert.deepEqual([x.node, x.j41], [asked[0] + 1, asked[1]]);
  x.is = invite([LISTING], 'invite'); // a moment later it counts already
  x.at += 1;
  assert.equal((await x.published.salesStatus()).status, 'invite');
  x.shown = identityOf([LISTING]);
  x.at += 11 * 60_000;
  await assert.rejects(x.published.salesStatus(), { code: 'HIRE_LISTING_UNSURE' });
});
