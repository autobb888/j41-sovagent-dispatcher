'use strict';
// Fix batch W3, the buyer's half, through cli.js's own client and the vendored SDK (test/helpers/wired-buyer.js): a seller
// whose node does not show the payment (I1 a), a wallet whose change is unconfirmed (M2), refusals that are not failed
// calls (M4), the seller's count a pause shows (M5), and the small races of M7.
const nodeTest = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-unconfirmed-buyer-'));
process.env.HOME = TEST_HOME;
process.env.NODE_ENV = 'test';
os.homedir = () => TEST_HOME;
fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher'), { recursive: true });

const SP = require('../src/spend-policy');
const { createCallGate } = require('../src/contract-gate');
const { E } = require('./helpers/j41-rules');
const { wired, wiredActive } = require('./helpers/wired-buyer');

const test = (name, fn) => nodeTest(name, { timeout: 20_000 }, fn);
const tick = () => new Promise((r) => setTimeout(r, 5));
async function until(fn, what, ms = 8000) {
  for (const t0 = Date.now(); ;) { const v = await fn(); if (v) return v; if (Date.now() - t0 > ms) throw new Error(`timed out: ${what}`); await tick(); }
}
const sellerL = (w) => w.w.store.get(w.localId).ledger;
nodeTest.beforeEach(() => SP._resetDispatcherRateLimit(false));

/** The seller's node does not show the payment: its record has no credit and names the transaction. Returns the undo. */
function unshown(w) {
  const { creditedSats } = sellerL(w);
  w.w.store.update(w.localId, (r) => { r.unconfirmed = [w.rec().txid]; r.ledger.creditedSats = '0'; });
  return () => w.w.store.update(w.localId, (r) => { delete r.unconfirmed; r.ledger.creditedSats = creditedSats; });
}
const refused = async (w, reason) => { const r = await w.call(); assert.equal(r.refused, reason); };
/** A top-up, past the spend gate's 30-second cooldown. */
function topUp(w) {
  const h = SP.loadSendHistory();
  for (const r of h.global || []) r.timestamp -= 60_000;
  for (const list of Object.values(h.perJob || {})) for (const r of list) r.timestamp -= 60_000;
  SP.saveSendHistory(h);
  return w.engine.topUp(w.localId, '1');
}
const measured = (w) => [w.L().measure ? w.L().measure.calls : 0, w.L().hour ? w.L().hour.calls : 0];

// ── I1 (a) ──

test('I1 a: the buyer\'s owner is told once when the seller has answered payment_unconfirmed for as long as its short looks last, across a restart', async (t) => {
  const w = await wiredActive(t);
  const shown = unshown(w);
  const since = w.clock;
  await refused(w, 'payment_unconfirmed');
  w.clock += 229;
  await refused(w, 'payment_unconfirmed');
  assert.deepEqual(w.events('contract.payment_unconfirmed'), []);
  w.restart();
  w.engine.start();
  w.clock = since + 230;
  await refused(w, 'payment_unconfirmed');
  await refused(w, 'payment_unconfirmed');
  assert.deepEqual(w.events('contract.payment_unconfirmed'), [{ localId: w.localId, contractId: w.id, side: 'buyer', txids: [w.rec().txid], since }]);
  shown();
  assert.equal((await w.call()).status, 200);
  assert.equal(w.rec().refusing, null, 'an answer ends it');
  // A later wait is a new one.
  unshown(w);
  await refused(w, 'payment_unconfirmed');
  assert.equal(w.events('contract.payment_unconfirmed').length, 1);
});

test('I1 a: a call that gets no answer of the seller\'s does not end the wait: the owner is still told once', async (t) => {
  const w = await wiredActive(t);
  unshown(w);
  const since = w.clock;
  await refused(w, 'payment_unconfirmed');
  w.clock += 230;
  await refused(w, 'payment_unconfirmed');
  w.server.rules.relay = () => E(502, 'SELLER_UNREACHABLE');
  await assert.rejects(w.call());
  w.server.rules.relay = null;
  w.clock += 300;
  await refused(w, 'payment_unconfirmed');
  assert.deepEqual(w.events('contract.payment_unconfirmed').map((e) => e.since), [since]);
});

// ── M4 ──

