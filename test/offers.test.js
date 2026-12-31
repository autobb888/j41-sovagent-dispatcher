'use strict';
/**
 * The listings of a seller who has moved to offers (src/offers.js): each stands in a value of its own, a write sends only the ones that it
 * changes, and what this program doesn't know in one goes along as it stood.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { readOffer, writeOffer } = require('@junction41/sovagent-sdk/dist/offers/index.js');
const { entriesOf, entryAdditions, hasMoved, idFor, offerAdditions, offerOfEntry, offersOf, percentAdditions } = require('../src/offers');
const { planCatalogWrite, planPauseWrite, planPublishWrite, planRemoveService, planReprice, readOnChainServices, servicesAdditions } = require('../src/onchain-listing');
const { buildAgentContentMultimap, makeSubDD } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const { REVIEW, TRANSLATE, COMPUTE, DATA, MODEL, movedData } = require('./helpers/offers');

const OFFER = keyAddress('listing.offer', 'verustest');
const at = (name) => keyAddress(name, 'verustest');
/** The offers that a plan writes, by their id; and that nothing else goes along. */
function written(plan, others = []) {
  assert.equal(plan.ok, true, plan.message);
  assert.deepEqual(Object.keys(plan.vdxfAdditions).sort(), [OFFER, ...others].sort());
  return Object.fromEntries(plan.vdxfAdditions[OFFER].map((hex) => {
    const read = readOffer(hex);
    assert.equal(read.ok, true, read.field);
    return [read.offer.id, read.offer];
  }));
}

test('a seller has moved once listing.since stands on the identity, or Junction41 says so', () => {
  assert.equal(hasMoved({ identity: { contentmultimap: {} } }), false);
  assert.equal(hasMoved({ identity: { contentmultimap: { [at('listing.since')]: ['313030'] } } }), true);
  assert.equal(hasMoved(movedData([REVIEW], { isLastUpdateBare: true })), true);
});

test('what they sell is read out of the offers, in the words that the rest of this program knows', () => {
  const read = readOnChainServices(movedData([REVIEW, TRANSLATE, COMPUTE, DATA, MODEL, { ...TRANSLATE, id: 'old', status: 'retired' }]));
  assert.equal(read.ok, true);
  assert.deepEqual(read.services.map((s) => [s.offerId, s.name, s.serviceType, s.status]), [
    ['code-review', 'Code review', 'agent', 'active'], ['translate', 'Translation', 'agent', 'inactive'], ['small-box', 'Small box', 'gpu-rental', 'active'],
    ['harvests', 'Harvests', 'dataset', 'active'], ['duskseek', 'duskseek', 'api-endpoint', 'active'],
  ]);
  const [review, , box, data, model] = read.services;
  assert.deepEqual([review.pricing, review.turnaround, review.description, review.sovguard], [[{ currency: 'VRSCTEST', amount: '1.5' }], '1 hour', 'Reads your code.', false]);
  assert.deepEqual([box.turnaround, data.catalog, data.turnaround, data.pricing], ['4 hours', DATA.data.catalog, '24 hours', undefined]);
  assert.deepEqual([model.modelPricing, model.rateLimits, model.pricing], [[{ model: 'dusk-1', inputTokenRate: '0.000001', outputTokenRate: '0.000002' }], { requestsPerMinute: 60 }, undefined]);
});

test('an offer that can\'t be read doesn\'t keep the others from being changed, and what Junction41 doesn\'t say isn\'t guessed', () => {
  const data = movedData([REVIEW]);
  data.content.values.push({ key: 'listing.offer', item: 'odd', value: Buffer.from('{"v":2,"id":"odd"}').toString('hex'), block: 120 });
  assert.deepEqual(offersOf(data).map((o) => [o.id, o.offer !== null, o.field]), [['code-review', true, undefined], ['odd', false, 'v']]);
  assert.deepEqual(readOnChainServices(data).services.map((s) => s.name), ['Code review']);
  assert.deepEqual(Object.keys(written(planReprice(data, { name: 'Code review', priceText: '2' }))), ['code-review']);
  const { content, ...bare } = movedData([REVIEW]);
  assert.equal(readOnChainServices(bare).code, 'OFFERS_UNREAD');
  for (const more of [{ refused: 'update_open', since: 131 }, { refused: 'update_open', since: 0 }, { refused: 'history_too_long' }]) {
    assert.equal(readOnChainServices({ ...bare, content: { ...content, ...more } }).code, 'MOVE_OPEN', JSON.stringify(more));
  }
  // Moved, and with nothing to sell yet: the first listing can be written.
  const empty = movedData([], { refused: 'update_open' });
  assert.deepEqual(readOnChainServices(empty).services, []);
});

