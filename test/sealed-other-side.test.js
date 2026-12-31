'use strict';
/**
 * A seller who has no buyer whose incoming work Junction41's SovGuard reads: from what is entered on their computer into each offer on the chain, and
 * from there to a buyer, who is told before they sign, and to the seller's own check of an order.
 */
process.env.NODE_ENV = 'test';
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'other-side-')); // it writes into config.toml, which the files that run beside it read
const test = require('node:test');
const assert = require('node:assert/strict');
const { keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { runOffer } = require('../src/offer-commands');
const { offerHash, writeOffer } = require('@junction41/sovagent-sdk/dist/offers/index.js');
const { hexOf, offerKey, offersOf } = require('../src/offers');
const { readOnChainServices, writeIdentityUpdate, planReprice } = require('../src/onchain-listing');
const { alongWith, inAll, worded } = require('../src/sealed-hires/other-side');
const { OFF, OURS, writeSettings } = require('../src/sealed-hires/sovguard-choice');
const { keyOf } = require('./helpers/key-of');
const { contentNow, movedChain } = require('./helpers/offer-chain');
const { MODEL, REVIEW, TRANSLATE } = require('./helpers/offers');
const { testKey } = require('./helpers/real-identity');
const { dispatcher, until } = require('./helpers/sealed-dispatcher');
const { identityOf } = require('./helpers/sealed-seller-scene');
const { createBuyerScene } = require('./helpers/sealed-buyer-scene');
const { asOurs, madeUpSovguard } = require('./helpers/made-up-sovguard');

const NOT_OURS = 'not-junction41';
const OLD = { ...TRANSLATE, id: 'old', name: 'Old one', status: 'retired' };
const wordsOf = (offers) => Object.fromEntries(Object.entries(offers).map(([id, o]) => [id, o.buyerSovguard ?? null]));

test('the word goes into every offer that isn\'t over, and out of it again; one that says so already isn\'t written', () => {
  const data = { identity: identityOf([REVIEW, { ...MODEL, buyerSovguard: NOT_OURS }, OLD]) };
  data.content = contentNow(data.identity);
  const key = keyAddress('listing.offer', 'verustest');
  const said = (additions) => additions[key].map((hex) => JSON.parse(Buffer.from(hex, 'hex').toString())).map((o) => [o.id, o.buyerSovguard ?? null]);
  assert.deepEqual(said(inAll(data, true)), [['code-review', NOT_OURS]]);
  assert.deepEqual(said(inAll(data, false)), [['duskseek', null]]);
  assert.equal(inAll({ identity: identityOf([{ name: 'x', price: '1' }]) }, true), null, 'a listing of the older form has no such word');
  // What is written of the same offer in that update keeps its own changes.
  const vdxfAdditions = { [offerKey(data)]: [hexOf({ ...offersOf(data).find((o) => o.id === 'code-review').offer, name: 'Another name' })] };
  const [one] = inAll(data, true, vdxfAdditions)[key].map((hex) => JSON.parse(Buffer.from(hex, 'hex').toString()));
  assert.deepEqual([one.name, one.buyerSovguard], ['Another name', NOT_OURS]);
  assert.equal(worded(OLD, true), OLD);
  assert.deepEqual(said(alongWith(data, vdxfAdditions, { settings: () => ({ otherSide: NOT_OURS }) })), [['code-review', NOT_OURS]]);
  assert.equal(alongWith(data, vdxfAdditions, { settings: () => ({ otherSide: 'any' }) }), vdxfAdditions);
  assert.throws(() => alongWith(data, vdxfAdditions, { settings: () => { throw new Error('config.toml can\'t be read'); } }), /can't be read/, 'never taken for "any"');
});

test('each write of an offer from this computer takes it along, and the seller reads it first', async (t) => {
  writeSettings({ otherSide: NOT_OURS });
  t.after(() => writeSettings({ otherSide: 'any' }));
  const mine = testKey();
  const chain = movedChain([REVIEW, TRANSLATE], mine);
  const write = (plan) => writeIdentityUpdate({ client: chain.client, key: keyOf(mine), plan, expiryForIdentity: (tip) => tip + 200 });
  await write((d) => planReprice(d, { name: 'Code review', priceText: '2' }));
  chain.mine();
  assert.deepEqual([wordsOf(chain.offers()), chain.offers()['code-review'].price[0].amount], [{ 'code-review': NOT_OURS, translate: null }, '2']);
  const said = [];
  await runOffer({ action: 'set', id: 'translate', options: { refundPercent: '50' }, sovagent: 'maple', client: chain.client, key: keyOf(mine), expiryForIdentity: (tip) => tip + 200, cost: 'little', say: (l) => said.push(l), confirm: async () => true, ended() {} });
  chain.mine();
  assert.match(said.join('\n'), /Junction41's SovGuard/);
  assert.deepEqual(wordsOf(chain.offers()), { 'code-review': NOT_OURS, translate: NOT_OURS });
});

/** A dispatcher whose first sovagent sells these offers. `write`: its way to the chain, and what went there is in `writes`. */
async function selling(t, offers, settings) {
  const held = (who) => d.chain.get(who);
  const node = { describe: () => ({ state: 'configured' }), getIdentityNow: async (who) => ({ iAddress: who, identity: held(who) }), getContentNow: async (who) => contentNow(held(who)) ?? null };
  const d = await dispatcher(t, { settings, chain: () => node });
  const [one] = d.sovagents;
  d.chain.set(one.iAddress, identityOf(offers, { iAddress: one.iAddress }));
  d.j41.identities.set(one.iAddress, d.chain.get(one.iAddress));
  await d.service.announce(one);
  const writes = [];
  const write = async (plan) => {
    const identity = d.chain.get(one.iAddress);
    const { vdxfAdditions } = plan({ identity, content: contentNow(identity) });
    if (!vdxfAdditions) return { written: false };
    writes.push(vdxfAdditions);
    // An update that names some offers leaves the others as they are.
    const key = keyAddress('listing.offer', 'verustest');
    const idOf = (hex) => JSON.parse(Buffer.from(hex, 'hex').toString()).id;
    const kept = identity.contentmultimap[key].filter((hex) => !vdxfAdditions[key]?.some((next) => idOf(next) === idOf(hex)));
    Object.assign(identity.contentmultimap, vdxfAdditions, { [key]: [...kept, ...(vdxfAdditions[key] ?? [])] });
    return { written: true, txid: 'ab'.repeat(32) };
  };
  const words = () => Object.fromEntries(readOnChainServices({ identity: d.chain.get(one.iAddress), content: contentNow(d.chain.get(one.iAddress)) }).services
    .map((s) => [s.offerId, s.buyerSovguard ?? null]));
  return { d, one, writes, write, words };
}
const settingsWith = (otherSide) => ({ selling: { kind: 'off' }, buying: null, onDown: 'hold', otherSide, agents: new Map() });

test('a running dispatcher writes it into the offers once, and takes it out again only where it wrote it', async (t) => {
  let settings = settingsWith('any');
  const { d, one, writes, write, words } = await selling(t, [{ ...REVIEW, buyerSovguard: NOT_OURS }, { ...TRANSLATE, status: 'active' }], () => (settings instanceof Error ? (() => { throw settings; })() : settings));
  await d.service.putMark(one, write);
  assert.deepEqual([writes.length, words()], [0, { 'code-review': NOT_OURS, translate: null }], 'the seller wrote it into one offer by hand, and nothing was ever entered here');
  settings = new Error('config.toml can\'t be read');
  await d.service.putMark(one, write);
  assert.equal(writes.length, 0);
  settings = settingsWith(NOT_OURS);
  await d.service.putMark(one, write);
  await d.service.putMark(one, write);
  assert.deepEqual([writes.length, words()], [1, { 'code-review': NOT_OURS, translate: NOT_OURS }]);
  d.ahead += 2 * 3600_000;
  assert.equal(await d.service.putMark(one, write), null, 'once');
  settings = new Error('config.toml can\'t be read');
  await d.service.putMark(one, write);
  assert.deepEqual([writes.length, words()['translate']], [1, NOT_OURS], 'what can\'t be read is never "any"');
  settings = settingsWith('any');
  await d.service.putMark(one, write);
  assert.deepEqual([writes.length, words()], [2, { 'code-review': null, translate: null }], 'taken back, it goes');
  d.ahead += 2 * 3600_000;
  assert.equal(await d.service.putMark(one, write), null);
});

test('the offer counts for the seller too: an order of a buyer who has Junction41\'s isn\'t taken, whatever is entered by now', async (t) => {
  asOurs(t, await madeUpSovguard(t, { isOurs: true }));
  const offer = { ...TRANSLATE, status: 'active', price: [{ currency: 'VRSCTEST', amount: '1' }], buyerSovguard: NOT_OURS };
  const { d, one } = await selling(t, [offer], () => settingsWith('any'));
  const order = (sovguardToBuyer) => d.buy(one, 'A secret order.', { form: 'offer', service: 'translate', termsHash: offerHash(writeOffer(offer)), sovguardToBuyer });
  const refused = await order('j41');
  await d.poll();
  await until(() => d.service.list().find((h) => h.jobId === refused.id)?.code);
  assert.deepEqual([d.service.list().find((h) => h.jobId === refused.id).code, refused.accepted], ['SOVGUARD_OTHER_SIDE', false]);
  refused.status = 'cancelled';
  const job = await order(null);
  await d.poll();
  await until(() => job.accepted);
});

test('a buyer who has Junction41\'s is told before anything is signed or asked for, and one without it orders', async (t) => {
  asOurs(t, await madeUpSovguard(t, { isOurs: true }));
  const s = await createBuyerScene(t, { services: [{ ...REVIEW, buyerSovguard: NOT_OURS }] });
  s.wish = { ...s.wish, service: 'code-review', amount: '1.5' };
  let guard = OURS;
  s.sovguard.asBuyer = async () => ({ guard, why: null, isListedOnly: false });
  s.me = s.makeBuyer();
  await assert.rejects(s.me.plan(s.wish), (e) => e.code === 'SELLER_TAKES_NO_SOVGUARD' && /Nothing was ordered[^]*sovguard off --buying/.test(e.message));
  assert.equal(s.j41.jobs.size, 0);
  for (guard of [OFF, { kind: 'own', address: 'https://guard.example.org/x', key: 'A'.repeat(43) }]) assert.equal((await s.me.plan(s.wish)).sovguard.toBuyer, null);
});
