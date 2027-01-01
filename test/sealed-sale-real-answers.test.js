'use strict';
/**
 * Data and a skill, sold and bought here by both of our programs, against a stand-in for Junction41. A stand-in answers what its writer believed, so all of its answers are held
 * against the form of the real ones: Junction41's own server gave those to the same two programs, for some rows, a whole dataset, a skill, an order that was taken back, one that
 * was declined, and wrong data with both complaints (test/fixtures/real-answers/sealed-sale.shapes.json: which fields, of what type, and no value). A field or a type that the
 * stand-in gives and the server doesn't fails here.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const real = require('./fixtures/real-answers/sealed-sale.shapes.json');
const { both, named, notIn, shapeOf } = require('./helpers/answer-shapes');
const { createPurchaseScene, RED, BUYER } = require('./helpers/sealed-purchase-scene');
const { rowsTo } = require('./helpers/sale-world');

/** Requests that aren't about a sale, or whose answers are held against real ones elsewhere (real-answers.test.js). */
const ELSEWHERE = /^\w+ \/(v1\/(identity|keys|tx|me\/identity|reviews)|auth|chain)\b|\/(witness|payment-address|keys)$/;

/** The seller that the server was asked about has no name and says nothing of itself: both are null there. */
const NO_NAME = ['GET /v1/agents/:who: data.qualifiedName: string, and there null', 'GET /v1/services/:id: data.description: string, and there null'];

/** Everything that the stand-in answers while `t` runs, by request and side. */
function listen(t, url) {
  const seen = [];
  const fetch = globalThis.fetch;
  globalThis.fetch = async (to, init = {}) => {
    const answer = await fetch(to, init);
    const at = String(to?.url ?? to);
    if (answer.ok && url().some((u) => at.startsWith(u)) && /json/.test(answer.headers.get('content-type') ?? '')) {
      const path = at.replace(/^https?:\/\/[^/]+/, '');
      const by = JSON.stringify(init.headers instanceof Headers ? [...init.headers] : init.headers ?? {}).includes(BUYER) ? 'buyer' : 'seller';
      seen.push({ method: init.method ?? 'GET', path, by, answer: await answer.clone().json() });
    }
    return answer;
  };
  t.after(() => { globalThis.fetch = fetch; });
  return seen;
}

test('the form of an answer: what is new in it, and what may be missing', () => {
  const known = both(shapeOf({ a: 1, b: null, c: [{ d: 'x' }] }), shapeOf({ a: null, b: null, c: [{ d: 'x', e: { f: true } }] }));
  assert.deepEqual(known, { a: 'null|number', b: 'null', c: { '[]': { d: 'string', e: { f: 'boolean' } } } });
  assert.deepEqual([{ a: 2 }, { a: null, c: [] }, { c: [{ e: { f: false } }] }].flatMap((v) => notIn(shapeOf(v), known)), []);
  assert.deepEqual(notIn(shapeOf({ a: 'x', b: 1, c: [{ g: 1, e: { f: null } }], h: 1 }), known), [
    'a: string, and there null|number', 'b: number, and there null', 'c.[].e.f: null, and there boolean', 'c.[].g: isn\'t there', 'h: isn\'t there',
  ]);
  assert.deepEqual([both({ x: 'number' }, 'null'), notIn('null', { x: 'number', '?': 'null' }), notIn('null', { x: 'number' }, 'y')], [{ x: 'number', '?': 'null' }, [], ['y: null, and there an object']]);
});

test('the stand-in answers in no other form than Junction41 does', async (t) => {
  const urls = [];
  const seen = listen(t, () => urls);
  const wrong = await createPurchaseScene(t);
  urls.push(wrong.url, wrong.j41.url);
  const root = 'ab'.repeat(32);
  wrong.listedAs = ({ edition }) => ({ edition: { ...edition, rowsRoot: root } });
  const id = (await wrong.buy(RED)).result.jobId;
  await wrong.pay(id);
  assert.equal((await wrong.open(id)).result.code, 'DATA_WRONG');
  for (const [say, isLast] of [['wrong rows', false], ['wrong rows again', true]]) {
    assert.equal((await wrong.run(['dispute', 'one', id, '--reason', say, '--send-key'])).out?.ok, true);
    if (isLast) break;
    wrong.j41.askAgain(id);
    await wrong.program.poll();
    assert.equal((await wrong.open(id)).result.code, 'DATA_WRONG');
  }
  await wrong.program.poll();

  const x = await createPurchaseScene(t, { datasets: [{ id: 'apples', content: rowsTo(40), price: '0.001', wholePrice: '0.03' }] });
  urls.push(x.url, x.j41.url);
  const whole = (await x.buy({ whole: true })).result.jobId;
  await x.pay(whole);
  assert.equal((await x.open(whole)).result.code, 'DATA_OPENED');
  assert.equal((await x.run(['complete', 'one', whole])).out?.ok, true);
  await x.program.poll();
  const back = (await x.buy(RED, { isOnce: true, onNap: async () => {} })).result.jobId;
  const { poll } = x.program;
  x.program.poll = async () => {}; // the seller is away, else it would be ready before it is taken back
  assert.equal((await x.run(['cancel', 'one', back])).out?.ok, true);
  await poll();

  const mine = {};
  for (const one of seen) for (const [name, answer] of ELSEWHERE.test(`${one.method} ${one.path}`) ? [] : named(one)) mine[name] = both(mine[name], shapeOf(answer));
  const others = Object.entries(mine).flatMap(([name, shape]) => (real[name] ? notIn(shape, real[name]).map((is) => `${name}: ${is}`) : [`${name}: the server wasn't asked this`]));
  assert.deepEqual(others.filter((is) => !NO_NAME.includes(is)), []);
  for (const stage of ['requested, hired', 'accepted, sealed', 'delivered, released', 'disputed, released', 'completed, released', 'cancelled, closed']) assert.ok(mine[`a job for its buyer, ${stage}`], stage);
});