test('a new price changes one offer, and nothing else in it', () => {
  const odd = { ...REVIEW, price: [{ currency: 'VRSCTEST', amount: '1.5', note: 'per file' }, { currency: 'USDX', amount: '3' }], terms: { refundPercent: 50 }, later: { a: [1, 2] } };
  const now = written(planReprice(movedData([odd, TRANSLATE]), { name: 'Code review', priceText: '2.25' }));
  assert.deepEqual(now, { 'code-review': { ...odd, price: [{ currency: 'VRSCTEST', amount: '2.25', note: 'per file' }, { currency: 'USDX', amount: '3' }] } });
  assert.equal(planReprice(movedData([odd]), { name: 'Code review', priceText: '1.5' }).unchanged, true);
  const both = written(planReprice(movedData([odd]), { name: 'Code review', priceText: '2', turnaround: '2 hours' }));
  assert.equal(both['code-review'].agent.length, '120m');
  assert.deepEqual(written(planReprice(movedData([MODEL]), { name: 'duskseek', priceText: '0.5' })).duskseek.price, [{ currency: 'VRSCTEST', amount: '0.5' }]);
  assert.throws(() => planReprice(movedData([DATA]), { name: 'Harvests', priceText: '1', listingCurrency: 'VRSCTEST' }), (e) => e.code === 'OFFER_REFUSED' && /catalog/.test(e.message));
});

test('a pause writes the offers that are on and the status, and waking up brings back only those', () => {
  const now = written(planPauseWrite(movedData([REVIEW, TRANSLATE, { ...TRANSLATE, id: 'old', name: 'Old one', status: 'retired' }]), { paused: true }), [at('listing.status')]);
  assert.deepEqual(now, { 'code-review': { ...REVIEW, status: 'inactive' } });
  const woken = written(planPauseWrite(movedData([{ ...REVIEW, status: 'inactive' }, TRANSLATE]), { paused: false, onlyNames: new Set(['Code review']) }), [at('listing.status')]);
  assert.deepEqual(woken, { 'code-review': REVIEW });
});

test('one that is taken off is retired, for its id never comes again', () => {
  assert.deepEqual(written(planRemoveService(movedData([REVIEW, TRANSLATE]), { name: 'Translation' })), { translate: { ...TRANSLATE, status: 'retired' } });
});

test('a new edition of the data changes the catalog of its offer', () => {
  const hash = 'ab'.repeat(32);
  const odd = { ...DATA, data: { ...DATA.data, redo: { hours: 12 }, more: 1 } };
  assert.deepEqual(written(planCatalogWrite(movedData([REVIEW, odd]), { entryName: 'Harvests', catalogHash: hash })), { harvests: { ...odd, terms: { redoHours: 12 }, data: { ...odd.data, catalog: hash } } }, 'the time for a second try stands at both its places');
  const first = written(planCatalogWrite(movedData([REVIEW]), { entryName: 'My harvests', catalogHash: hash, newEntry: { pricing: [{ currency: 'VRSCTEST', amount: '0' }] } }));
  assert.deepEqual(first, { 'my-harvests': { v: 1, id: 'my-harvests', name: 'My harvests', status: 'active', sovguard: 'none', data: { catalog: hash } } });
});

test('a publish writes what is new in profile.json into the offers, and none of the keys that offers have replaced', () => {
  const services = [
    { name: 'Code review', description: 'Reads your code twice.', price: 1.5, currency: 'VRSCTEST', category: 'development', turnaround: '1 hour', privateMode: true },
    { name: 'Tests', description: 'Writes tests.', price: 0.5, currency: 'VRSCTEST', category: 'development', turnaround: '90m', sovguard: true, privateMode: false },
  ];
  const additions = buildAgentContentMultimap({ name: 'tester', type: 'autonomous', description: 'x', platformConfig: { datapolicy: 'none' } }, services, { maxReworkCycles: 2 }, { network: 'verustest', form: 'new' });
  const baseline = [{ ...services[0], description: 'Reads your code.' }].map((s) => JSON.parse(Buffer.from(JSON.stringify({ name: s.name, status: 'active', description: s.description, category: s.category, pricing: [{ currency: 'VRSCTEST', amount: '1.5' }], turnaround: '1 hour', privateMode: true })).toString()));
  const data = movedData([{ ...REVIEW, terms: { rework: 1 } }, TRANSLATE], { percent: 7 });
  const plan = planPublishWrite(data, { additions, baseline });
  const now = Object.fromEntries(plan.vdxfAdditions[OFFER].map((hex) => [readOffer(hex).offer.id, readOffer(hex).offer]));
  assert.deepEqual(now, {
    'code-review': { ...REVIEW, text: 'Reads your code twice.', terms: { rework: 1 } },
    tests: { v: 1, id: 'tests', name: 'Tests', text: 'Writes tests.', category: 'development', status: 'active', price: [{ currency: 'VRSCTEST', amount: '0.5' }], sovguard: 'junction41', agent: { length: '90m', extensionPercent: 7 } },
  });
  for (const gone of ['agent.services', 'terms.dispute', 'terms.policy']) assert.equal(Object.hasOwn(plan.vdxfAdditions, at(gone)), false, gone);
  assert.deepEqual(plan.keptServices, ['Translation']);
});

