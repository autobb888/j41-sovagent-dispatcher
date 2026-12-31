'use strict';
// Fix batch W3, the buyer's half, through cli.js's own client and the vendored SDK (test/helpers/wired-buyer.js): a seller
// whose node does not show the payment (I1 a), a wallet whose change is unconfirmed (M2), refusals that are not failed
// calls (M4), the seller's count a pause shows (M5), and the small races of M7.
const nodeTest = require('node:test');
const assert = require('node:assert/strict');
require('./helpers/all-contract-modes'); // these contracts are metered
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

const test = (name, fn) => nodeTest(name, { timeout: 60_000 }, fn);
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

// ── Fix round 2: every other refusal of the seller's counts as failed, unless it can be the buyer's own doing ──

const sellerRec = (w, fn) => w.w.store.update(w.localId, fn);
const inState = (state) => (w) => { sellerRec(w, (r) => { r.state = state; }); return () => sellerRec(w, (r) => { r.state = 'active'; }); };
/** The seller says the credit is gone, whatever was paid (on a pass it has to take it for a metered one to say so). */
function noCredit(w) {
  const was = { mode: w.w.store.get(w.localId).mode, creditedSats: sellerL(w).creditedSats };
  sellerRec(w, (r) => { r.mode = 'metered_term'; r.ledger.creditedSats = '0'; });
  return () => sellerRec(w, (r) => { r.mode = was.mode; r.ledger.creditedSats = was.creditedSats; });
}

// The review's probe: 120 calls, one a minute, 118 of them refused with one word.
for (const [mode, reason, refuse] of [
  ['per_request', 'contract_suspended', inState('suspended')], ['per_request', 'contract_paused', inState('paused')], ['per_request', 'contract_ended', inState('ended')],
  ['per_request', 'no_credit', noCredit], ['pass', 'contract_suspended', inState('suspended')], ['pass', 'no_credit', noCredit],
]) {
  nodeTest(`fix 2: ${mode}: a seller that refuses 118 of 120 calls with ${reason} has 118 errors`, { timeout: 60_000 }, async (t) => {
    const w = await stoppable(t, mode === 'pass' ? { mode, budget: '10' } : {});
    await w.call();
    const undo = refuse(w);
    for (let i = 0; i < 118; i += 1) { w.clock += 60; await refused(w, reason); }
    undo();
    await w.call();
    assert.deepEqual([w.L().measure.calls, w.L().measure.errors], [120, 118]);
    assert.deepEqual([w.L().prevHour.failed, w.L().hour.failed], [59, 59]);
  });
}

/** A buyer whose first answer cost more than it deposited: `units` is what the model said. */
const spent = (t, units = 12_000) => wiredActive(t, { world: { upstream: async () => ({ status: 200, headers: { 'content-type': 'application/json' },
  body: Buffer.from(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'abcd'.repeat(units) } }] })) }) } });

test('fix 2: a buyer out of credit by its own count too does not blame the seller; once its top-up is counted, it does', async (t) => {
  const w = await spent(t);
  assert.equal((await w.call()).status, 200);
  assert.match(w.L().balance, /^-/);
  for (let i = 0; i < 5; i += 1) { w.clock += 60; await refused(w, 'no_credit'); }
  assert.deepEqual([counted(w)[2], w.L().hour.failed], [0, 0]);
  await topUp(w);
  assert.equal((await w.call()).status, 200);
  assert.equal(w.L().deposits, '2', 'the receipt counts the top-up');
  sellerRec(w, (r) => { r.ledger.cumUnits = 20_000; r.ledger.cumPriceSats = r.ledger.creditedSats; });
  // 24,000 units at 0.0001 are more than the 2 paid in.
  await refused(w, 'no_credit');
  assert.equal(counted(w)[2], 0);
  // The seller's signed count is a little above the buyer's own, as two counts of a text may be: that one is what is billed.
  const counts = (own, acc) => w.store.update(w.localId, (r) => { r.ledger.own = { units: own }; r.ledger.acc = { ...r.ledger.acc, units: acc }; });
  counts(19_800, 20_000);
  await refused(w, 'no_credit');
  assert.equal(counted(w)[2], 0);
  counts(19_800, 19_900);
  await refused(w, 'no_credit');
  assert.equal(counted(w)[2], 1);
});