test('M4: payment_unconfirmed, seller_stopping and contract_accepted are not failed calls: not in the hour\'s count, not in the review\'s measure', async (t) => {
  const gate = createCallGate();
  const w = await wiredActive(t, { world: { serveOpts: { gate } } });
  assert.equal((await w.call()).status, 200);
  assert.deepEqual(measured(w), [1, 1]);
  const shown = unshown(w);
  await refused(w, 'payment_unconfirmed');
  shown();
  w.w.store.update(w.localId, (r) => { r.state = 'accepted'; });
  await refused(w, 'contract_accepted');
  w.w.store.update(w.localId, (r) => { r.state = 'active'; });
  gate.close();
  await refused(w, 'seller_stopping');
  assert.deepEqual(measured(w), [1, 1]);
  assert.deepEqual([w.L().hour.failed, w.L().measure.errors], [0, 0]);
});

test('M4: a seller that gives nothing but such answers for two hours is failing, and is counted', async (t) => {
  const w = await wiredActive(t);
  unshown(w);
  await refused(w, 'payment_unconfirmed');
  w.clock += 7199;
  await refused(w, 'payment_unconfirmed');
  assert.deepEqual(measured(w), [0, 0]);
  w.clock += 1;
  await refused(w, 'payment_unconfirmed');
  assert.deepEqual([measured(w), w.L().hour.failed, w.L().measure.errors], [[1, 1], 1, 1]);
  // Another such answer in between is the same wait.
  w.w.store.update(w.localId, (r) => { r.state = 'accepted'; });
  await refused(w, 'contract_accepted');
  assert.deepEqual(measured(w), [2, 2]);
});

// ── M5 ──

test('M5: the pause after a kill shows the count the seller gave, not the buyer\'s own twice', async (t) => {
  const w = await wiredActive(t);
  await w.call();
  w.server.rules.beforeAnswer = () => new Promise(() => {});
  w.call().catch(() => {});
  await until(() => sellerL(w).calls === 2, 'served');
  w.kill();
  w.server.rules.beforeAnswer = null;
  w.engine.start();
  await assert.rejects(w.call(), { code: 'contract_paused' });
  const { buyerUnits, sellerUnits } = w.rec().paused;
  assert.deepEqual([buyerUnits, sellerUnits], [w.L().own.units, sellerL(w).cumUnits]);
  assert.ok(sellerUnits > buyerUnits);
  assert.equal(w.events('contract.paused').at(-1).sellerUnits, sellerUnits);
});

// ── M2 ──

const dry = () => new Error('No UTXOs available — wallet is empty or all outputs are unconfirmed');
test('M2: a purchase that finds no spendable output while the last payment is unconfirmed waits for it, and pays once', async (t) => {
  for (const error of [dry(), new Error('Insufficient funds: need 105020000 satoshis, have 5000')]) {
    const w = await wired(t);
    let [tries, looks] = [0, 0];
    w.walletError = () => { tries += 1; return looks < 3 ? error : null; };
    w.walletUnconfirmed = async () => { looks += 1; return looks < 3; };
    const { localId } = w.buy();
    assert.equal(await w.engine.whenDone(localId), 'active', w.store.get(localId).outcomeReason);
    assert.deepEqual([looks, tries, w.sends.length], [3, 2, 1], 'tried again once the change is confirmed, not before');
    assert.ok(w.logs.some((l) => /not paid yet: .*unconfirmed/.test(l)));
  }
});

test('M2: it waits no longer than the time to pay', async (t) => {
  const w = await wired(t);
  w.walletError = dry;
  w.walletUnconfirmed = async () => true;
  const { localId } = w.buy();
  assert.equal(await w.engine.whenDone(localId), 'gate_refused');
  assert.deepEqual([w.store.get(localId).outcomeReason, w.sends.length], ['wallet_pending', 0]);
});

test('M2: a wallet that is short with nothing unconfirmed ends the purchase as before; so does any other failure, and a wallet that cannot say', async (t) => {
  for (const [error, unconfirmed] of [[dry(), async () => false], [new Error('The signer refused'), async () => true], [dry(), async () => { throw new Error('Junction41 is down'); }], [dry(), null]]) {
    const w = await wired(t);
    w.walletError = () => error;
    w.walletUnconfirmed = unconfirmed;
    const { localId } = w.buy();
    assert.equal(await w.engine.whenDone(localId), 'gate_refused');
    assert.match(w.store.get(localId).outcomeReason, /^wallet: /);
    assert.equal(w.sends.length, 0);
  }
});

test('M2: a payment that may have gone out is never sent again, whatever the wallet says is unconfirmed', async (t) => {
  const w = await wired(t);
  w.walletError = () => Object.assign(dry(), { broadcastAmbiguous: true });
  w.walletUnconfirmed = async () => true;
  const { localId } = w.buy();
  await w.engine.whenDone(localId);
  assert.equal(w.store.get(localId).step, 'pay_unknown');
});

// ── M7 ──