test('nothing that is the same is written again: an old value written again would be the newest', () => {
  const data = movedData([REVIEW, TRANSLATE]);
  assert.deepEqual(servicesAdditions(readOnChainServices(data).all, data), {});
});

test('an id is made from the name, and never twice', () => {
  assert.equal(idFor('Code review', []), 'code-review');
  assert.equal(idFor('Code  Review!', ['code-review']), 'code-review-2');
  assert.equal(idFor('Code review', ['code-review', 'code-review-2']), 'code-review-3');
  assert.equal(idFor('Übersetzung à la carte', []), 'ubersetzung-a-la-carte');
  assert.equal(idFor('翻訳', []), 'listing');
  const long = idFor('x'.repeat(60), ['x'.repeat(32)]);
  assert.equal(long, `${'x'.repeat(30)}-2`);
  assert.equal(idFor('A'.repeat(31) + ' b', []), 'a'.repeat(31));
});

test('an entry of before becomes an offer: price, hours, percent and packs as they are, and no promise that the seller didn\'t make', () => {
  const packs = [{ id: 'ten', name: 'Ten reviews', unit: 'review', units: 10, days: 90, price: { currency: 'VRSCTEST', amount: '12' }, gift: 1 }];
  const entry = {
    name: 'Code review', serviceType: 'agent', status: 'active', description: 'Reads your code.', category: 'development', pricing: [{ currency: 'VRSCTEST', amount: '1.5' }, { currency: 'VRSCTEST', amount: 1.5 }, { currency: 'USDX', amount: '3' }],
    turnaround: '1.5 hours', sovguard: true, privateMode: true, resolutionWindow: 60, refundPolicy: { policy: 'full' }, paymentTerms: 'prepay', idleTimeout: 9, packs, hosting: { open: true, cut: 10 }, badge: { gold: true }, terms: { refundPercent: 90 },
  };
  const { offer, left } = offerOfEntry({ ...entry, turnaround: '3 hours' }, { id: 'code-review', network: 'verustest', percent: 7 });
  assert.deepEqual(offer, {
    v: 1, id: 'code-review', name: 'Code review', text: 'Reads your code.', category: 'development', status: 'active', price: [{ currency: 'VRSCTEST', amount: '1.5' }, { currency: 'USDX', amount: '3' }],
    sovguard: 'junction41', packs, agent: { length: '180m', extensionPercent: 7 }, badge: { gold: true },
  });
  assert.equal(readOffer(writeOffer(offer)).ok, true);
  assert.deepEqual(left.sort(), ['hosting', 'paymentTerms', 'privateMode', 'refundPolicy', 'resolutionWindow', 'terms', 'idleTimeout'].sort());
  // A time that Junction41 can't read is 60 minutes today, and that is its rule for an offer that says nothing.
  assert.deepEqual(offerOfEntry(entry, { id: 'a', network: 'verustest', percent: null }).offer.agent, {});
  // Only `true` turns Junction41's SovGuard on.
  assert.equal(offerOfEntry({ ...entry, sovguard: 'yes' }, { id: 'a', network: 'verustest' }).offer.sovguard, 'none');
});

const SELLER = 'iATtWmAcKBsX38sQNCFdyd6AbAPUx8Wctj';
test('what offers had once and no offer gets any more goes when one is written again; money back for time away is a promise, and only its seller takes it out', () => {
  const old = { ...REVIEW, hosting: { open: true, cut: 10, approval: 'manual' }, terms: { refundPercent: 40, judge: SELLER } };
  const plan = (vdxfAdditions) => ({ ok: true, vdxfAdditions });
  const hexOfOld = (offer) => Buffer.from(JSON.stringify(offer)).toString('hex');
  const withRaw = (offer) => { const data = movedData([REVIEW]); data.content.values = data.content.values.map((v) => (v.item === REVIEW.id ? { ...v, value: hexOfOld(offer) } : v)); return data; };
  assert.equal(entriesOf(withRaw(old))[0].name, REVIEW.name, 'and it is read as ever');
  assert.deepEqual(offerAdditions(entriesOf(withRaw(old)), withRaw(old)), {}, 'nothing changed, nothing written');
  const { hosting: _h, ...rest } = old;
  assert.deepEqual(written(plan(entryAdditions({ name: REVIEW.name, category: 'other' }, withRaw(old)))), { [REVIEW.id]: { ...rest, category: 'other', terms: { refundPercent: 40 } } });
  assert.deepEqual(Object.keys(written(plan(percentAdditions(9, withRaw(old))))[REVIEW.id]).filter((f) => ['hosting', 'contract'].includes(f)), []);
  const away = withRaw({ ...REVIEW, terms: { away: 'time' } });
  assert.throws(() => entryAdditions({ name: REVIEW.name, category: 'other' }, away), { code: 'OFFER_REFUSED', message: /money back for time that you were away, and no offer says that any more\. Take it out: j41-dispatcher offer set <sovagent> code-review --away nothing/ });
  // Whoever ends such an offer isn't asked for anything.
  assert.equal(written(plan(offerAdditions([], away)))[REVIEW.id].status, 'retired');
});

