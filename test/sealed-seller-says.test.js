'use strict';
/**
 * Whether a seller takes sealed hires, as a buyer asks it before each order (seller-says.js): Junction41 can hide the seller's key,
 * the mark, or both, and gets no hire that it can read out of it.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createBuyerScene, SELLER, LISTING } = require('./helpers/sealed-buyer-scene');
const { listingTermsHash } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');

const refuses = (s, code) => assert.rejects(s.ask(SELLER), (e) => { assert.equal(e.code, code, e.stack); return true; });
const hideKey = (s) => { s.j41.bindings.delete(SELLER); };

test('a seller who takes them: the key, the listing and what SovGuard reads, from both sources', async (t) => {
  const s = await createBuyerScene(t);
  const is = await s.ask(SELLER);
  const [key] = await s.program.announcer.keys();
  assert.deepEqual([is.isSealed, is.key.keyId, is.keysSince, is.sovguard, is.isSovguardOther], [true, key.pub.keyId, 4000, null, false]);
  const { entry, payTo } = await is.listing('translate');
  assert.equal(listingTermsHash(entry), listingTermsHash(LISTING));
  assert.deepEqual(payTo, [SELLER, s.keys.address]);
  await assert.rejects(is.listing('another'), { code: 'SELLER_LISTING' });
});

test('a seller who never said it: only when both sources and Junction41 say so', async (t) => {
  const s = await createBuyerScene(t, { isMarked: false });
  hideKey(s);
  assert.deepEqual(await s.ask(SELLER), { isSealed: false });
  assert.equal(s.known.has(SELLER), false);
  s.node.isDown = true;
  await refuses(s, 'SELLER_UNREAD');
});

test('the mark at one source is enough: without a key nobody orders', async (t) => {
  const s = await createBuyerScene(t);
  hideKey(s);
  await refuses(s, 'SELLER_KEY_HIDDEN');
  s.show({ marked: false }, { node: false }); // Junction41 hides the mark, too
  await refuses(s, 'SELLER_KEY_HIDDEN');
});

test('Junction41 alone shows the mark: no readable hire now, and nothing is remembered of it', async (t) => {
  const s = await createBuyerScene(t, { isMarked: false });
  hideKey(s);
  s.show({ marked: true }, { node: false });
  await refuses(s, 'SELLER_KEY_HIDDEN');
  s.show({ marked: false });
  assert.deepEqual(await s.ask(SELLER), { isSealed: false });
});

test('a seller whose key was seen once stays one who seals, also when everybody says otherwise later', async (t) => {
  const s = await createBuyerScene(t, { isMarked: false });
  assert.equal((await s.ask(SELLER)).isSealed, true); // no mark yet, but the key says it
  hideKey(s);
  await refuses(s, 'SELLER_KEY_HIDDEN');
  assert.equal(JSON.parse(fs.readFileSync(path.join(s.root, 'sealed-sellers.json'), 'utf8')).sellers[SELLER].epoch, 1);
  fs.writeFileSync(path.join(s.root, 'sealed-sellers.json'), '{');
  await refuses(s, 'SEALED_SELLERS_DAMAGED');
});

test('a binding that is there has to be the seller\'s, new enough and whole, or nobody orders', async (t) => {
  const s = await createBuyerScene(t, { isMarked: false });
  const good = s.j41.bindings.get(SELLER);
  const put = (change) => s.j41.bindings.set(SELLER, { ...good, ...change });
  put({ bindingSig: good.freshSig });
  await refuses(s, 'SELLER_KEY_WRONG');
  put({ binding: good.binding.replace('hires-v2', 'hires-v3') });
  await refuses(s, 'SELLER_KEY_WRONG');
  put({ binding: 'nothing' });
  await refuses(s, 'SELLER_KEY_WRONG');
  put({});
  s.pass(30 * 24 * 3600_000);
  await refuses(s, 'SELLER_KEY_OLD'); // it says hires-v2, so an old one is no "they don't take them"
  s.pass(-31 * 24 * 3600_000);
  await refuses(s, 'CLOCK_WRONG'); // nor is one from tomorrow
  put({ bindingSig: good.freshSig });
  await refuses(s, 'SELLER_KEY_WRONG'); // a wrong key is that first, whatever the clock says
});

test('an older key than the one that was used before isn\'t taken', async (t) => {
  const s = await createBuyerScene(t);
  await s.known.note(SELLER, 7);
  await refuses(s, 'SELLER_KEY_WRONG');
});

test('a key binding for access contracts only is no key for hires', async (t) => {
  const s = await createBuyerScene(t, { isMarked: false, isOn: false, needsContracts: () => true });
  assert.ok(!s.j41.bindings.get(SELLER).binding.includes('hires-v2'));
  assert.deepEqual(await s.ask(SELLER), { isSealed: false });
  s.pass(30 * 24 * 3600_000);
  assert.deepEqual(await s.ask(SELLER), { isSealed: false }); // it ran out, and still says that hires aren't in it
  s.pass(-61 * 24 * 3600_000);
  assert.deepEqual(await s.ask(SELLER), { isSealed: false }); // so does one that is ahead of this computer's clock
  s.show({ marked: true });
  await refuses(s, 'SELLER_KEY_HIDDEN');
});

test('a source that doesn\'t answer, or another one than the chain, leads to no order', async (t) => {
  const s = await createBuyerScene(t);
  s.node.isDown = true;
  await refuses(s, 'SELLER_UNREAD');
  s.node.isDown = false;
  s.j41.lie.answer = ({ path: p, stage }) => (stage === 'before' && p.startsWith('/v1/keys/bindings/') ? { status: 500, code: 'INTERNAL_ERROR' } : null);
  await refuses(s, 'SELLER_UNREAD');
  s.j41.lie.answer = ({ path: p, stage }) => (stage === 'before' && p.endsWith('/history') ? { status: 503, code: 'RPC_UNAVAILABLE' } : null);
  await refuses(s, 'SELLER_UNREAD');
  s.j41.lie.answer = null;
  s.show({ flags: 0x8000 });
  await refuses(s, 'SELLER_REVOKED');
});

test('Junction41 shows another price than the chain: no order from that listing', async (t) => {
  const s = await createBuyerScene(t);
  s.show({ list: [{ ...LISTING, price: '9' }] }, { node: false });
  const is = await s.ask(SELLER);
  await assert.rejects(is.listing('translate'), { code: 'SELLER_UNSURE' });
});

test('the seller\'s signed key says what SovGuard reads: one answer, and it counts before the listing', async (t) => {
  const s = await createBuyerScene(t);
  await s.sayInKey('sovguard-off', 'sovguard-own');
  assert.deepEqual((({ sovguard, isSovguardOther }) => [sovguard, isSovguardOther])(await s.ask(SELLER)), [null, false]);
  await s.sayInKey('sovguard-own', 'sovguard-j41');
  assert.deepEqual((({ sovguard, isSovguardOther }) => [sovguard, isSovguardOther])(await s.ask(SELLER)), ['j41', true]);
  await s.sayInKey('sovguard-j41', 'sovguard-j41,sovguard-off');
  await refuses(s, 'SELLER_KEY_WRONG');
});

test('a seller with a SovGuard of their own, and Junction41\'s in the listing for the other hires: that is no disagreement', async (t) => {
  const s = await createBuyerScene(t, { services: [{ ...LISTING, sovguard: true }] });
  await s.sayInKey('sovguard-j41', 'sovguard-own');
  const is = await s.ask(SELLER);
  assert.deepEqual([is.guard, is.sovguard, is.isSovguardOther], ['own', null, false]);
  await s.sayInKey('sovguard-own', 'sovguard-off');
  assert.equal((await s.ask(SELLER)).isSovguardOther, true);
});
