'use strict';
/** Orders for packs (src/orders/), from the signature to the last question: what is signed, when a pack begins, and that nothing is given twice or lost. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { buildPackOffer, buildPackUsed, readPackOffer } = require('@junction41/sovagent-sdk/dist/packs/index.js');
const { TESTNET_FEE_ADDRESS } = require('../src/platform-fee');
const { createPackSigner } = require('../src/sign-broker');
const { HireError } = require('../src/sealed-hires/errors');
const { BUYER, SELLER } = require('./helpers/signed-hire');
const { checkSignedBy } = require('./helpers/signed-by');
const { packWorld, isNo, ENTRY, LISTING, PACK, DAY } = require('./helpers/pack-world');

const ELSEWHERE = 'RWfwnMvcP2MjhgT2zWyuVDJuHsF1GzDYVN';
const fileOf = (w, code) => JSON.parse(fs.readFileSync(path.join(w.dir, `${code}.json`), 'utf8'));
const settled = () => new Promise((go) => { setTimeout(go, 20); });

// ── the signature ───────────────────────────────────────────────────────────

test('its own pack at its own price is signed, once, and is on the disk before anybody has the signature', async (t) => {
  let isDown = true;
  let kept = null;
  const w = packWorld(t);
  const { code } = w.j41.order();
  const text = w.j41.orders.get(code).text;
  const w2 = packWorld(t, { client: { signPackOffer: async (c) => { kept = fileOf(w2, c); if (isDown) throw Object.assign(new Error('x'), { code: 'ECONNRESET' }); return { code: c }; } } });
  const got = await w.orders.sign(w.agent, code);
  assert.equal(got.text, text);
  assert.ok(checkSignedBy({ by: SELLER, address: w.key.address, text, signature: got.signature }));
  assert.equal(w.j41.orders.get(code).state, 'open');
  const before = w.calls.length;
  assert.deepEqual(await w.orders.sign(w.agent, code), got);
  assert.equal(w.calls.length, before, 'what is signed asks nobody again');

  const second = w2.j41.order();
  await assert.rejects(w2.orders.sign(w2.agent, second.code), isNo('WAIT'));
  assert.equal(kept.signature, fileOf(w2, second.code).signature);
  isDown = false;
  w2.boot();
  assert.equal((await w2.orders.sign(w2.agent, second.code)).signature, kept.signature);
  assert.equal(w2.signed.length, 1);
});

test('while the node that signs isn\'t ready no new order is signed. One that is signed goes on', async (t) => {
  const w = packWorld(t);
  const [old, next] = [w.j41.order(), w.j41.order()];
  await w.orders.sign(w.agent, old.code);
  w.whyNotNow = 'Your Verus node isn\'t ready: it catches up.';
  await assert.rejects(w.orders.sign(w.agent, next.code), (e) => e.code === 'WAIT' && e.why === w.whyNotNow);
  assert.deepEqual([w.signed.length, w.orders.store.read(next.code)], [1, null]);
  assert.ok((await w.orders.sign(w.agent, old.code)).signature);
  w.whyNotNow = null;
  assert.ok((await w.orders.sign(w.agent, next.code)).signature);
});

test('anything else than its own pack, price and address is never signed', async (t) => {
  const pay = (seller, platform, more = []) => [{ role: 'seller', amountSats: seller, address: SELLER }, { role: 'platform', amountSats: platform, address: TESTNET_FEE_ADDRESS }, ...more];
  const wrongs = {
    'one satoshi less for the seller': { facts: { pay: pay(142_500_000 - 1, 7_500_000) } },
    'one satoshi more than the price': { facts: { pay: pay(142_500_001, 7_500_000) } },
    'more than 5% for Junction41': { facts: { pay: pay(142_499_998, 7_500_002) } },
    'the seller\'s part elsewhere': { facts: { pay: [{ role: 'seller', amountSats: 142_500_000, address: ELSEWHERE }, { role: 'platform', amountSats: 7_500_000, address: TESTNET_FEE_ADDRESS }] } },
    'the fee elsewhere': { facts: { pay: [{ role: 'seller', amountSats: 142_500_000, address: SELLER }, { role: 'platform', amountSats: 7_500_000, address: ELSEWHERE }] } },
    'a part for a host': { facts: { host: BUYER, pay: pay(142_500_000, 5_000_000, [{ role: 'host', amountSats: 2_500_000, address: BUYER }]) } },
    'another seller': { facts: { seller: BUYER } },
    'another order': { facts: { code: 'J41-ZZZZZZZZ' } },
    'more questions': { facts: { pack: { id: 'p1', unit: 'question', units: 500, days: 30, nameHash: 'ab'.repeat(32) } } },
    'another name': { facts: { pack: { id: 'p1', unit: 'question', units: 50, days: 30, nameHash: 'ab'.repeat(32) } } },
    'a pack that isn\'t there': { facts: { pack: { id: 'p9', unit: 'question', units: 50, days: 30, nameHash: 'ab'.repeat(32) } } },
    'another listing': { facts: { service: 'Writing' } },
    'other terms': { facts: { termsHash: 'cd'.repeat(32) } },
    'another form': { facts: { form: 'offer', service: 'apples' } },
    'a longer time for the money back': { facts: { refundHours: 73 } },
    'a promise that the listing doesn\'t make': { facts: { stopped: 'unused' } },
    'over already': { facts: { expiresAt: Math.floor(Date.parse('2026-12-26T11:59:59Z') / 1000) } },
    'open for a month': { facts: { expiresAt: Math.floor(Date.parse('2027-01-26T12:00:00Z') / 1000) } },
    'no order at all': { text: 'J41-HIRE|v:1|Pay everything' },
  };
  for (const [what, wrong] of Object.entries(wrongs)) {
    const w = packWorld(t);
    const { code } = w.j41.order(wrong);
    await assert.rejects(w.orders.sign(w.agent, code), isNo('ORDER_NOT_TAKEN'), what);
    assert.deepEqual([w.signed, w.count('signPackOffer'), w.orders.store.read(code), w.said.length], [[], 0, null, 1], what);
  }
});

test('a listing that was changed in between, or that is sold nowhere from here, is not signed; one that can\'t be read waits', async (t) => {
  const w = packWorld(t);
  const { code } = w.j41.order();
  w.publish({ ...ENTRY, packs: [{ ...PACK, price: { ...PACK.price, amount: '2' } }] });
  await assert.rejects(w.orders.sign(w.agent, code), isNo('ORDER_NOT_TAKEN'));
  w.publish(ENTRY);
  w.isSold = false;
  await assert.rejects(w.orders.sign(w.agent, code), isNo('ORDER_NOT_TAKEN'));
  w.isSold = true;
  w.unread = new HireError('HIRE_LISTING_UNSURE');
  await assert.rejects(w.orders.sign(w.agent, code), isNo('WAIT'));
  w.unread = null;
  assert.deepEqual(w.signed, []);
  await w.orders.sign(w.agent, code);
  assert.equal(w.signed.length, 1);
  await assert.rejects(w.orders.sign(w.agent, 'J41-ZZZZZZZZ'), isNo('ORDER_UNKNOWN'));
});

test('a seller who has moved to offers sells with the terms of the offer', async (t) => {
  const offer = { v: 1, id: 'apples', name: 'Questions about apples', status: 'active', price: [{ currency: 'VRSCTEST', amount: '1' }], sovguard: 'none', agent: {}, packs: [PACK], terms: { stopped: 'unused', refundHours: 96 } };
  const w = packWorld(t, { offer, stopped: 'unused', refundHours: 96 });
  const { code } = w.j41.order();
  const { text } = await w.orders.sign(w.agent, code);
  assert.deepEqual(['form', 'service', 'stopped', 'refundHours'].map((f) => readPackOffer(text)[f]), ['offer', 'apples', 'unused', 96]);
  const other = w.j41.order({ facts: { stopped: 'nothing' } });
  await assert.rejects(w.orders.sign(w.agent, other.code), isNo('ORDER_NOT_TAKEN'));
});

test('the key signs nothing but this seller\'s packs, whoever asks', async (t) => {
  const w = packWorld(t);
  const { code } = w.j41.order();
  const { text, facts } = w.j41.orders.get(code);
  const asked = [];
  const signer = createPackSigner({ key: { signMessage: async (m) => { asked.push(m); return 'sig'; } }, seller: SELLER });
  const used = { code, units: 50, used: 3, state: 'open', ts: 1_800_000_000 };
  const others = [
    () => signer.signOffer('J41-HIRE|v:1'), () => signer.signOffer(`${text} `), () => signer.signOffer(buildPackUsed(used)), () => signer.signOffer(undefined),
    () => signer.signOffer(buildPackOffer({ ...facts, seller: BUYER })),
    () => signer.signOffer(buildPackOffer({ ...facts, pay: [{ ...facts.pay[0], address: ELSEWHERE }, facts.pay[1]] })),
    () => signer.signOffer(buildPackOffer({ ...facts, pay: [facts.pay[0], { ...facts.pay[1], address: SELLER }] })),
    () => signer.signOffer(buildPackOffer({ ...facts, host: BUYER, pay: [...facts.pay, { role: 'host', amountSats: 5, address: BUYER }] })),
    () => signer.signUsed(text, text), () => signer.signUsed(buildPackUsed({ ...used, code: 'J41-ZZZZZZZZ' }), text), () => signer.signUsed(buildPackUsed({ ...used, units: 51 }), text),
    () => signer.signUsed(buildPackUsed(used), buildPackOffer({ ...facts, seller: BUYER })),
  ];
  for (const other of others) await assert.rejects(other(), { code: 'PACK_SIGN_REFUSED' }, String(other));
  assert.deepEqual(asked, []);
  await signer.signOffer(text);
  await signer.signUsed(buildPackUsed(used), text);
  assert.deepEqual(asked, [text, buildPackUsed(used)]);
});

// ── the first payment ───────────────────────────────────────────────────────

test('the pack is said to be ready only when its own node shows the payment and somebody would answer', async (t) => {
  const w = packWorld(t);
  const { code } = w.j41.order();
  await w.orders.sign(w.agent, code);
  const isReady = () => w.j41.orders.get(code).readyAt !== null;
  const waits = async (what, is = 'WAIT') => { await assert.rejects(w.orders.ready(w.agent, code), isNo(is), what); assert.equal(isReady(), false, what); };

  await waits('nobody has paid');
  const txid = w.pay(code);
  const tx = w.node.txs.get(txid);
  w.node.txs.delete(txid);
  await waits('the node doesn\'t have it');
  w.node.error = Object.assign(new Error('x'), { code: 'CHAIN_RPC_TIMEOUT' });
  await waits('the node doesn\'t answer');
  w.node.error = null;
  w.node.txs.set(txid, { ...tx, blockhash: 'aa', blocktime: w.at.now / 1000, confirmations: 0 });
  await waits('its block isn\'t on the chain');
  w.node.txs.set(txid, { ...tx, vout: [{ ...tx.vout[0], valueSat: tx.vout[0].valueSat + 1 }] });
  await waits('another amount', 'PAYMENT_NOT_FOUND');
  w.node.txs.set(txid, { ...tx, vout: [{ ...tx.vout[0], scriptPubKey: { ...tx.vout[0].scriptPubKey, addresses: [ELSEWHERE] } }] });
  await waits('somebody else', 'PAYMENT_NOT_FOUND');
  w.node.txs.set(txid, { ...tx, blockhash: 'aa', confirmations: 9000, blocktime: w.at.now / 1000 - 3600 });
  await waits('older than the order', 'PAYMENT_NOT_FOUND');
  w.node.txs.set(txid, tx);
  w.jobs.set(txid, 'job-1');
  await waits('it paid a hire', 'PAYMENT_NOT_FOUND');
  w.jobs.clear();
  w.whyNoAnswer = 'its model is gone';
  await waits('no model', 'SELLER_NOT_READY');
  assert.match(w.said.at(-1), /its model is gone/);
  w.whyNoAnswer = null;
  w.publish({ ...ENTRY, packs: [] });
  await waits('not sold any more', 'ORDER_NOT_TAKEN');
  w.publish({ ...ENTRY, description: 'All about apples and pears.' });
  await w.orders.ready(w.agent, code);
  assert.equal(isReady(), true);
  const before = w.calls.length;
  await w.orders.ready(w.agent, code);
  assert.equal(w.calls.length, before);
});

test('one payment never counts for two orders, whatever Junction41 says', async (t) => {
  const w = packWorld(t);
  const one = w.j41.order();
  const { pay } = w.j41.orders.get(one.code).facts;
  const two = w.j41.order({ facts: { pay } });
  for (const { code } of [one, two]) await w.orders.sign(w.agent, code);
  const txid = w.pay(one.code);
  await w.orders.ready(w.agent, one.code);
  Object.assign(w.j41.orders.get(two.code), { paid: { seller: txid, platform: 'x' }, state: 'paid' });
  await assert.rejects(w.orders.ready(w.agent, two.code), isNo('PAYMENT_NOT_FOUND'));
  await assert.rejects(w.orders.unlock(w.agent, two.code, two.secret), isNo('PAYMENT_NOT_FOUND'));
  assert.equal(w.count('unlockOrder'), 0);
});

test('a node that looks up no payments leaves it to Junction41, and the seller reads that once', async (t) => {
  for (const node of [{ state: 'not_configured' }, { error: Object.assign(new Error('Method not found'), { code: 'CHAIN_RPC_ERROR', rpcCode: -32601 }) }]) {
    const w = packWorld(t);
    Object.assign(w.node, node);
    await w.begun();
    await w.begun();
    assert.equal(w.said.filter((line) => /looks up no payments/.test(line)).length, 1);
  }
});

// ── the pack begins ─────────────────────────────────────────────────────────

test('only Junction41\'s yes begins a pack, and only for its own secret', async (t) => {
  const w = packWorld(t);
  const { code, secret } = w.j41.order();
  await w.orders.sign(w.agent, code);
  w.pay(code);
  await w.orders.ready(w.agent, code);
  await assert.rejects(w.orders.unlock(w.agent, code, secret), isNo('WAIT'));
  await assert.rejects(w.orders.hold(w.agent, code, secret, 'q1'), isNo('ORDER_UNKNOWN'));
  w.pay(code, 'platform');
  await w.orders.heard(w.agent, 'order.paid', { orderCode: code, unlockHash: 'x', deliver: true });
  assert.equal(w.orders.store.read(code).startedAt, null, 'the event is no leave to deliver');
  await assert.rejects(w.orders.unlock(w.agent, code, 'another'), isNo('WRONG_SECRET'));
  assert.equal(w.count('unlockOrder'), 1);
  const pack = await w.orders.unlock(w.agent, code, secret);
  assert.deepEqual(pack, { code, unit: 'question', units: 50, left: 50, endsAt: new Date(w.at.now + 30 * DAY).toISOString() });
  await assert.rejects(w.orders.unlock(w.agent, code, 'another'), isNo('WRONG_SECRET'));
  await assert.rejects(w.orders.hold(w.agent, code, 'another', 'q1'), isNo('WRONG_SECRET'));
  assert.doesNotMatch(JSON.stringify(fileOf(w, code)), new RegExp(secret));
});

test('an answer that isn\'t "it runs" begins nothing, and the payment is looked at once more, as deep as its price asks for', async (t) => {
  for (const [amount, needs] of [['1.5', 0], ['2', 1], ['10', 1], ['10.5', 6]]) {
    const w = packWorld(t, { entry: { ...ENTRY, packs: [{ ...PACK, price: { ...PACK.price, amount } }] } });
    const { code, secret } = w.j41.order();
    await w.orders.sign(w.agent, code);
    const tx = w.node.txs.get(w.pay(code));
    await w.orders.ready(w.agent, code);
    w.pay(code, 'platform');
    if (needs) {
      Object.assign(tx, { confirmations: needs - 1, ...(needs > 1 ? { blockhash: 'aa', blocktime: w.at.now / 1000 } : {}) });
      await assert.rejects(w.orders.unlock(w.agent, code, secret), isNo('WAIT'), amount);
      assert.equal(w.count('unlockOrder'), 0, amount);
      Object.assign(tx, { confirmations: needs, blockhash: 'aa', blocktime: w.at.now / 1000 });
    }
    assert.equal((await w.orders.unlock(w.agent, code, secret)).left, 50, amount);
  }
  for (const answer of [undefined, { state: 'paid' }, { state: 'active', code: 'J41-ZZZZZZZZ' }]) {
    const w = packWorld(t, { client: { unlockOrder: async (code) => answer && { code, ...answer } } });
    await assert.rejects(w.begun(), isNo('WAIT'));
    assert.equal(w.orders.store.all()[0].startedAt, null);
  }
});

test('begun twice at once it is one pack, and a crash after Junction41\'s yes gives the same one', async (t) => {
  const w = packWorld(t);
  const { code, secret } = w.j41.order();
  await w.orders.sign(w.agent, code);
  w.pay(code); w.pay(code, 'platform');
  const [a, b] = await Promise.all([w.orders.unlock(w.agent, code, secret), w.orders.unlock(w.agent, code, secret)]);
  assert.deepEqual([a, w.count('unlockOrder')], [b, 1]);
  const held = await w.orders.hold(w.agent, code, secret, 'q1');
  held.done('answered');
  // the file as it was before the answer to `unlock` came
  const file = path.join(w.dir, `${code}.json`);
  fs.writeFileSync(file, JSON.stringify({ ...fileOf(w, code), startedAt: null, endsAt: null, secretHash: null, state: null }));
  w.boot();
  w.at.now += DAY;
  assert.deepEqual(await w.orders.unlock(w.agent, code, secret), { ...a, left: 49 });
});

test('an order whose file is lost comes back, with what was used by its last note; one that somebody else signed doesn\'t', async (t) => {
  const w = packWorld(t);
  const { code, secret } = await w.begun();
  w.j41.orders.get(code).used = { used: 7, state: 'open', at: new Date(w.at.now).toISOString() };
  fs.rmSync(path.join(w.dir, `${code}.json`));
  w.boot();
  await assert.rejects(w.orders.hold(w.agent, code, secret, 'q1'), isNo('ORDER_UNKNOWN'));
  assert.equal((await w.orders.unlock(w.agent, code, secret)).left, 43);
  assert.equal(w.signed.length, 1);

  const other = w.j41.order();
  Object.assign(w.j41.orders.get(other.code), { signature: w.j41.orders.get(code).signature, state: 'paid' });
  await assert.rejects(w.orders.unlock(w.agent, other.code, other.secret), isNo('ORDER_UNKNOWN'));
  await assert.rejects(w.orders.sign(w.agent, other.code), isNo('ORDER_UNKNOWN'));
  assert.equal(w.orders.store.read(other.code), null);
});

// ── the questions ───────────────────────────────────────────────────────────

test('a unit goes with an answer, once for each question, and never more than there are', async (t) => {
  const w = packWorld(t, { entry: { ...ENTRY, packs: [{ ...PACK, units: 3 }] } });
  const { code, secret } = await w.begun();
  const hold = (mark) => w.orders.hold(w.agent, code, secret, mark);
  const left = () => 3 - fileOf(w, code).used;
  (await hold('q1')).done('nothing');
  assert.equal(left(), 3);
  const one = await hold('q1');
  one.done('answered'); one.done('answered'); one.done('nothing');
  assert.deepEqual([left(), one.view().left], [2, 2]);
  w.boot(); // it died before the answer was handed out: the same question again
  (await hold('q1')).done('answered');
  assert.equal(left(), 2);
  const [a, b] = [await hold('q2'), await hold('q3')];
  await assert.rejects(hold('q4'), isNo('WAIT'));
  a.done('nothing');
  const c = await hold('q4');
  b.done('answered'); c.done('answered');
  await settled();
  assert.equal(left(), 0);
  await assert.rejects(hold('q5'), isNo('PACK_OVER'));
  const { used, state } = w.j41.orders.get(code);
  assert.deepEqual([used.used, used.state, state, fileOf(w, code).note], [3, 'used', 'finished', null]);
});

test('a unit that can\'t be written down is no answer', async (t) => {
  const w = packWorld(t);
  const { code, secret } = await w.begun();
  const held = await w.orders.hold(w.agent, code, secret, 'q1');
  fs.chmodSync(w.dir, 0o500);
  try { assert.throws(() => held.done('answered')); } finally { fs.chmodSync(w.dir, 0o700); }
  held.done('nothing');
  assert.equal(fileOf(w, code).used, 0);
  assert.equal(w.orders.isRunning(w.agent, code, secret), true);
});

test('its last day ends a pack by itself, with a note that goes out until it is taken', async (t) => {
  const w = packWorld(t);
  const { code, secret } = await w.begun();
  (await w.orders.hold(w.agent, code, secret, 'q1')).done('answered');
  w.at.now += 30 * DAY;
  assert.equal(w.orders.isRunning(w.agent, code, secret), false);
  w.away = Object.assign(new Error('x'), { code: 'ECONNREFUSED' });
  await assert.rejects(w.orders.hold(w.agent, code, secret, 'q2'), isNo('PACK_OVER'));
  await settled();
  assert.deepEqual(fileOf(w, code).note, { state: 'over' });
  w.boot();
  w.away = null;
  w.orders.start();
  await settled();
  assert.deepEqual([w.j41.orders.get(code).used?.state, w.j41.orders.get(code).used?.used, fileOf(w, code).note], ['over', 1, null]);
});

test('a note that says another number than its own is not signed', async (t) => {
  const w = packWorld(t, { client: { getUsedText: async (code, { state }) => ({ text: buildPackUsed({ code, units: 50, used: 0, state, ts: 1_800_000_000 }), ts: 1_800_000_000 }) } });
  const { code, secret } = await w.begun();
  (await w.orders.hold(w.agent, code, secret, 'q1')).done('answered');
  w.at.now += 30 * DAY;
  await w.orders.tick();
  await settled();
  assert.deepEqual([w.signed.length, w.count('signUsed'), fileOf(w, code).note], [1, 0, { state: 'over' }]);
});

// ── what Junction41 tells ───────────────────────────────────────────────────

test('a lost payment stops the pack at once, and it goes on when the payment is there again', async (t) => {
  const w = packWorld(t);
  const { code, secret } = await w.begun();
  w.lose(code);
  for (let i = 0; i < 2; i++) await w.orders.heard(w.agent, 'order.payment_lost', { orderCode: code, part: 'seller' });
  const asks = () => w.orders.hold(w.agent, code, secret, 'q1');
  await assert.rejects(asks(), isNo('PACK_PAUSED'));
  const before = w.count('getOrder');
  await assert.rejects(asks(), isNo('PACK_PAUSED'));
  assert.equal(w.count('getOrder'), before, 'at most once a minute');
  const txid = w.pay(code);
  w.node.txs.get(txid).vout[0].valueSat -= 1; // Junction41 says yes, and the node something else
  w.at.now += 61_000;
  await assert.rejects(asks(), isNo('PACK_PAUSED'));
  w.node.txs.get(txid).vout[0].valueSat += 1;
  w.at.now += 61_000;
  (await asks()).done('answered');
  assert.equal(w.orders.store.read(code).used, 1);
  assert.equal(w.said.filter((line) => /goes on/.test(line)).length, 2, w.said.join('\n'));
});

test('a payment that is lost while the pack begins, or before, begins nothing for good', async (t) => {
  const w = packWorld(t, { client: { unlockOrder: async (code) => { await w.orders.heard(w.agent, 'order.payment_lost', { orderCode: code }); return { code, state: 'active', startedAt: new Date(w.at.now).toISOString(), endsAt: new Date(w.at.now + DAY).toISOString() }; } } });
  const { code, secret } = await w.begun();
  w.j41.orders.get(code).state = 'part_paid';
  await assert.rejects(w.orders.hold(w.agent, code, secret, 'q1'), isNo('PACK_PAUSED'));

  const w2 = packWorld(t);
  const two = w2.j41.order();
  await w2.orders.sign(w2.agent, two.code);
  w2.pay(two.code);
  await w2.orders.ready(w2.agent, two.code);
  w2.lose(two.code);
  await w2.orders.heard(w2.agent, 'order.payment_lost', { orderCode: two.code });
  w2.j41.orders.get(two.code).readyAt = null;
  await assert.rejects(w2.orders.ready(w2.agent, two.code), isNo('WAIT'));
  w2.pay(two.code);
  await w2.orders.heard(w2.agent, 'order.part_paid', { orderCode: two.code });
  assert.notEqual(w2.j41.orders.get(two.code).readyAt, null);
});

test('a buyer who says that nobody answers gets the present number, or the seller reads what to do', async (t) => {
  const w = packWorld(t);
  const { code, secret } = await w.begun();
  (await w.orders.hold(w.agent, code, secret, 'q1')).done('answered');
  await w.orders.heard(w.agent, 'order.claimed', { orderCode: code });
  await settled();
  assert.deepEqual([w.j41.orders.get(code).used.used, w.j41.orders.get(code).used.state, w.j41.orders.get(code).state], [1, 'open', 'active']);
  w.whyNoAnswer = 'its model is gone';
  w.j41.orders.get(code).used = null;
  await w.orders.heard(w.agent, 'order.claimed', { orderCode: code });
  await settled();
  assert.equal(w.j41.orders.get(code).used, null);
  assert.match(w.said.at(-1), new RegExp(`its model is gone.*packs stop ${code}`));
});

test('a start asks once what happened meanwhile: orders to sign, a first payment, a claim, a payment that is gone', async (t) => {
  const w = packWorld(t);
  const claimed = await w.begun();
  const gone = await w.begun();
  w.j41.orders.get(claimed.code).claimedAt = w.at.now;
  w.lose(gone.code);
  const paid = w.j41.order();
  await w.orders.sign(w.agent, paid.code);
  w.pay(paid.code);
  const fresh = w.j41.order();
  w.boot();
  w.orders.start();
  await settled(); await settled();
  assert.equal(w.j41.orders.get(claimed.code).used?.state, 'open');
  assert.deepEqual([w.orders.store.read(gone.code).isPaused, w.orders.store.read(claimed.code).isPaused], [true, false]);
  assert.notEqual(w.j41.orders.get(paid.code).readyAt, null);
  assert.equal(w.j41.orders.get(fresh.code).state, 'open');
  assert.deepEqual(w.orders.counts(), { open: 2, paused: 1 });
  const before = w.count('listMyOrders');
  await w.orders.tick();
  assert.equal(w.count('listMyOrders'), before);
});

test('a start says which packs are gone from the chain, once, unless they were taken off here', async (t) => {
  const w = packWorld(t);
  await w.begun();
  const { packs, ...bare } = ENTRY;
  const start = async () => { w.boot(); w.said.length = 0; await w.orders.tick(); await w.orders.tick(); return w.said.filter((line) => /gone from the chain/.test(line)); };
  assert.deepEqual(await start(), [], 'it is there');
  w.publish({ ...ENTRY, packs: [{ ...PACK, id: 'p2' }] });
  assert.equal((await start()).length, 1, 'one of two counts as well');
  w.unread = new HireError('HIRE_LISTING_UNREAD');
  assert.deepEqual(await start(), []);
  w.unread = null;
  w.publish(bare);
  await w.orders.tick();
  assert.equal(w.said.length, 1, 'the next look tries again');
  assert.match(w.said[0], /^\[Packs\] Your packs are gone from the chain: p1 of "Questions about apples" \(agent-1\), and nobody took them off here\. .*packs add agent-1 "Questions about apples"$/);
  assert.equal((await start()).length, 1);
  w.publish(null);
  assert.deepEqual(await start(), [], 'the whole listing is off');

  // Taken off here, and put on again.
  w.orders.store.noteOff('agent-2', [LISTING], 'p1', true);
  w.publish(bare);
  assert.equal((await start()).length, 1, 'another sovagent\'s is another one');
  w.orders.store.noteOff('agent-1', [LISTING, 'apples'], 'p1', true);
  assert.deepEqual(await start(), []);
  w.orders.store.noteOff('agent-1', [LISTING], 'p1', false);
  assert.equal((await start()).length, 1);
});

test('a minute with nothing to do reads no order, also where a sovagent sells no packs', async (t) => {
  const w = packWorld(t, { more: [{ id: 'agent-none', iAddress: 'iNoPacksXXXXXXXXXXXXXXXXXXXXXXXXX' }] });
  await w.begun();
  w.boot();
  await w.orders.tick();
  const { store } = w.orders;
  const all = store.all;
  let reads = 0;
  store.all = () => { reads += 1; return all(); };
  await w.orders.tick();
  await w.orders.tick();
  assert.equal(reads, 0);
});

test('with packs off at Junction41 nothing is asked, signed or begun', async (t) => {
  const w = packWorld(t);
  w.isOn = false;
  const { code } = w.j41.order();
  w.orders.start();
  await w.orders.heard(w.agent, 'order.signature_needed', { orderCode: code });
  await settled();
  assert.deepEqual([w.calls, w.said, await w.orders.isOn()], [[], [], false]);
});
