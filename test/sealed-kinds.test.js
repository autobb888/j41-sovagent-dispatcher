'use strict';
/** Where a sealed order goes by what was hired: a sovagent's work, or another kind that has a part of its own (seller.js: `ways`). */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { listingTermsHash, orderText } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { createSealedService } = require('../src/sealed-hires/service');
const { dispatcher, until } = require('./helpers/sealed-dispatcher');

const DATA = { name: 'films', description: 'Films', price: '0', currency: 'VRSCTEST', status: 'active', serviceType: 'dataset' };
const ORDER = orderText('data', { v: 3, dataset: 'films', edition: 1 });
const lineOf = (listing, more = {}) => ({ service: listing.name, termsHash: listingTermsHash(listing), form: 'entry', ...more });

/** A part of the program for data that only writes down what it gets, and says yes or no as `is.answers` says. */
function dataPart() {
  const is = { got: [], tools: null, answers: true, no: null };
  is.make = () => (tools) => {
    is.tools = tools;
    const note = (what) => async (hire, x) => { is.got.push([what, hire.jobId, x.status ?? x.text]); };
    return {
      begin: async (hire, job) => { await note('begin')(hire, job); if (is.answers) await tools.answer(hire); },
      goOn: note('goOn'), over: note('over'), came: note('came'), no: (code) => is.no?.(code) ?? null,
    };
  };
  return is;
}
const world = (t, data, o = {}) => dispatcher(t, { listing: DATA, takes: ['work', 'data'], ways: { data: data.make }, sealedKinds: ['agent', 'dataset'], ...o });

test('an order for data goes to the part for data and starts no worker, and is there again after a restart', async (t) => {
  const data = dataPart();
  data.answers = false;
  const d = await world(t, data);
  const [one] = d.sovagents;
  const { mine, job } = await d.order(one, ORDER, { kind: 'data', ...lineOf(DATA) });
  await d.poll();
  await until(() => data.got.length === 1);
  assert.deepEqual(data.got, [['begin', job.id, 'requested']]);
  assert.equal(job.accepted, false, 'only the part for data says yes');
  const hire = d.service.of(one).sealed.open(mine.ref);
  assert.deepEqual([hire.kind, hire.orderText()], ['data', ORDER]);

  await d.service.stop();
  data.answers = true;
  d.service = d.make();
  await d.service.announce();
  await d.poll();
  await until(() => job.accepted);
  d.j41.pay(job.id);
  await d.poll();
  await until(() => data.got.some(([what]) => what === 'goOn'));
  job.status = 'completed';
  await d.poll();
  await until(() => data.got.some(([what]) => what === 'over'));
  assert.deepEqual([d.starts.length, d.j41.hits.filter((h) => /worker-attached|attestation/.test(h.path)).length], [0, 0]);
});

test('a text of another kind isn\'t taken: a data order in the words of a hire for work', async (t) => {
  const data = dataPart();
  data.no = (code) => async () => { data.got.push(['no', code]); return { reason: 'terms_invalid' }; };
  const d = await world(t, data);
  const { job } = await d.order(d.sovagents[0], 'Send me all films.', { kind: 'work', ...lineOf(DATA) });
  await d.poll();
  await until(() => data.got.length === 1);
  assert.deepEqual(data.got, [['no', 'HIRE_ORDER_FORM']]);
  assert.equal(job.accepted, false);
});

test('SovGuard isn\'t asked about the text of an order for data: it would only hear what was ordered', async (t) => {
  const data = dataPart();
  const asked = [];
  const d = await world(t, data, { listing: { ...DATA, sovguard: true }, ask: async (q) => { asked.push(q.what); return 'off'; } });
  await d.order(d.sovagents[0], ORDER, { kind: 'data', ...lineOf({ ...DATA, sovguard: true }), sovguardToSeller: 'j41' });
  await d.poll();
  await until(() => data.got.length === 1);
  assert.deepEqual(asked, []);
});

test('while Junction41 doesn\'t take data sealed, a listing of it is no reason for the mark, and no order for it is taken', async (t) => {
  const data = dataPart();
  const d = await world(t, data, { sealedKinds: ['agent'] });
  assert.deepEqual(d.service.announced().map((a) => a.code), ['NOTHING_FOR_SALE', 'NOTHING_FOR_SALE']);
  d.j41.sealedKinds = ['agent', 'dataset'];
  d.ahead += 61_000;
  await d.service.announce();
  assert.deepEqual(d.service.announced().map((a) => a.isAnnounced), [true, true]);
});

test('a kind that nothing here does can\'t be switched on', () => {
  assert.throws(() => createSealedService({ takes: ['work', 'data'] }), /data/);
});
