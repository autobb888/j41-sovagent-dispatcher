'use strict';
/**
 * A sovagent whose model isn't there: it takes no hire, `start` doesn't call it ready, and a hire that it has already gets no work
 * made up. The buyer is told once, nothing is delivered, and the refund waits for the seller's yes. Real dispatcher and workers.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { createStandin, until } = require('./helpers/standin-j41');
const { createModelWatch, modelNotSet, modelGoneText, modelOf } = require('../src/model-check');
const { NO_WORK } = require('../src/model-outage');

const A = 'aaaaaaaa-1111-4111-8111-111111111111';
const B = 'bbbbbbbb-1111-4111-8111-111111111111';
const C = 'cccccccc-1111-4111-8111-111111111111';
const refunds = (s) => JSON.stringify(s.read('pending-refunds.json') || {});

test('no key: not ready, no hire taken, and a hire from before ends without work', async (t) => {
  // The third has a key, and a provider without an address.
  const s = await createStandin({ agents: [{ id: 'agent-1' }, { id: 'agent-2', config: { llmApiKey: '' } }, { id: 'agent-3', config: { llmProvider: 'azure', llmBaseUrl: undefined } }] });
  t.after(() => s.close());
  const seller = { sellerVerusId: s.recs[1].iAddress };
  s.addJob(A, seller); // taken and paid before
  s.addJob(B, { ...seller, status: 'requested', payment: null });
  s.addJob(C, { sellerVerusId: s.recs[2].iAddress, status: 'requested', payment: null });
  const d = await s.start();
  const list = d.out.slice(d.out.indexOf('Ready agents: '), d.out.indexOf('Starting job listener'));
  assert.match(list, /^Ready agents: 1\n[^]*agent-1/);
  assert.doesNotMatch(list, /agent-[23]/);
  assert.match(d.out, /agent-3: no address for azure, so it can't answer a hire \(MODEL_NOT_SET\)\. To do: .*llmBaseUrl/);
  assert.equal(d.out.match(/agent-2: no API key for stand-in, so it can't answer a hire \(MODEL_NOT_SET\)\. To do: .*llmProvider "custom"/g)?.length, 1, d.out.slice(0, 4000));
  await until('the refund to be filed', () => refunds(s).includes(A), 80000);
  assert.deepEqual(s.seller(A), [NO_WORK], 'one line in three tries, and no greeting');
  assert.deepEqual([s.calls('deliverJob'), s.calls('submitAttestation', A)], [[], []]);
  assert.equal(s.st.jobs.get(A).status, 'in_progress', 'so the buyer can open a dispute');
  assert.deepEqual([s.calls('acceptJob'), s.st.jobs.get(B).status, s.st.jobs.get(C).status], [[], 'requested', 'requested']);
  assert.match(d.out, /agent-3 doesn't accept job cccccccc: no address for azure/);
  assert.match(d.out, /agent-2 doesn't accept job bbbbbbbb: no API key .*MODEL_NOT_SET.*llmProvider "custom"/);
  const { out } = await s.cli('ctl', 'agents');
  assert.match(out, /agent-2.*model_not_set/, out);
  assert.doesNotMatch(out, /agent-1.*model_not_set/);
});

test('the model never answers: nothing is delivered', async (t) => {
  const s = await createStandin();
  t.after(() => s.close());
  const d = await s.start();
  s.st.modelCut = true;
  const session = { minutes: 60, endsAt: new Date(Date.now() + 8000).toISOString() };
  s.addJob(A, { session });
  await until('a worker to leave without work', () => s.seller(A).includes(NO_WORK), 60000);
  await until('its end', () => /Process for job \S+ stopped \(exit 1\)/.test(d.out), 20000);
  assert.deepEqual(s.calls('deliverJob'), []);
  s.st.modelCut = false; // the next worker has a model
  session.endsAt = new Date(Date.now() + 15000).toISOString();
  await until('the work', () => s.seller(A).includes('Answer to: Write a haiku about rain'), 60000);
  await until('its delivery', () => s.calls('deliverJob').length === 1, 30000);
  assert.equal(s.seller(A).filter((x) => x === NO_WORK).length, 1);
  assert.equal(refunds(s), '{}');
});

const cfg = (more = {}) => ({ executor: { type: 'local-llm' }, llm: {}, provider_keys: {}, preflight: { llm_check: false }, ...more });

test('the watch: none set, then set, then none again', async () => {
  let own = { llmBaseUrl: 'http://m/v1', llmModel: 'home' };
  const did = [];
  const said = [];
  const state = { agents: [{ id: 'labour-1' }], modelGone: new Map() };
  const watch = createModelWatch({
    state, notSet: () => modelNotSet(own, cfg()), modelOfAgent: () => null, sellsMore: () => true,
    takeOff: async () => did.push('off'), putBack: async () => did.push('on'), probe: async () => assert.fail('nobody asks'), log: (l) => said.push(l),
  });
  await watch.checkAll();
  await watch.checkAll();
  assert.deepEqual([did, said.length], [['off', 'off'], 1]);
  const gone = state.modelGone.get('labour-1');
  assert.deepEqual([gone.code, gone.isPart], ['MODEL_NOT_SET', true]);
  assert.match(modelGoneText(gone), /^no API key for home, .*\(MODEL_NOT_SET\)\. To do: .*llmProvider "custom"/);
  own = { ...own, llmProvider: 'custom' };
  await watch.checkAll();
  assert.deepEqual([did.at(-1), state.modelGone.size], ['on', 0]);
  own = {};
  await watch.checkAll();
  assert.equal(state.modelGone.get('labour-1').why, 'no model');
});

test('the watch: a key that is taken out and put in again', async () => {
  let key = 'k';
  const did = [];
  const state = { agents: [{ id: 'labour-1' }], modelGone: new Map() };
  const own = () => ({ llmProvider: 'openai', llmApiKey: key });
  const watch = createModelWatch({
    state, notSet: () => modelNotSet(own(), cfg()), modelOfAgent: () => modelOf(own(), cfg()),
    takeOff: async () => did.push('off'), putBack: async () => did.push('on'), probe: async () => ({ ok: true }), log: () => {},
  });
  await watch.checkAll();
  key = '';
  await watch.checkAll();
  assert.equal(state.modelGone.size, 1);
  key = 'k';
  await watch.checkAll();
  assert.deepEqual([state.modelGone.size, did], [0, ['off', 'on']]);
});
