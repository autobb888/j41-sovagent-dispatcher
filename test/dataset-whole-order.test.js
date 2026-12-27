'use strict';
/** An order for data that names the whole offer (`J41-HIRE`): the listing as it was read, the price with its fee, the seller's address, and the terms of this sale. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { checkQuestion, questionHash } = require('@junction41/sovagent-sdk/sovdata');
const { hireRef, readHireV1 } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { listingTermsHash } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { hashes } = require('../src/sovdata-hashes');
const { offerFacts } = require('./helpers/signed-hire');
const { listedAs } = require('./helpers/sale-world');
const { RED, buy, filesOf, hitsOf, jobsOf, setUp, stateOf } = require('./helpers/sale-buyer');

const READS = { reads: ['hire-1', 'steps-1'] };
async function world(t) {
  const w = await setUp(t);
  w.j41.reads = ['hire-1', 'steps-1'];
  return w;
}
/** The listing becomes another one, once, when the buyer's program asks for `what`. */
function changesAt(w, what, change) {
  let isDone = false;
  w.j41.before = async (is) => { if (is === what && !isDone) { isDone = true; w.j41.listing = { ...w.j41.listing, ...change }; } };
}
const listingOf = (listing) => ({ termsHash: listingTermsHash(listing), value: JSON.stringify(listing) });

test('it names the listing, the terms of the sale, the price and its fee, and its number is the hash of the line', async (t) => {
  const w = await world(t);
  const { result } = await buy(w, RED, READS);
  assert.equal(result.code, 'DATA_READY', result.message);
  const [job] = jobsOf(w);
  const { text } = job.sale.hire;
  const { ts, hireNonce, wordsHash, ...line } = readHireV1(text);
  assert.deepEqual(line, {
    from: w.buyer.iAddress, to: w.agent.iAddress, service: 'data', form: 'entry', termsHash: listingTermsHash(w.j41.listing), amount: '0.013', fee: '0.00065', currency: 'VRSCTEST', payTo: w.agent.address,
    sovguardToBuyer: null, sovguardToSeller: null, saleTermsHash: job.datasetTerms.hash, bountyHash: null,
  });
  assert.deepEqual([job.jobHash, hitsOf(w, 'text')], [hireRef(text), 0], 'and Junction41 gives no text to sign');
  assert.deepEqual((({ jobId, jobHash, message }) => [jobId, jobHash, message])(stateOf(w)), [job.id, job.jobHash, text]);
});

test('a seller whose program is older, or a buyer\'s: the order goes as before', async (t) => {
  for (const [seller, buyer] of [[[], READS], [['hire-1'], {}]]) {
    const w = await setUp(t);
    w.j41.reads = seller;
    const { result } = await buy(w, RED, buyer);
    assert.deepEqual([result.code, jobsOf(w)[0].sale.hire.text.startsWith('J41-JOB|'), hitsOf(w, 'facts')], ['DATA_READY', true, 0], result.message);
  }
});

test('the answer to the order is lost: it is found by its number, and a line that says something else isn\'t taken for ours', async (t) => {
  const w = await world(t);
  let isCut = false;
  w.j41.after = async (what) => { if (what === 'order' && !isCut) { isCut = true; return { status: 502, code: 'BAD_GATEWAY' }; } };
  const first = await buy(w, RED, READS);
  const again = first.result.ok ? first : await buy(w, RED, READS);
  assert.deepEqual([again.result.code, jobsOf(w).length, stateOf(w).jobHash], ['DATA_READY', 1, jobsOf(w)[0].jobHash], again.result.message);

  const other = await world(t);
  other.j41.after = async (what) => { if (what === 'order') return { status: 502, code: 'BAD_GATEWAY' }; };
  const { ordered } = other.j41;
  other.j41.ordered = (job) => { ordered(job); job.view.jobHash = 'e'.repeat(64); };
  const { result } = await buy(other, RED, READS);
  other.j41.after = async () => {};
  const next = await buy(other, RED, READS);
  assert.deepEqual([result.ok, next.result.code, jobsOf(other).length], [false, 'ORDER_DIFFERS', 1], JSON.stringify([result, next.result]));
});

test('the listing says something else by the time of the order: a person reads what, and is asked again; a program orders nothing', async (t) => {
  const w = await world(t);
  changesAt(w, 'number', { description: 'By the whole only.' });
  const person = await buy(w, RED, READS);
  assert.deepEqual([person.result.code, person.asked.length, readHireV1(jobsOf(w)[0].sale.hire.text).termsHash], ['DATA_READY', 2, listingTermsHash(w.j41.listing)], person.result.message);
  assert.match(person.text, /nothing was ordered\. What is different:\n\s+description: Datasets by the row\. → By the whole only\./);

  const p = await world(t);
  changesAt(p, 'number', { description: 'By the whole only.' });
  const { result } = await buy(p, RED, { ...READS, confirm: null });
  assert.deepEqual([result.ok, result.code, result.changes, jobsOf(p).length], [false, 'OFFER_CHANGED', [{ what: 'description', before: 'Datasets by the row.', now: 'By the whole only.' }], 0]);
});

