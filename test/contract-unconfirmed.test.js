'use strict';
// Fix batch W3 (I1 a-c): a contract whose payment Junction41 reports and the seller's own Verus node never shows. It used
// to answer every call `payment_unconfirmed` for its whole term with one log line. Both owners are told once the short
// looks have run out; after 10 minutes the seller takes no new contract; after an hour it ends this one.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { world, NOW, BUYER, OTHER_BUYER } = require('./helpers/seller-world');
const { testKey } = require('./helpers/real-identity');

const TX1 = '1'.repeat(64);
const TX2 = '2'.repeat(64);
const MIN = 60;
/** Four buyers of one seller. */
const BUYERS = [BUYER, OTHER_BUYER, 'i5w5MuNik5NtLcYmNzcvaoixooEebB6MGV', 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq'];
const onDisk = (w, nonce) => JSON.parse(fs.readFileSync(path.join(w.dir, 'contracts', `${nonce}.json`), 'utf8'));

/** A seller with one paid contract; `node.shows` is what its own node says: true, false (not there), null (no answer). */
async function paid({ over = {}, credited = [{ txid: TX1, kind: 'initial', amount: '5' }], maxContracts = 5, data = false } = {}) {
  const t = { at: NOW };
  const node = { shows: false, only: null, asked: [] };
  const txCheck = async (txid) => { node.asked.push(txid); return node.only ? node.only.includes(txid) || node.shows : node.shows; };
  let w = await world({ txCheck, maxContracts, now: () => t.at, dataTerms: data ? { unitPrice: '0.5' } : {} });
  const req = await (data ? w.dataRequest(over) : w.request(over));
  const id = req.record.id;
  assert.equal((await w.engine.onContractRequested(id)).action, 'accepted');
  const set = (x, i = id) => w.records.set(i, { ...w.records.get(i), ...x });
  set({ state: 'active', credited });
  await w.engine.onContractEvent('contract.active', id);
  return {
    get w() { return w; }, node, req, id, nonce: req.nonce, set,
    later(s) { t.at = NOW + s; },
    at: () => t.at - NOW,
    /** A request of one buyer, on the model listing or on the dataset. */
    async request({ by = BUYER, data: d = false, ...o } = {}) {
      if (!w.buyers.has(by)) w.buyers.set(by, testKey());
      return (d ? w.dataRequest : w.request)({ buyer: by, buyerKey: w.buyers.get(by), ...o });
    },
    /** A contract that a buyer pays and the node does not show. */
    async buy(by) {
      const r = await this.request({ by });
      assert.equal((await w.engine.onContractRequested(r.record.id)).action, 'accepted');
      set({ state: 'active', credited: [{ txid: r.nonce, kind: 'initial', amount: '5' }] }, r.record.id);
      await w.engine.onContractEvent('contract.active', r.record.id);
      return r;
    },
    look: () => w.engine.onContractEvent('contract.recheck', id),
    rec: () => w.store.get(req.nonce),
    of: (type) => w.events.filter((e) => e.type === type),
    /** A new request: what the seller answers. */
    async ask(o = {}) {
      const r = await this.request(o);
      const out = await w.engine.onContractRequested(r.record.id);
      return out.ok ? out.action : out.reason;
    },
    async restart() {
      w.store.stop();
      const { records, ends } = w;
      w = await world({ txCheck, maxContracts, now: () => t.at, storeDir: w.dir, keys: w, j41: records });
      w.ends.push(...ends);
    },
  };
}

test('(a) the seller\'s owner is told once, when the short looks have run out, also across a restart', async () => {
  const c = await paid();
  c.later(110); await c.look();
  assert.deepEqual(c.of('contract.payment_unconfirmed'), []);
  c.later(230); await c.look();
  assert.deepEqual(c.of('contract.payment_unconfirmed').map((e) => e.data), [{ localId: c.nonce, contractId: c.id, side: 'seller', txids: [TX1], since: NOW }]);
  await c.look();
  await c.restart();
  await c.w.engine.reconcile();
  assert.deepEqual(c.of('contract.payment_unconfirmed'), [], 'not told again by the next start');
  assert.deepEqual(onDisk(c.w, c.nonce).unconfirmed, [TX1]);
  c.node.shows = true;
  await c.look();
  assert.deepEqual(['unconfirmed', 'unconfirmedAt'].filter((k) => k in c.rec()), [], 'nothing is left of it once the node shows it');
  assert.equal(c.rec().ledger.creditedSats, '500000000');
});

test('(a) a node that gives no answer is told the same; a payment that Junction41 takes back is not', async () => {
  const c = await paid();
  c.node.shows = null;
  c.later(230); await c.look();
  assert.equal(c.of('contract.payment_unconfirmed').length, 1);
  const d = await paid();
  d.set({ credited: [] });
  d.later(400); await d.look();
  assert.deepEqual(d.of('contract.payment_unconfirmed'), []);
  assert.equal('unconfirmedAt' in d.rec(), false);
  const e = await paid();
  e.set({ state: 'expired_unpaid' });
  e.later(400); await e.look();
  assert.deepEqual([e.of('contract.payment_unconfirmed').length, 'unconfirmed' in e.rec()], [0, false], 'a contract that was never paid waits for nothing');
});

test('(b) after 10 minutes nothing more is accepted from the buyer whose payment is stuck: no new contract, no renewal, until the node shows it', async () => {
  const c = await paid();
  c.later(10 * MIN); assert.equal(await c.ask(), 'accepted', 'not over 10 minutes yet');
  c.later(10 * MIN + 1);
  const said = c.w.answers.length;
  assert.equal(await c.ask(), 'payment_unconfirmed');
  assert.equal(await c.ask({ pred: c.nonce }), 'payment_unconfirmed');
  const asked = await c.w.request();
  assert.equal((await c.w.engine.onContractRequested(asked.record.id)).reason, 'payment_unconfirmed');
  // Never answered full: Junction41 would show a model listing as full to every buyer for 15 minutes.
  assert.equal(c.w.answers.length, said);
  assert.equal(c.w.store.has(asked.nonce), false, 'the request is asked again while it lives');
  assert.ok(c.w.logs.some((l) => new RegExp(`buyer's own payment.*contract ${c.id}.*not confirmed`).test(l)), 'the log says why');
  await c.restart();
  assert.equal(await c.ask(), 'payment_unconfirmed', 'a restart does not reset it');
  c.node.shows = true;
  await c.look();
  assert.equal(await c.ask(), 'accepted');
  const d = await paid();
  d.later(11 * MIN);
  const req = await d.request();
  await d.w.engine.reconcile();
  assert.equal(d.w.store.has(req.nonce), false);
  d.node.shows = true;
  await d.w.engine.reconcile();
  assert.equal(d.w.store.get(req.nonce).state, 'accepted', 'the same request, at the reconcile after');
});

test('(b) one buyer\'s stuck payments, or two buyers\', hold up nobody else on any listing; three buyers\' hold up everybody, until one is gone', async () => {
  const c = await paid({ maxContracts: 100 });
  const late = async (b) => { const r = await c.buy(b); c.later(c.at() + 11 * MIN); return r; };
  await c.buy(BUYERS[0]);
  await c.buy(BUYERS[0]);
  c.later(11 * MIN);
  for (const data of [false, true]) assert.equal(await c.ask({ by: BUYERS[1], data }), 'accepted', 'three payments, one buyer');
  assert.ok(c.w.answers.every((a) => !a.body.fullText));
  const two = await late(BUYERS[1]);
  for (const data of [false, true]) {
    assert.equal(await c.ask({ by: BUYERS[2], data }), 'accepted', 'two buyers');
    assert.equal(await c.ask({ by: BUYERS[1], data }), 'payment_unconfirmed');
  }
  const three = await c.buy(BUYERS[2]);
  c.later(c.at() + 10 * MIN);
  assert.equal(await c.ask({ by: BUYERS[3] }), 'accepted', 'the third is not over 10 minutes yet');
  c.later(c.at() + 1);
  for (const data of [false, true]) assert.equal(await c.ask({ by: BUYERS[3], data }), 'full', 'three buyers');
  assert.match(c.w.answers.at(-1).body.fullText, /^J41-CONTRACT-FULL\|/);
  assert.equal(await c.ask({ by: BUYERS[2], pred: three.nonce }), 'full', 'a renewal too');
  assert.ok(c.w.logs.some((l) => /full: payments of 3 buyers.*not confirmed/.test(l)), 'the log says why');
  await c.restart();
  assert.equal(await c.ask({ by: BUYERS[3] }), 'full', 'a restart does not reset it');
  await c.w.engine.endSoldById(two.record.id); // the owner answers for one
  assert.equal(await c.ask({ by: BUYERS[3] }), 'accepted');
  assert.equal(await c.ask({ by: BUYERS[2] }), 'payment_unconfirmed');
});

test('(b) three buyers\' stuck payments hold up nobody else while the node confirms other payments: only those that came after the last one it confirmed count', async () => {
  const c = await paid({ maxContracts: 100 });
  // Three buyers that name payments nobody made, each from its first minute on; a fourth buyer's is real.
  await c.buy(BUYERS[1]); await c.buy(BUYERS[2]);
  c.later(5 * MIN);
  const real = await c.request({ by: BUYERS[3] });
  assert.equal((await c.w.engine.onContractRequested(real.record.id)).action, 'accepted');
  c.set({ state: 'active', credited: [{ txid: TX2, kind: 'initial', amount: '5' }] }, real.record.id);
  c.node.only = [TX2];
  await c.w.engine.onContractEvent('contract.active', real.record.id);
  assert.equal(c.w.store.get(real.nonce).ledger.creditedTxids.length, 1);
  c.later(11 * MIN);
  const open = async (why) => { for (const data of [false, true]) assert.equal(await c.ask({ by: BUYERS[3], data }), 'accepted', why); };
  await open('the node confirmed a payment since theirs');
  assert.equal(await c.ask({ by: BUYERS[2] }), 'payment_unconfirmed', 'each of the three still waits for its own');
  await c.restart();
  await open('also after a restart');
  // From here on the node confirms nothing: two buyers' new payments are not enough, whatever is stuck from before.
  c.later(12 * MIN);
  const FRESH = ['iSnpbvt1EX7PTrz9CPBfq9fdqK4EXgUZdp', 'iCEMXWgTJ3zdjt4qUD5YgzUZoF69gNtXGP', 'iDJaidCodMAsaB9jH4xT8fB14VZRt4ZpPx'];
  await c.buy(FRESH[0]); await c.buy(FRESH[1]);
  c.later(23 * MIN);
  await open('two since then');
  await c.buy(FRESH[2]);
  c.later(34 * MIN);
  assert.equal(await c.ask({ by: BUYERS[3] }), 'full', 'three since then: the node is behind');
  assert.ok(c.w.logs.some((l) => /full: payments of 3 buyers.*not confirmed/.test(l)), 'those three');
});

test('(b) the payment of a contract that is over still holds up its buyer, and is still looked up, until the node shows it or the owner has answered for it', async () => {
  const c = await paid();
  await c.w.engine.reconcile();
  c.later(61 * MIN);
  await c.w.engine.reconcile();
  c.set({ settledAt: '2026-12-15T00:00:00.000Z', refundOwed: '5' });
  await c.w.engine.reconcile();
  assert.equal(c.rec().settled, true);
  assert.equal(await c.ask(), 'payment_unconfirmed');
  c.node.asked.length = 0;
  await c.w.engine.reconcile();
  assert.deepEqual(c.node.asked, [TX1], 'the settled contract is still looked at');
  assert.deepEqual(await c.w.engine.endSoldById(c.id), { contractId: c.id, state: 'ended', acknowledged: true });
  assert.equal(await c.ask(), 'accepted', 'the owner knows of it');
  c.node.asked.length = 0;
  await c.restart();
  await c.w.engine.reconcile();
  assert.deepEqual([c.node.asked, await c.ask()], [[], 'accepted'], 'for good');
  await assert.rejects(c.w.engine.endSoldById(c.id), (e) => e.code === 'not_live');
});

test('(b) the owner who ends the contract has answered for its payment', async () => {
  const c = await paid();
  c.later(11 * MIN);
  assert.equal(await c.ask(), 'payment_unconfirmed');
  assert.deepEqual(await c.w.engine.endSoldById(c.id), { contractId: c.id, state: 'ended', acknowledged: true });
  assert.equal(await c.ask(), 'accepted');
});

test('(c) after an hour the seller ends the contract, once, whatever its mode; a restart does not reset the hour', async () => {
  for (const over of [{ mode: 'pass' }, { mode: 'metered_term' }]) {
    const c = await paid({ over });
    c.later(59 * MIN);
    await c.w.engine.reconcile();
    assert.deepEqual(c.w.ends, []);
    await c.restart();
    await c.w.engine.reconcile();
    c.later(69 * MIN - 1);
    await c.w.engine.reconcile();
    assert.deepEqual(c.w.ends, [], 'the hour is over; the first look since the start is not 10 minutes ago yet');
    c.later(69 * MIN);
    await c.w.engine.reconcile();
    assert.equal(c.w.ends.length, 1, over.mode);
    assert.match(c.w.ends[0].body.text, /\|By:seller\|Reason:seller_revoked\|/);
    assert.deepEqual(c.of('contract.seller_ended').map((e) => [e.data.why, e.data.state]), [['payment_unconfirmed', 'ended']]);
    await c.w.engine.reconcile();
    assert.equal(c.w.ends.length, 1);
  }
});

test('(a-c) another payment reported later keeps the first one\'s clock, and has its own event', async () => {
  const c = await paid();
  c.later(240); await c.look();
  c.set({ credited: [{ txid: TX1, kind: 'initial', amount: '5' }, { txid: TX2, kind: 'topup', amount: '5' }] });
  await c.look();
  assert.deepEqual(c.rec().unconfirmedAt, { [TX1]: { since: NOW, told: true }, [TX2]: { since: NOW + 240 } });
  c.later(500); await c.look();
  assert.deepEqual(c.of('contract.payment_unconfirmed').map((e) => [e.data.txids, e.data.since]), [[[TX1], NOW], [[TX2], NOW + 240]]);
  c.later(60 * MIN); await c.w.engine.reconcile();
  assert.equal(c.w.ends.length, 1, 'an hour from the first report');
});

test('(c) a contract that its confirmed money still pays for is not ended for a top-up the node does not show', async () => {
  const two = [{ txid: TX1, kind: 'initial', amount: '5' }, { txid: TX2, kind: 'topup', amount: '5' }];
  const c = await paid();
  c.node.only = [TX1];
  c.set({ credited: two });
  await c.look();
  c.later(70 * MIN);
  await c.w.engine.reconcile();
  assert.deepEqual(c.w.ends, []);
  c.w.store.update(c.nonce, (r) => { r.ledger.cumPriceSats = '500000000'; }); // used up: every call waits for the top-up
  await c.w.engine.reconcile();
  assert.equal(c.w.ends.length, 1);
  const d = await paid({ data: true, over: { mode: 'metered_term' } });
  d.node.only = [TX1];
  d.set({ credited: two });
  await d.look();
  d.later(70 * MIN);
  d.w.store.update(d.nonce, (r) => { r.ledger.cumPriceSats = '450000000'; });
  await d.w.engine.reconcile();
  assert.deepEqual(d.w.ends, [], '0.5 left pays one query');
  d.w.store.update(d.nonce, (r) => { r.ledger.cumPriceSats = '460000000'; });
  await d.w.engine.reconcile();
  assert.equal(d.w.ends.length, 1, 'less than one query');
});

test('(c) after a start the node has 10 minutes before a contract is ended for it: one that gives no answer, and one that still syncs and knows no such transaction', async () => {
  for (const says of [null, false]) {
    const c = await paid();
    c.node.shows = says;
    c.later(180 * MIN); // the dispatcher was off meanwhile
    await c.restart();
    await c.w.engine.reconcile();
    c.later(190 * MIN - 1);
    await c.w.engine.reconcile();
    assert.deepEqual(c.w.ends, [], String(says));
    c.later(190 * MIN);
    await c.w.engine.reconcile();
    assert.equal(c.w.ends.length, 1, String(says));
    // The node catches up in time: nothing is ended.
    const d = await paid();
    d.node.shows = says;
    d.later(180 * MIN);
    await d.restart();
    await d.w.engine.reconcile();
    d.node.shows = true;
    d.later(185 * MIN);
    await d.w.engine.reconcile();
    d.later(200 * MIN);
    await d.w.engine.reconcile();
    assert.deepEqual([d.w.ends, d.rec().state, d.rec().ledger.creditedSats], [[], 'active', '500000000']);
  }
  // Junction41 does not say what was paid (the contract's record is not read): the node was not asked, nothing is ended.
  const e = await paid();
  e.later(180 * MIN);
  await e.restart();
  const read = e.w.client.getContract;
  e.w.client.getContract = async () => { throw new Error('Junction41 is away'); };
  await e.w.engine.reconcile();
  e.w.client.getContract = read;
  assert.deepEqual([e.w.ends, e.rec().sellerEnd], [[], undefined]);
});

test('(c) an end that could not be made is dropped when the node shows the payment meanwhile', async () => {
  const c = await paid();
  c.later(60 * MIN);
  c.w.endWith.hook = async () => { throw Object.assign(new Error('open dispute'), { statusCode: 409, code: 'DISPUTE_OPEN' }); };
  await c.w.engine.reconcile();
  assert.equal(c.rec().sellerEnd.done, false);
  c.w.endWith.hook = null;
  await c.restart();
  c.node.shows = true;
  const before = c.w.ends.length;
  await c.w.engine.reconcile();
  assert.deepEqual([c.w.ends.length, c.rec().sellerEnd, c.rec().state], [before, undefined, 'active']);
  const d = await paid();
  d.later(60 * MIN);
  d.w.endWith.hook = async () => { throw new Error('Junction41 is away'); };
  await d.w.engine.reconcile();
  d.w.endWith.hook = null;
  await d.w.engine.reconcile();
  assert.equal(d.rec().state, 'ended', 'still not shown: it is tried again');
});

test('a record kept by an older version gets its clock at the next look', async () => {
  const c = await paid();
  c.w.store.update(c.nonce, (r) => { delete r.unconfirmedAt; });
  c.later(1000); await c.look();
  assert.deepEqual(c.rec().unconfirmedAt, { [TX1]: { since: NOW + 1000 } });
});

test('M1: a top-up is not credited before the contract\'s first payment, so the first receipt counts as the buyer does', async () => {
  const c = await paid({ credited: [{ txid: TX1, kind: 'initial', amount: '5' }, { txid: TX2, kind: 'topup', amount: '3' }] });
  c.node.only = [TX2];
  await c.look();
  assert.deepEqual([c.rec().ledger.creditedSats, c.rec().unconfirmed], [undefined, [TX1, TX2]]);
  c.node.only = [TX1, TX2];
  await c.look();
  assert.deepEqual([c.rec().ledger.creditedSats, c.rec().ledger.creditedTxids, c.rec().unconfirmed], ['800000000', [TX1, TX2], undefined]);
});

test('M6: a payment credited to one contract is not credited to another', async () => {
  const c = await paid();
  c.node.shows = true;
  await c.look();
  const b = await c.w.request();
  await c.w.engine.onContractRequested(b.record.id);
  c.set({ state: 'active', credited: [{ txid: TX1, kind: 'initial', amount: '5' }] }, b.record.id);
  await c.w.engine.onContractEvent('contract.active', b.record.id);
  const r = c.w.store.get(b.nonce);
  assert.deepEqual([r.ledger.creditedSats, r.unconfirmed], [undefined, [TX1]]);
  assert.ok(c.w.logs.some((l) => l.includes('already credited to contract') && l.includes(c.id)));
  c.set({ credited: [{ txid: TX1, kind: 'initial', amount: '5' }, { txid: TX2, kind: 'topup', amount: '5' }] }, b.record.id);
  await c.w.engine.onContractEvent('contract.topup', b.record.id);
  assert.equal(c.w.store.get(b.nonce).ledger.creditedSats, undefined, 'a top-up still waits for that contract\'s own first payment');
  // Two contracts told of one payment at the same moment: one of them gets it.
  const d = await paid();
  const e = await d.w.request();
  await d.w.engine.onContractRequested(e.record.id);
  d.set({ state: 'active', credited: [{ txid: TX1, kind: 'initial', amount: '5' }] }, e.record.id);
  d.node.shows = true;
  await Promise.all([d.look(), d.w.engine.onContractEvent('contract.active', e.record.id)]);
  assert.deepEqual([d.nonce, e.nonce].map((n) => (d.w.store.get(n).ledger.creditedTxids || []).length).sort(), [0, 1]);
});

test('M6: with no node to ask, one payment is still credited to one contract only', async () => {
  const w = await world({ maxContracts: 5 });
  const reqs = [await w.request(), await w.request()];
  for (const r of reqs) {
    await w.engine.onContractRequested(r.record.id);
    w.records.set(r.record.id, { ...w.records.get(r.record.id), state: 'active', credited: [{ txid: TX1, kind: 'initial', amount: '5' }] });
    await w.engine.onContractEvent('contract.active', r.record.id);
  }
  assert.deepEqual(reqs.map((r) => w.store.get(r.nonce).ledger.creditedSats), ['500000000', undefined]);
});
