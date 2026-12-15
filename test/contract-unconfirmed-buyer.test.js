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

/** What makes the seller answer each of them; returns the undo. */
const NOT_READY = {
  payment_unconfirmed: unshown,
  contract_accepted: (w) => { w.w.store.update(w.localId, (r) => { r.state = 'accepted'; }); return () => w.w.store.update(w.localId, (r) => { r.state = 'active'; }); },
  seller_stopping: (w) => { w.gate.close(); return () => w.gate.reopen(); },
};
/** A world whose seller can stop and start again. */
async function stoppable(t, over) {
  let real = createCallGate();
  const gate = { enter: (o) => real.enter(o), closed: () => real.closed(), close: () => real.close(), reopen: () => { real = createCallGate(); } };
  const w = Object.assign(await wiredActive(t, { world: { serveOpts: { gate } } }, over), { gate });
  w.clock += 3600 - (w.clock % 3600); // at the top of an hour: the hour's count does not start again within a test's minutes
  return w;
}
const counted = (w) => [...measured(w), w.L().measure ? w.L().measure.errors : 0];

test('M4: payment_unconfirmed and contract_accepted before the first answered call, and seller_stopping, are not failed calls: not in the hour\'s count, not in the review\'s measure', async (t) => {
  const w = await stoppable(t);
  for (const reason of ['payment_unconfirmed', 'contract_accepted']) {
    const undo = NOT_READY[reason](w);
    await refused(w, reason);
    undo();
  }
  assert.equal((await w.call()).status, 200);
  assert.deepEqual(counted(w), [1, 1, 0]);
  NOT_READY.seller_stopping(w);
  await refused(w, 'seller_stopping');
  assert.deepEqual([counted(w), w.L().hour.failed], [[1, 1, 0], 0]);
});

test('M4: a seller that has answered a call has the money: payment_unconfirmed and contract_accepted are failed calls from then on, also after a restart', async (t) => {
  const w = await wiredActive(t);
  await w.call();
  w.restart();
  w.engine.start();
  let n = 1;
  for (const reason of ['payment_unconfirmed', 'contract_accepted']) {
    const undo = NOT_READY[reason](w);
    await refused(w, reason);
    undo();
    n += 1;
    assert.deepEqual([counted(w), w.L().hour.failed], [[n, n, n - 1], n - 1]);
  }
});

test('M4: payment_unconfirmed is excused again while a top-up waits that no receipt counts yet', async (t) => {
  const w = await wiredActive(t);
  await w.call();
  await topUp(w);
  const shown = unshown(w);
  await refused(w, 'payment_unconfirmed');
  assert.deepEqual(counted(w), [1, 1, 0]);
  shown();
  await w.call();
  assert.equal(w.L().deposits, '2', 'the receipt counts the top-up');
  unshown(w);
  await refused(w, 'payment_unconfirmed');
  assert.deepEqual(counted(w), [3, 3, 1]);
  // A renewal's receipts count what it carried in as well.
  w.store.update(w.localId, (r) => { r.carriedSats = '50000000'; r.ledger.deposits = '2.5'; });
  await refused(w, 'payment_unconfirmed');
  assert.deepEqual(counted(w), [4, 4, 2]);
});

test('M4: a seller that answers no call has two hours, not one minute more, across a restart', async (t) => {
  const w = await wiredActive(t);
  const shown = unshown(w);
  await refused(w, 'payment_unconfirmed');
  w.clock += 300;
  await refused(w, 'payment_unconfirmed'); // the owner is told: the run itself does not change after this
  w.clock += 4700;
  await refused(w, 'payment_unconfirmed');
  w.kill(); // nothing is written at the end: what was used is on disk
  w.engine.start();
  w.clock += 2199;
  await refused(w, 'payment_unconfirmed');
  assert.deepEqual(counted(w), [0, 0, 0]);
  w.clock += 1;
  await refused(w, 'payment_unconfirmed');
  assert.deepEqual([counted(w), w.L().hour.failed], [[1, 1, 1], 1]);
  // Another such answer in between is the same wait.
  shown();
  const undo = NOT_READY.contract_accepted(w);
  await refused(w, 'contract_accepted');
  assert.deepEqual(counted(w), [2, 2, 2]);
  // Answering a call gives none of it back.
  undo();
  await w.call();
  await topUp(w);
  unshown(w);
  await refused(w, 'payment_unconfirmed');
  assert.deepEqual(counted(w), [4, 4, 3]);
});