test('fix 2: a purchase the seller leaves unanswered for an unconfirmed payment: the owner is told why, also when that contract is over', async (t) => {
  const { buyerView } = require('../src/harness-owner');
  const OFF = { approvals: { forContract: () => null }, autoTopUp: { status: () => null } };
  const w = await wiredActive(t);
  unshown(w);
  await refused(w, 'payment_unconfirmed');
  const since = w.clock;
  const first = w.rec();
  await w.engine.endContract(w.localId, 'buyer');
  sellerRec(w, (r) => { r.unconfirmed = [first.txid]; r.unconfirmedAt = { [first.txid]: { since: 1 } }; });
  w.clock += 700;
  const { localId } = w.buy();
  for (let i = 0; i < 40 && !w.store.get(localId).outcome; i += 1) { await tick(); w.clock += 60; }
  assert.equal(await w.engine.whenDone(localId), 'seller_unavailable');
  const views = () => w.engine.listContracts().map((r) => ({ ...r, agentId: 'agent-b' }));
  const said = (id) => { const records = views(); return buyerView(records.find((r) => r.nonce === id), { ...OFF, at: w.clock, records }).unconfirmed; };
  const v = said(localId);
  assert.deepEqual([v.txids, v.since], [[first.txid], since]);
  assert.match(v.text, new RegExp(`has not confirmed your payment .*${first.txid}.*${first.id}`));
  assert.match(v.text, /new requests? .*unanswered.*do not pay again/i);
  assert.equal(w.sends.length, 1);
});

test('fix 2: a top-up the seller does not count yet is waited for out of the two hours; then its no_credit is a failed call', async (t) => {
  const w = await spent(t);
  await w.call();
  // What a renewal carried in is waited for the same way.
  w.store.update(w.localId, (r) => { r.carriedSats = '50000000'; });
  await refused(w, 'no_credit');
  assert.deepEqual(counted(w), [1, 1, 0]);
  w.store.update(w.localId, (r) => { delete r.carriedSats; });
  await topUp(w);
  const at = measured(w)[0];
  sellerRec(w, (r) => { r.ledger.creditedSats = '100000000'; }); // Junction41's news of it has not reached the seller
  await refused(w, 'no_credit');
  w.clock += 7197;
  await refused(w, 'no_credit');
  assert.deepEqual([measured(w)[0], counted(w)[2]], [at, 0]);
  assert.deepEqual(w.events('contract.payment_unconfirmed'), [], 'it does not say that its node shows no payment');
  w.clock += 60;
  await refused(w, 'no_credit');
  await refused(w, 'no_credit');
  assert.equal(counted(w)[2], 2);
  // One that Junction41 did not take, or that would not pay for a call either, changes nothing: the buyer is out of credit.
  for (const x of [{ failed: 'report: TX_INVALID' }, { owed: true }, { amount: '0.1' }]) {
    const [tu] = w.rec().topups;
    w.store.update(w.localId, (r) => { r.topups = [{ ...tu, ...x }]; });
    await refused(w, 'no_credit');
    assert.equal(counted(w)[2], 2, Object.keys(x)[0]);
    w.store.update(w.localId, (r) => { r.topups = [tu]; });
  }
});

test('fix 2: a call refused no_credit for what the buyer\'s own other call holds is not the seller failing; alone, it is', async (t) => {
  const w = await wiredActive(t, { world: { quietWaitMs: 50, serveOpts: { upstreamConfig: () => ({ endpointUrl: 'https://model.example/v1' }) } } });
  await w.call();
  const errors = () => counted(w)[2];
  let answer;
  const real = w.upstream;
  w.upstream = async (c) => { await new Promise((r) => { answer = r; }); return real(c); };
  const held = w.call(); // it declares no max_tokens: the seller holds the model's whole output, more than the deposit
  await until(() => answer, 'the first call is at the model');
  await refused(w, 'no_credit');
  assert.equal(errors(), 0);
  answer();
  assert.equal((await held).status, 200);
  const undo = noCredit(w);
  await refused(w, 'no_credit');
  assert.equal(errors(), 1);
  undo();
  // One that declares a small output holds little: the credit is not gone for it.
  answer = null;
  const small = w.engine.contractCall(w.localId, { path: '/v1/chat/completions', body: JSON.stringify({ model: 'm', max_tokens: 5, messages: [{ role: 'user', content: 'hi' }] }) });
  await until(() => answer, 'the small call is at the model');
  const again = noCredit(w);
  await refused(w, 'no_credit');
  assert.equal(errors(), 2);
  // Nor are two that are out together, whichever of them went first.
  const answers = [];
  w.server.rules.beforeAnswer = () => new Promise((r) => answers.push(r));
  const both = [refused(w, 'no_credit')];
  await until(() => answers.length === 1, 'the first is refused, its answer on the way');
  both.push(refused(w, 'no_credit'));
  await until(() => answers.length === 2, 'the second too');
  w.server.rules.beforeAnswer = null;
  for (const go of answers) go();
  await Promise.all(both);
  assert.equal(errors(), 2);
  again();
  answer();
  await small;
});

