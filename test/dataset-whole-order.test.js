'use strict';
/**
 * An order for data names the whole offer: the listing as it was read, the price with its fee, and whom it pays. On other terms than those nothing is ordered. The last two tests
 * are about orders from before every hire was sealed, which named the same in a line of their own (`J41-HIRE`).
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { hireRef, readHireV1 } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { listingTermsHash } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { createPurchaseScene, RED, BUYER, SELLER } = require('./helpers/sealed-purchase-scene');
const { offerFacts } = require('./helpers/signed-hire');
const { RED: RED_THEN, buy, goOn, hitsOf, jobsOf, setUp, stateOf } = require('./helpers/sale-buyer');

const jobsIn = (x) => [...x.j41.jobs.values()];
const listingOf = (listing) => ({ termsHash: listingTermsHash(listing), value: JSON.stringify(listing) });

test('it names the listing, the price and its fee, whom it pays, and its number is that of the line', async (t) => {
  const x = await createPurchaseScene(t);
  const { result } = await x.buy(RED);
  assert.equal(result.code, 'DATA_READY', result.message);
  const [{ line, text, ref }] = jobsIn(x);
  assert.deepEqual([line.from, line.to, line.service, line.form, line.termsHash, line.amount, line.fee, line.currency, line.payTo, line.payment], [BUYER, SELLER, 'orchard', 'entry', listingTermsHash(x.listing), '0.02', '0.001', 'VRSCTEST', SELLER, 'prepay']);
  assert.deepEqual([line.sovguardToBuyer, line.sovguardToSeller, x.states()[0].jobHash], [null, null, ref]);
  assert.doesNotMatch(text, /apples|red|20 rows/, 'and nothing of what is bought');
});

test('the listing says something else by the time of the order: a person reads what, and is asked again', async (t) => {
  const x = await createPurchaseScene(t);
  let isDone = false;
  x.front = async ({ at }) => { // Junction41 knows the listing of now, and takes no order that names another one
    if (at !== 'POST /v1/jobs' || isDone) return undefined;
    isDone = true;
    x.relist({ description: 'By the whole only.' });
    x.clock += 61_000; // so long what was read of a seller holds
    return { status: 409, code: 'OFFER_CHANGED' };
  };
  const person = await x.buy(RED);
  assert.deepEqual([person.result.code, person.asked.length, jobsIn(x)[0].line.termsHash], ['DATA_READY', 2, listingTermsHash({ ...x.listing, description: 'By the whole only.' })], person.result.message);
  assert.match(person.text, /nothing was ordered\. What is different:\n\s+description: Datasets by the row\. → By the whole only\./);
});

test('on other terms than somebody said yes to before nothing is ordered; a new edition alone is no other term', async (t) => {
  const x = await createPurchaseScene(t);
  const other = await x.buy(RED, { confirm: null, listing: listingOf({ ...x.listing, description: 'Fresh every day.' }) });
  assert.deepEqual([other.result.ok, other.result.code, other.result.changes, jobsIn(x).length, x.files()], [false, 'OFFER_CHANGED', [{ what: 'description', before: 'Fresh every day.', now: 'Datasets by the row.' }], 0, []]);
  const spelled = await x.buy(RED, { confirm: null, listing: listingOf({ ...x.listing, price: 0 }) });
  assert.deepEqual([spelled.result.code, jobsIn(x).length], ['OFFER_CHANGED', 0], 'another text that reads the same is another text');
  const same = await x.buy(RED, { confirm: null, listing: listingOf({ ...x.listing, catalog: 'a'.repeat(64) }) });
  assert.deepEqual([same.result.code, jobsIn(x).length], ['DATA_READY', 1], same.result.message);
});

test('a seller who has moved to offers: the order names theirs, its terms are read before the yes, and a new edition alone is no other term', async (t) => {
  const offer = { v: 1, id: 'harvests', name: 'Harvests', status: 'active', sovguard: 'none', data: { catalog: 'ab'.repeat(32), redo: { hours: 12 } }, terms: { refundHours: 100 } };
  const x = await createPurchaseScene(t, { listing: offer });
  const { result, text, asked } = await x.buy(RED);
  assert.deepEqual([result.code, asked.length], ['DATA_READY', 1], result.message);
  assert.match(text, /What holds for this hire:\n[\s\S]*A refund is paid within 100 hours\.\n[\s\S]*the seller has 12 hours for a second try/);
  const { value, ...named } = offerFacts(offer);
  const { service, form, termsHash } = jobsIn(x)[0].line;
  assert.deepEqual([{ service, form, termsHash }, result.terms.sha256], [named, termsHash]);

  const p = await createPurchaseScene(t, { listing: offer });
  const others = await p.buy(RED, { confirm: null, listing: offerFacts({ ...offer, terms: { refundHours: 168 } }) });
  assert.deepEqual([others.result.code, others.result.changes, jobsIn(p).length], ['OFFER_CHANGED', [{ what: 'terms.refundHours', before: '168', now: '100' }], 0]);
  const other = await p.buy(RED, { confirm: null, terms: 'b'.repeat(64) });
  assert.deepEqual([other.result.code, other.result.terms.sha256, jobsIn(p).length], ['OFFER_CHANGED', offerFacts(offer).termsHash, 0]);
  const catalogs = await p.buy(RED, { confirm: null, listing: offerFacts({ ...offer, data: { ...offer.data, catalog: 'cd'.repeat(32) } }) });
  assert.equal(catalogs.result.code, 'DATA_READY', catalogs.result.message);
});

// ── from before ─────────────────────────────────────────────────────────────

async function worldThen(t) {
  const w = await setUp(t);
  w.j41.reads = ['hire-1', 'steps-1'];
  return w;
}
const stopped = { reads: ['hire-1', 'steps-1'], onNap: () => { throw new Error('stopped'); } };

test('an order from before that names the offer goes on, also where the answer to it was lost: it is found by its number', async (t) => {
  const w = await worldThen(t);
  let isCut = false;
  w.j41.after = async (what) => { if (what === 'order' && !isCut) { isCut = true; return { status: 502, code: 'BAD_GATEWAY' }; } };
  const { result } = await buy(w, RED_THEN, stopped);
  assert.equal(result.ok, false);
  const again = await goOn(w, RED_THEN);
  const [{ id, jobHash, sale }] = jobsOf(w);
  assert.deepEqual([again.result.code, jobsOf(w).length, stateOf(w).jobId, stateOf(w).jobHash], ['DATA_READY', 1, id, jobHash], again.result.message);
  assert.deepEqual([jobHash, stateOf(w).message, readHireV1(sale.hire.text).to], [hireRef(sale.hire.text), sale.hire.text, w.agent.iAddress]);
  assert.equal(hitsOf(w, 'text'), 0);
});

test('a line that says something else isn\'t taken for ours', async (t) => {
  const w = await worldThen(t);
  w.j41.after = async (what) => { if (what === 'order') return { status: 502, code: 'BAD_GATEWAY' }; };
  const { ordered } = w.j41;
  w.j41.ordered = (job) => { ordered(job); job.view.jobHash = 'e'.repeat(64); };
  const { result } = await buy(w, RED_THEN, stopped);
  w.j41.after = async () => {};
  const next = await goOn(w, RED_THEN);
  assert.deepEqual([result.ok, next.result.code, jobsOf(w).length], [false, 'ORDER_DIFFERS', 1], JSON.stringify([result, next.result]));
});