test('M4: a seller that stops has 10 minutes to be back; each stop uses up the two hours', async (t) => {
  const w = await stoppable(t);
  await w.call();
  let undo = NOT_READY.seller_stopping(w);
  await refused(w, 'seller_stopping');
  w.clock += 599;
  await refused(w, 'seller_stopping');
  assert.deepEqual(counted(w), [1, 1, 0]);
  w.clock += 1;
  await refused(w, 'seller_stopping');
  assert.deepEqual(counted(w), [2, 2, 1]);
  undo();
  await w.call(); // it is back
  undo = NOT_READY.seller_stopping(w);
  await refused(w, 'seller_stopping');
  assert.deepEqual(counted(w), [3, 3, 1], 'a new stop');
  assert.equal(w.L().excusedS, 601, 'and no refusal right after an answer is free');
  // One that refuses every other call: each refusal costs the time since the last answer, at most one stop's.
  for (let i = 0; i < 20; i += 1) {
    undo(); await w.call();
    w.clock += 3600;
    undo = NOT_READY.seller_stopping(w); await refused(w, 'seller_stopping');
  }
  assert.equal(counted(w)[2], 1 + 10, '10 of these 20 fit in what is left of the two hours');
});

test('M4: what a stop used up is on disk at once: a kill and a seller that is back give none of it back', async (t) => {
  const w = await stoppable(t);
  await w.call();
  let undo = NOT_READY.seller_stopping(w);
  await refused(w, 'seller_stopping');
  w.clock += 500;
  await refused(w, 'seller_stopping');
  w.kill();
  w.engine.start();
  undo();
  await w.call();
  undo = NOT_READY.seller_stopping(w);
  await refused(w, 'seller_stopping');
  assert.equal(w.L().excusedS, 502);
});

// The review's probe: one call a minute for a day on a pass, 110 refused and then one answered, each run of refusals for
// another reason. The record showed no error.
nodeTest('M4: a pass whose seller answers one call in 111 is counted as failing', { timeout: 180_000 }, async (t) => {
  const w = await stoppable(t, { mode: 'pass', budget: '10' });
  const reasons = Object.keys(NOT_READY);
  let undo = () => {};
  const free = [];
  let no = 0;
  for (let i = 0; i < 1440; i += 1) {
    const was = counted(w)[2];
    const reason = reasons[Math.floor(i / 111) % 3];
    if (i % 111 === 0) {
      undo();
      assert.equal((await w.call()).status, 200);
      undo = NOT_READY[reason](w);
    } else {
      await refused(w, reason);
      no += 1;
      if (counted(w)[2] === was) free.push(i);
    }
    if (i === 700) { w.restart(); w.engine.start(); }
    if (i === 893) { w.kill(); w.engine.start(); } // within the 10 minutes of a stop
    w.clock += 60;
  }
  // Excused: the first 10 minutes of each of the 4 times it was stopping, and nothing else.
  assert.deepEqual(free, [2, 5, 8, 11].flatMap((k) => Array.from({ length: 10 }, (_, j) => k * 111 + 1 + j)));
  const { calls, errors } = w.L().measure;
  assert.deepEqual([no, errors, calls], [1427, 1427 - 40, 1440 - 40]);
});

nodeTest('M4: a seller that is stopping 14 minutes of every 15 uses up its two hours, and is then counted as failing throughout', { timeout: 60_000 }, async (t) => {
  const w = await stoppable(t, { mode: 'pass', budget: '10' });
  let undo = () => {};
  const at = [];
  for (let i = 0; i < 300; i += 1) {
    const was = counted(w)[2];
    if (i % 15 === 0) { undo(); await w.call(); undo = NOT_READY.seller_stopping(w); } else {
      await refused(w, 'seller_stopping');
      if (counted(w)[2] === was) at.push(i);
    }
    w.clock += 60;
  }
  assert.equal(at.length, 119, 'the two hours at a minute each');
  assert.ok(at.every((i) => i < 12 * 15));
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