test('fix 2: a data query is out of credit below one unit price: the seller is not blamed there, and is above it', async (t) => {
  const w = await wiredActive(t, { data: true });
  await w.call();
  const no = (e) => e.code === 'no_credit';
  const undo = noCredit(w);
  await assert.rejects(w.call(), no);
  assert.equal(counted(w)[2], 1);
  undo();
  // 10,000 queries at 0.0001 are what was paid in.
  w.store.update(w.localId, (r) => { r.ledger.own = { units: 9999 }; });
  noCredit(w);
  await assert.rejects(w.call(), no);
  assert.equal(counted(w)[2], 2, 'one is left');
  // One whose receipt was lost may have been billed.
  w.store.update(w.localId, (r) => { r.ledger.unreceipted = 1; });
  await assert.rejects(w.call(), no);
  assert.equal(counted(w)[2], 2);
  // Half the price of a query is left: it pays for none.
  w.store.update(w.localId, (r) => { r.ledger.deposits = '1.00005'; });
  await assert.rejects(w.call(), no);
  assert.equal(counted(w)[2], 2);
});

test('fix 2: a pass has no credit to run out of, also one that cost nothing', async (t) => {
  const w = await wiredActive(t, {}, { mode: 'pass', budget: '10' });
  w.store.update(w.localId, (r) => { r.price = '0'; });
  noCredit(w);
  await refused(w, 'no_credit');
  assert.equal(counted(w)[2], 1);
});

test('fix 2: contract_suspended is not the seller failing once the buyer\'s record says so too, read again from Junction41 when the two differ', async (t) => {
  const w = await wiredActive(t);
  await w.call();
  // Junction41 suspended it while the call was on its way: the buyer had not heard.
  inState('suspended')(w);
  w.w.records.set(w.id, { ...w.w.records.get(w.id), state: 'suspended' });
  await refused(w, 'contract_suspended');
  assert.deepEqual([w.rec().state, counted(w)[2], w.L().hour.failed], ['suspended', 0, 0]);
  await refused(w, 'contract_suspended');
  assert.equal(counted(w)[2], 0);
});

test('fix 2: while Junction41 says active it is the seller failing; Junction41 is asked once a minute, and one that does not answer excuses nothing', async (t) => {
  const w = await wiredActive(t);
  await w.call();
  inState('suspended')(w);
  const asked = () => w.server.hits.filter((h) => h === `GET /v1/contracts/${w.id}`).length;
  const before = asked();
  for (let i = 0; i < 5; i += 1) await refused(w, 'contract_suspended');
  assert.deepEqual([asked() - before, counted(w)[2]], [1, 5]);
  w.clock += 60;
  const real = w.client.getContract;
  w.client.getContract = async () => { throw E(503, 'DOWN'); };
  await refused(w, 'contract_suspended');
  w.client.getContract = real;
  assert.equal(counted(w)[2], 6);
  // Suspended at Junction41 since: the next minute's question finds it.
  w.w.records.set(w.id, { ...w.w.records.get(w.id), state: 'suspended' });
  w.clock += 60;
  await refused(w, 'contract_suspended');
  assert.deepEqual([w.rec().state, counted(w)[2]], ['suspended', 6]);
});

test('fix 2: contract_paused for a call that was out when this buyer paused is its own doing', async (t) => {
  const w = await wiredActive(t);
  await w.call();
  inState('paused')(w);
  w.server.rules.relay = () => { w.store.update(w.localId, (r) => { r.paused = { reason: 'owner', at: w.clock }; }); return null; };
  await refused(w, 'contract_paused');
  assert.equal(counted(w)[2], 0);
});

test('fix 2: what the buyer caused is not counted, whatever it says; any other word is the seller\'s, whatever its status', async (t) => {
  const w = await wiredActive(t);
  await w.call();
  inState('suspended')(w);
  const says = async (status, reason) => {
    w.tamperMsg = (m) => (m.reason ? { reqId: m.reqId, status, reason } : null);
    w.tamperOutcome = (o) => (reason === 'checkpoint_required' ? reason : o);
    await refused(w, reason);
    return counted(w)[2];
  };
  for (const [status, reason] of [[409, 'replay'], [400, 'key_confirm'], [409, 'checkpoint_required'], [400, 'bad_frame'], [400, 'incomplete_request']]) {
    assert.equal(await says(status, reason), 0, reason);
  }
  assert.equal(await says(404, 'unknown_path'), 1);
  assert.equal(await says(409, 'not_today'), 2);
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

test('M2: a wallet that says that its coins wait for a block is waited for, whatever else it says', async (t) => {
  const w = await wired(t);
  let tries = 0;
  w.walletError = () => { tries += 1; return tries < 3 ? Object.assign(new Error('Your coins are waiting for the next block. Try again in a minute or two. Nothing was sent.'), { code: 'COINS_WAIT_FOR_BLOCK' }) : null; };
  w.walletUnconfirmed = async () => false;
  const { localId } = w.buy();
  assert.equal(await w.engine.whenDone(localId), 'active', w.store.get(localId).outcomeReason);
  assert.deepEqual([tries, w.sends.length], [3, 1]);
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
    assert.deepEqual(require('../src/spend-policy').loadSendHistory().global.filter((r) => r.reserved), [], 'its place in the hour is free again');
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