test('M7: a stop that comes while the wallet is asked sends nothing, and the next run pays', async (t) => {
  const w = await wired(t);
  let answer;
  w.walletPending = () => new Promise((r) => { answer = r; });
  const { localId } = w.buy();
  await until(() => answer, 'the wallet is asked');
  w.engine.stop();
  answer(null);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(w.sends.length, 0);
  assert.equal(w.store.get(localId).payIntent, undefined);
  w.walletPending = async () => null;
  w.restart();
  w.engine.start();
  assert.equal(await w.engine.whenDone(localId), 'active');
  assert.equal(w.sends.length, 1);
});

test('M7: a contract that expires, or whose time to pay passes, while the wallet is asked is not paid', async (t) => {
  for (const meanwhile of [
    async (w, id) => { const r = [...w.w.records.values()].find((x) => x.nonce === id); w.w.records.set(r.id, { ...r, state: 'expired_unpaid' }); await w.engine.onContractEvent('contract.expired_unpaid', r.id); },
    async (w) => { w.clock += 3600; },
  ]) {
    const w = await wired(t);
    let answer;
    w.walletPending = () => new Promise((r) => { answer = r; });
    const { localId } = w.buy();
    await until(() => answer, 'the wallet is asked');
    await meanwhile(w, localId);
    answer(null);
    assert.equal(await w.engine.whenDone(localId), 'expired_unpaid');
    assert.equal(w.sends.length, 0);
  }
});

test('M7: a resync the seller refuses is not one that was made: the next call makes it', async (t) => {
  const w = await wiredActive(t);
  await w.call();
  w.kill();
  w.engine.start();
  w.w.store.update(w.localId, (r) => { r.state = 'accepted'; }); // the seller's own news of the contract is late: 409 to anything
  await refused(w, 'contract_accepted');
  w.w.store.update(w.localId, (r) => { r.state = 'active'; });
  const before = w.relayed();
  assert.equal((await w.call()).status, 200);
  assert.equal(w.relayed() - before, 2, 'the resync and the call');
  await w.call();
  assert.equal(w.relayed() - before, 3);
});

test('M7: with no receipt yet, a seller that is not ready to make its statement has not made a false one', async (t) => {
  const w = await wiredActive(t);
  w.server.rules.beforeAnswer = () => new Promise(() => {});
  w.call().catch(() => {});
  await until(() => sellerL(w).calls === 1, 'served');
  w.kill();
  w.server.rules.beforeAnswer = null;
  w.engine.start();
  w.w.store.update(w.localId, (r) => { r.state = 'accepted'; });
  await refused(w, 'contract_accepted');
  assert.equal(w.L().faults, 0);
});

test('M7: TXID_ALREADY_USED for a top-up whose refund was filed: the answer lost, the note that it is owed is kept', async (t) => {
  let first = true;
  const w = await wiredActive(t, { rules: { payment: (c, b) => {
    if (b.kind !== 'topup') return null;
    // The contract ends as the top-up goes out; Junction41 files the refund and the answer is lost; then the txid is known.
    if (first) { first = false; w.w.records.set(c.id, { ...c, state: 'ended', endReason: 'term' }); return E(502, 'BAD_GATEWAY'); }
    return E(409, 'TXID_ALREADY_USED');
  } } });
  const r = await topUp(w);
  assert.deepEqual([r.reported, r.owed], [true, true]);
  assert.equal(w.rec().topups[0].owed, true);
  assert.deepEqual(w.events('contract.topup_owed'), [{ localId: w.localId, contractId: w.id, txid: r.txid, amount: '1' }]);
});

test('M7: TXID_ALREADY_USED for a top-up that was credited before the contract ended is as before; with no word on which, it is reported again', async (t) => {
  let n = 0;
  const w = await wiredActive(t, { rules: { payment: (c, b) => {
    if (b.kind !== 'topup') return null;
    n += 1;
    if (n === 1) { w.w.records.set(c.id, { ...c, state: 'ended', endReason: 'term', credited: [...c.credited, { txid: b.txid, kind: 'topup', amount: '1' }] }); return E(502, 'BAD_GATEWAY'); }
    return E(409, 'TXID_ALREADY_USED');
  } } });
  const get = w.client.getContract;
  let away = 1;
  w.client.getContract = async (id) => { if (n >= 2 && (away -= 1) >= 0) throw E(503, 'UNAVAILABLE'); return get(id); };
  const r = await topUp(w);
  await until(() => w.rec().topups[0].reported, 'reported');
  assert.deepEqual([w.rec().topups[0].owed, w.rec().topups[0].txid, w.events('contract.topup_owed')], [false, r.txid, []]);
  assert.ok(n >= 3);
});