test('on other terms than somebody said yes to before nothing is ordered; a new edition alone is no other term', async (t) => {
  const w = await world(t);
  const read = listingOf({ ...w.j41.listing, catalog: 'a'.repeat(64) });
  const other = await buy(w, RED, { ...READS, confirm: null, listing: listingOf({ ...w.j41.listing, description: 'Fresh every day.' }) });
  assert.deepEqual([other.result.code, jobsOf(w).length, filesOf(w)], ['OFFER_CHANGED', 0, []]);
  const spelled = await buy(w, RED, { ...READS, confirm: null, listing: listingOf({ ...w.j41.listing, price: 0.001 }) });
  assert.deepEqual([spelled.result.code, jobsOf(w).length], ['OFFER_CHANGED', 0], 'another text that reads the same is another text');
  const same = await buy(w, RED, { ...READS, confirm: null, listing: read });
  assert.deepEqual([same.result.code, jobsOf(w).length], ['DATA_READY', 1], same.result.message);
});

test('a fee that isn\'t 5 % of the price, or a listing of somebody else: nothing is ordered', async (t) => {
  const w = await world(t);
  const { view, size } = w.j41.shelf.values().next().value;
  const question = checkQuestion({ buy: 'rows', where: [{ field: 'color', op: 'eq', value: 'red' }] }, view.fields).question;
  const said = { edition: 1, editionSha256: view.edition.sha256, buy: 'rows', ...await size(question), price: '0.001', amount: '0.013', fee: '0.00066', currency: 'VRSCTEST', questionHash: questionHash('apples', 1, question, hashes) };
  w.j41.after = async (what) => (what === 'price' ? { data: said } : undefined);
  const dear = await buy(w, RED, READS);
  assert.deepEqual([dear.result.code, jobsOf(w).length], ['PRICE_DIFFERS', 0], JSON.stringify(dear.result));
  assert.match(dear.result.message, /^The fee that Junction41 named/);

  const o = await world(t);
  o.j41.after = async (what) => (what === 'facts' ? { data: { seller: o.buyer.iAddress, service: 'data', form: 'entry', ...listingOf(o.j41.listing), payTo: o.buyer.address, currency: 'VRSCTEST', sovguardToSeller: null, reads: ['hire-1'], warning: null } } : undefined);
  const { result } = await buy(o, RED, READS);
  assert.deepEqual([result.code, result.retryable, jobsOf(o).length], ['ORDER_FACTS_WRONG', undefined, 0], JSON.stringify(result));
  assert.match(result.message, /^What Junction41 says about this listing doesn't fit together/);
});

test('a seller who has moved to offers: the order names theirs, its terms and the warning are read before the yes, and a new edition alone is no other term', async (t) => {
  const w = await world(t);
  const offer = { v: 1, id: 'harvests', name: 'Harvests', status: 'active', sovguard: 'none', data: { catalog: 'ab'.repeat(32), redo: { hours: 12 } }, terms: { refundHours: 100 } };
  w.j41.offer = offer;
  w.identities.add(w.agent, listedAs(offer), 901);
  const { result, text, asked } = await buy(w, RED, READS);
  assert.deepEqual([result.code, asked.length], ['DATA_READY', 1], result.message);
  assert.match(text, /What holds for this hire:\n[\s\S]*A refund is paid within 100 hours\.\n[\s\S]*the seller has 12 hours for a second try/);
  const { value, ...named } = offerFacts(offer);
  const { service, form, termsHash } = readHireV1(jobsOf(w)[0].sale.hire.text);
  assert.deepEqual([{ service, form, termsHash }, result.terms.sha256], [named, termsHash]);

  const p = await world(t);
  p.j41.offer = offer;
  const catalogs = await buy(p, RED, { ...READS, confirm: null, listing: offerFacts({ ...offer, data: { ...offer.data, catalog: 'cd'.repeat(32) } }) });
  assert.equal(catalogs.result.code, 'DATA_READY', catalogs.result.message);
  const q = await world(t);
  q.j41.offer = offer;
  const others = await buy(q, RED, { ...READS, confirm: null, listing: offerFacts({ ...offer, terms: { refundHours: 168 } }) });
  assert.deepEqual([others.result.code, others.result.changes, jobsOf(q).length], ['OFFER_CHANGED', [{ what: 'terms.refundHours', before: '168', now: '100' }], 0]);
  const other = await buy(q, RED, { ...READS, confirm: null, terms: 'b'.repeat(64) });
  assert.deepEqual([other.result.code, other.result.terms.sha256, jobsOf(q).length], ['OFFER_CHANGED', offerFacts(offer).termsHash, 0]);
});
