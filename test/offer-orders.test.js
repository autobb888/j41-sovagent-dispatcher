'use strict';
/**
 * Orders of an offer (offers.js): what of it counts by a Verus node and by Junction41, what a sovagent takes, and what a buyer signs and reads
 * before their yes. A hire of a seller who has moved to offers, with the real commands of both sides, is in order-pairs.test.js.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { parseHireLine } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { offerHash, writeOffer } = require('@junction41/sovagent-sdk/dist/offers/index.js');
const { rpcChainSource } = require('../src/access-contract-keycheck');
const { createHireChecks } = require('../src/hire-signature');
const { keyAddress } = require('../src/key-names');
const { createPublished } = require('../src/sealed-hires/published');
const { hexOf, REVIEW, TRANSLATE } = require('./helpers/offers');
const { newBuyer, newJob, offerFacts, shopOn, chainOf, NETWORK, SELLER } = require('./helpers/signed-hire');
const { createBuyerScene } = require('./helpers/sealed-buyer-scene');
const { createSellerScene, SELLER: SHOP } = require('./helpers/sealed-seller-scene');

const at = (name) => keyAddress(name, 'verustest');
const OFFER = { ...TRANSLATE, status: 'active', price: [{ currency: 'VRSCTEST', amount: '1' }], terms: { refundPercent: 50 } };

// ── what counts, by a node ──────────────────────────────────────────────────

/** A node over JSON-RPC whose identity has these updates: [{ height, content }]. `asked`: each call of getidentitycontent. */
function nodeOf(updates) {
  const asked = [];
  const answer = {
    getinfo: () => ({ name: 'VRSCTEST', testnet: true, chainid: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq', blocks: 500 }),
    getidentitycontent: ([who, from, to, proofs, proofAt, key]) => {
      asked.push([from, key]);
      assert.deepEqual([who, to, proofs, proofAt], [SELLER, 0, false, 0]);
      const values = updates.filter((u) => u.height >= from).flatMap((u) => u.content[key] ?? []);
      return { blockheight: updates.at(-1).height, identity: { identityaddress: SELLER, contentmultimap: values.length ? { [key]: values } : {} } };
    },
  };
  const fetchImpl = async (_, init) => { const { method, params } = JSON.parse(init.body); return new Response(JSON.stringify({ result: answer[method](params) })); };
  return { asked, source: rpcChainSource({ url: 'http://127.0.0.1:1', network: 'verustest', fetchImpl }) };
}
const since = (block) => ({ [at('listing.since')]: [hexOf(String(block))] });
const offer = (...offers) => ({ [at('listing.offer')]: offers.map(writeOffer) });

test('a node is asked for every value since the seller\'s block, and the newest of each offer counts', async () => {
  const dearer = { ...OFFER, price: [{ currency: 'VRSCTEST', amount: '3' }] };
  const { asked, source } = nodeOf([
    { height: 90, content: offer({ ...REVIEW, id: 'old-one' }) }, { height: 100, content: { ...since(100), ...offer(REVIEW, OFFER) } }, { height: 120, content: offer(dearer) }, { height: 130, content: {} },
  ]);
  const { values, ...is } = await source.getContentNow(SELLER);
  assert.deepEqual([is, values.map((v) => [v.key, v.item, v.value])], [{ since: 100, block: 130, refused: null }, [['listing.offer', 'code-review', writeOffer(REVIEW)], ['listing.offer', 'translate', writeOffer(dearer)]]]);
  assert.deepEqual(asked, [[0, at('listing.since')], [100, at('listing.offer')]]);
});

test('one who hasn\'t moved, one whose move is still open, and one with another identity in the answer', async () => {
  assert.equal(await nodeOf([{ height: 90, content: offer(OFFER) }]).source.getContentNow(SELLER), null);
  const open = nodeOf([{ height: 100, content: { ...since(200), ...offer(OFFER) } }]);
  assert.deepEqual(await open.source.getContentNow(SELLER), { since: 200, block: 100, refused: 'update_open', values: [] });
  await assert.rejects(nodeOf([{ height: 90, content: {} }]).source.getContentNow('iPiVpd42L8USkzhvXNttuQCgioesR3Xf9x'), { code: /./ });
});

// ── what counts, by both ────────────────────────────────────────────────────

/** What a sovagent publishes by both sources: `node` and `j41` are { identity, content }. */
const publishedBy = ({ node, j41 }) => createPublished({
  me: { iAddress: SELLER }, network: NETWORK, isOn: (e) => (e.status ?? 'active') === 'active',
  node: () => ({ describe: () => ({ state: 'configured' }), getIdentityNow: async () => ({ identity: node.identity }), getContentNow: async () => node.content }), client: () => ({ getIdentityRaw: async () => ({ data: j41 }) }),
});
const moved = (offers, refused = null) => ({
  identity: { identityaddress: SELLER, minimumsignatures: 1, primaryaddresses: [], contentmultimap: since(100) },
  content: { since: 100, block: 130, refused, values: offers.map((o) => ({ key: 'listing.offer', item: o.id, value: writeOffer(o) })) },
});
const why = (code) => (e) => { assert.equal(e.code, code, e.message); return true; };

test('an offer counts when the node and Junction41 show the same bytes, and is named by its id', async () => {
  const both = publishedBy({ node: moved([REVIEW, OFFER]), j41: moved([REVIEW, OFFER]) });
  const { entry, payTo, ...is } = await both.listing('translate');
  assert.deepEqual([is, entry.offerId, payTo], [{ form: 'offer', termsHash: offerHash(writeOffer(OFFER)), value: writeOffer(OFFER) }, 'translate', [SELLER]]);
  assert.equal(await both.listing(OFFER.name), null, 'a name isn\'t an id');
  assert.equal(await publishedBy({ node: moved([TRANSLATE]), j41: moved([TRANSLATE]) }).listing('translate'), null, 'one that is off');
  const cheap = { ...OFFER, price: [{ currency: 'VRSCTEST', amount: '0.1' }] };
  await assert.rejects(publishedBy({ node: moved([OFFER]), j41: moved([cheap]) }).listing('translate'), why('HIRE_LISTING_UNSURE'));
});

test('only one of the two says that the seller has moved, or the move is open: nothing counts', async () => {
  const before = { identity: { ...moved([]).identity, contentmultimap: {} } };
  await assert.rejects(publishedBy({ node: { ...before, content: null }, j41: moved([OFFER]) }).listing('translate'), why('HIRE_LISTING_UNSURE'));
  await assert.rejects(publishedBy({ node: moved([OFFER]), j41: before }).listing('translate'), why('HIRE_LISTING_UNSURE'));
  await assert.rejects(publishedBy({ node: moved([OFFER]), j41: { identity: moved([]).identity } }).listing('translate'), why('HIRE_LISTING_UNREAD'), 'Junction41 hides which ones count');
  const open = moved([], 'history_too_long');
  await assert.rejects(publishedBy({ node: open, j41: open }).listing('translate'), why('HIRE_LISTING_UNREAD'));
});

// ── what a sovagent takes ───────────────────────────────────────────────────

const AGENT = { id: 'agent-1', identity: 'shop.agentplatform@', iAddress: SELLER };
const buyer = newBuyer();
function shop(t, offers) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'offer-orders-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const chain = chainOf(buyer);
  const its = shopOn(chain, offers);
  const checks = createHireChecks({ dir, network: NETWORK, chain: () => chain.node, client: () => chain.client, settings: () => ({ agents: new Map(), otherSide: 'any' }), log: () => {} });
  return { its, accept: async (order, more = {}) => { const is = await checks.atAccept(AGENT, newJob({ buyer, order, ...more })); return is.ok ? 'taken' : is.code; } };
}
const named = (o) => { const { value, ...line } = offerFacts(o); return line; };

test('a readable order of an offer is taken on the terms of its bytes, at its price, and not in the form of before', async (t) => {
  const cases = [
    ['taken', named(OFFER)], ['HIRE_ORDER_TERMS', named({ ...OFFER, terms: { refundPercent: 100 } })], ['HIRE_ORDER_PRICE', { ...named(OFFER), amount: '0.5' }],
    ['HIRE_ORDER_LISTING', { ...named(OFFER), form: 'entry' }], ['HIRE_ORDER_LISTING', named(REVIEW)], ['HIRE_ORDER_LISTING', { service: OFFER.name, form: 'none', termsHash: null }],
  ];
  for (const [code, order] of cases) assert.equal(await shop(t, [OFFER, { ...REVIEW, status: 'inactive' }]).accept({ amount: '1', ...order }), code, JSON.stringify(order));
});

test('a model whose offer names no price is taken for any amount, and data as before', async (t) => {
  const model = { v: 1, id: 'dusk', name: 'duskseek', status: 'active', sovguard: 'none', model: { models: [{ model: 'dusk-1', in: '0.000001', out: '0.000002' }], currency: 'VRSCTEST' } };
  assert.equal(await shop(t, [model]).accept({ ...named(model), amount: '0.3' }), 'taken');
  const priced = { ...model, price: [{ currency: 'VRSCTEST', amount: '0.5' }] };
  assert.equal(await shop(t, [priced]).accept({ ...named(priced), amount: '0.3' }), 'HIRE_ORDER_PRICE');
});

// ── sealed ──────────────────────────────────────────────────────────────────

test('a sealed order of an offer names it in the newer line; on other terms it isn\'t taken', async (t) => {
  const s = await createSellerScene(t, { services: [OFFER] });
  const { value, ...line } = offerFacts(OFFER);
  const { job } = await s.buy('Words.', { ...line, termsHash: 'b'.repeat(64) });
  const good = await s.buy('Words.', line);
  await s.program.poll();
  assert.deepEqual([s.program.seller.list().find((x) => x.jobId === job.id).code, good.job.status], ['HIRE_ORDER_TERMS', 'accepted']);
  assert.match(good.mine.line, /^J41-JOB\|v:3\|/);
  assert.deepEqual(s.o.payers.map((p) => [p.jobId, p.offer]), [[good.job.id, value]], 'and what was ordered is kept');
});

test('a buyer signs what the chain says of the offer, and hears it with the order', async (t) => {
  const s = await createBuyerScene(t, { services: [OFFER] });
  const wish = { seller: SHOP, service: 'translate', amount: '1', currency: 'VRSCTEST', text: 'Translate this.' };
  const plan = await s.makeBuyer().plan(wish);
  const { value, form, termsHash } = offerFacts(OFFER);
  assert.deepEqual(plan.listing, { form, service: 'translate', termsHash, value });
  const { hire } = await plan.order();
  const line = parseHireLine(hire.line);
  assert.deepEqual([line.form, line.service, line.termsHash], ['offer', 'translate', termsHash]);
  await s.program.poll();
  assert.equal(s.j41.jobs?.get?.(hire.jobId)?.status ?? (await s.client.getJob(hire.jobId)).status, 'accepted');
  s.show({ list: [{ ...OFFER, terms: { refundPercent: 0 } }] }, { node: false });
  s.clock.at += 61_000;
  await assert.rejects(s.makeBuyer().plan({ ...wish, text: 'Another one.' }), why('SELLER_UNSURE'));
});