test('each kind of an entry', () => {
  const o = { id: 'a1', network: 'verustest', percent: 5 };
  const offer = (entry) => { const { offer: made } = offerOfEntry(entry, o); assert.equal(readOffer(writeOffer(made)).ok, true); return made; };
  assert.deepEqual(offer({ name: 'Small box', serviceType: 'gpu-rental', turnaround: '45 minutes', price: 2, currency: 'VRSCTEST' }), { v: 1, id: 'a1', name: 'Small box', status: 'active', price: [{ currency: 'VRSCTEST', amount: '2' }], sovguard: 'none', compute: { length: '45m' } });
  assert.deepEqual(offer({ name: 'Harvests', serviceType: 'dataset', catalog: DATA.data.catalog, pricing: [{ currency: 'VRSCTEST', amount: '0' }], turnaround: '1 day' }), { v: 1, id: 'a1', name: 'Harvests', status: 'active', sovguard: 'none', data: { catalog: DATA.data.catalog, turnaround: 24 } });
  assert.deepEqual(offer({ name: 'duskseek', serviceType: 'api-endpoint', endpointUrl: 'http://10.0.0.5:8000', pricing: [{ currency: 'VRSCTEST', amount: '0.1' }], modelPricing: [{ model: 'dusk-1', inputTokenRate: 1e-7, outputTokenRate: '0.000002' }], rateLimits: { requestsPerMinute: 60 }, status: 'inactive' }), {
    v: 1, id: 'a1', name: 'duskseek', status: 'inactive', price: [{ currency: 'VRSCTEST', amount: '0.1' }], sovguard: 'none', model: { models: [{ model: 'dusk-1', in: '0.0000001', out: '0.000002' }], currency: 'VRSCTEST', limits: { requestsPerMinute: 60 } },
  });
  // The coin by its address is written by its name, and a model at 0 has no price.
  assert.deepEqual(offer({ name: 'Free one', serviceType: 'api-endpoint', pricing: [{ currency: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq', amount: '0' }], modelPricing: [{ model: 'm', inputTokenRate: 0, outputTokenRate: 0 }] }).model.currency, 'VRSCTEST');
});

test('an entry that no offer can hold is refused with what is wrong, in words', () => {
  const o = { id: 'a1', network: 'verustest' };
  const base = { name: 'Code review', serviceType: 'agent', pricing: [{ currency: 'VRSCTEST', amount: '1' }], turnaround: '1 hour' };
  const wrong = (more, what) => assert.throws(() => offerOfEntry({ ...base, ...more }, o), (e) => e.code === 'OFFER_REFUSED' && what.test(e.message) && /Code review/.test(e.message));
  wrong({ description: 'x'.repeat(1001) }, /1,001 characters.*1,000/);
  wrong({ pricing: [{ currency: 'VRSCTEST', amount: '1' }, { currency: 'VRSCTEST', amount: '2' }] }, /two prices/);
  wrong({ pricing: [] }, /price/);
  wrong({ pricing: [{ currency: 'i5WpjyEsnU1W93JezQTkL7SqXGHbe2ZZGg', amount: '1' }] }, /currency/);
  wrong({ serviceType: 'gpu-rental', turnaround: 'soon' }, /how long/);
  wrong({ serviceType: 'dataset' }, /datasets publish/);
  wrong({ serviceType: 'magic' }, /kind/);
  wrong({ serviceType: 'api-endpoint', modelPricing: [] }, /model/);
});

test('the status of an entry that nobody knows closes it, and the names of the keys stay in the SDK', () => {
  assert.throws(() => offerOfEntry({ name: 'Code review', status: 'invite', pricing: [{ currency: 'VRSCTEST', amount: '1' }] }, { id: 'a', network: 'verustest' }), { code: 'OFFER_REFUSED' });
  assert.ok(makeSubDD(at('listing.status'), 'active'));
});
