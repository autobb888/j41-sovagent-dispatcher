'use strict';
// 2B final fix wave (I3, ruling 2026-12-15): a lost last answer no longer costs an honest seller everything since its
// last checkpoint. The buyer counts the data queries it SENT to the seller that ended without a receipt (unreceipted):
// the relay took the request (it answered 200, or the connection broke after the request may have gone), and neither
// a receipt nor the seller's sealed refusal came back. Not counted: a query never sent (the buyer's own refusal, a relay
// refusal before forwarding, a connection never made), and an answer of 400 or more, which the seller does not bill.
// At any data checkpoint, the closing one included, the buyer signs a seller total in [own, own + unreceipted], takes it as
// its own count, spends the gap from the allowance and records it (the ledger, the owner's view, an event). Above that
// it is a divergence, as before. Kept with the contract record, so it survives a restart.
const test = require('node:test');
const assert = require('node:assert/strict');
require('./helpers/all-contract-modes'); // these contracts are metered
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-unreceipted-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher'), { recursive: true });

const SP = require('../src/spend-policy');
const { buyerWorld, holdNextAnswer } = require('./helpers/buyer-world');
const { SELLER, PAY, DATASET, DATA_LISTING } = require('./helpers/seller-world');
const { createDataHandler } = require('../src/contract-data-handler');
const { createScanGate } = require('../src/dataset-door');

const FIELDS = [{ name: 'id', type: 'number' }, { name: 'color', type: 'string' }, { name: 'name', type: 'string' }];
const ROWS = [{ id: 1, color: 'red', name: 'apple 1' }, { id: 2, color: 'green', name: 'apple 2' }, { id: 3, color: 'red', name: 'apple 3' }];
const RED = { where: [{ field: 'color', op: 'eq', value: 'red' }], q: '', offset: 0 };
const UNIT = 10000n;
const sats = (a) => { const [w, f = ''] = String(a).split('.'); return BigInt(w) * 100000000n + BigInt((f + '00000000').slice(0, 8)); };
const amt = (s) => { const f = (s % 100000000n).toString().padStart(8, '0').replace(/0+$/, ''); return `${s / 100000000n}${f ? `.${f}` : ''}`; };

async function active({ deposit = amt(UNIT * 30n) } = {}) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'unreceipted-')), 'rows.jsonl');
  fs.writeFileSync(file, ROWS.map((r) => `${JSON.stringify(r)}\n`).join(''));
  const ds = { file, fields: FIELDS, status: 'active' };
  const real = createScanGate();
  let t = null;
  const handler = createDataHandler({ datasets: (id) => (id === DATASET ? ds : null), scanGate: { acquire: () => (t.gateFull ? null : real.acquire()) } });
  t = await buyerWorld({ dataTerms: { fairUse: { rps: 1000, concurrent: 64, dailyUnits: 1000 } }, serveOpts: { data: handler } });
  Object.assign(t, { ds, gateFull: false });
  const { localId } = t.engine.requestContract({
    agentId: 'agent-b', seller: SELLER, listingId: DATA_LISTING, kind: 'data', datasetId: DATASET, mode: 'metered_term', term: 30,
    deposit, budget: '10', binding: { termsHash: t.w.datasets.termsHash, payAddress: PAY },
  });
  const outcome = await t.engine.whenDone(localId);
  assert.equal(outcome, 'active', t.engine.listContracts()[0].outcomeReason);
  t.localId = localId;
  t.id = t.store.get(localId).id;
  return t;
}
const L = (t) => t.store.get(t.localId).ledger;
const counts = (t) => [L(t).own.units, L(t).unreceipted || 0, L(t).unreceiptedPaid || 0];
const query = (t, q = RED) => t.engine.queryContract(t.localId, q);
const pauses = (t) => t.bus.filter((e) => e.type === 'contract.paused');
const finals = (t) => t.checkpoints.filter((c) => /\|Final:1\|/.test(c.text));
/** One query whose receipt is lost on the way back: the seller served and billed it. */
async function lose(t) {
  t.dropMsg = (msg) => msg.receipt !== undefined;
  await assert.rejects(query(t), (e) => e.code === 'no_receipt');
  t.dropMsg = null;
}
/** One more query out at the pause whose request was lost: counted, never served. */
async function lose2(t) {
  t.store.update(t.store.get(t.localId).nonce, (r) => { r.ledger.unreceipted += 1; });
}
/** The next relayed call is answered by `gen` instead (an async generator taking the real one). */
function nextRelay(t, gen) {
  const real = t.client.relayFrames;
  t.client.relayFrames = async function* relayFrames(id, token, wires) {
    t.client.relayFrames = real;
    yield* gen(() => real.call(this, id, token, wires));
  };
}
const relayError = (statusCode, code) => Object.assign(new Error(code), { statusCode, code });
const netError = (code) => Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error(code), { code }) });

/** Time passes for the spend gate: every recorded send moves a minute back (past its 30-second cooldown). */
function ageSends() {
  const h = SP.loadSendHistory();
  for (const r of h.global || []) r.timestamp -= 60_000;
  for (const list of Object.values(h.perJob || {})) for (const r of list) r.timestamp -= 60_000;
  SP.saveSendHistory(h);
}

test.beforeEach(() => SP._resetDispatcherRateLimit(false));

test('the last query\'s receipt is lost, then the end: Final:1 at the seller\'s total, the gap spent, recorded and told', async () => {
  const t = await active();
  await query(t);
  await query(t);
  await lose(t);
  assert.deepEqual(counts(t), [2, 1, 0], 'two served and settled; one sent, its receipt lost');
  assert.equal(pauses(t).length, 0, 'a lost receipt alone pauses nothing');
  await t.engine.endContract(t.localId, 'buyer');
  assert.equal(finals(t).length, 1);
  assert.match(finals(t)[0].text, /\|Units:3\|Price:0\.0003\|Final:1\|/, 'the seller is paid for the query it served');
  assert.deepEqual(counts(t), [3, 0, 1]);
  const told = t.bus.filter((e) => e.type === 'contract.unreceipted_paid');
  assert.deepEqual(told.map((e) => e.data), [{ localId: t.localId, contractId: t.id, units: 1, total: 3, final: true }]);
  t.engine.stop();
});

/** A lying seller: its own ledger holds `n` more units than it served, so it would countersign them. */
function inflate(t, n) {
  t.w.store.update(t.store.get(t.localId).nonce, (r) => {
    r.ledger.cumUnits += n;
    r.ledger.cumPriceSats = (BigInt(r.ledger.cumPriceSats) + UNIT * BigInt(n)).toString();
  });
}

test('a seller that claims one more than own + unreceipted at the closing checkpoint: a divergence, nothing signed', async () => {
  const t = await active();
  await query(t);
  await lose(t);
  inflate(t, 1); // it claims 3: own 1, one lost
  await t.engine.endContract(t.localId, 'buyer');
  assert.equal(finals(t).length, 0, 'the seller would have countersigned 3; the buyer did not sign it');
  assert.deepEqual(counts(t), [1, 1, 0], 'nothing is spent');
  t.engine.stop();
});

test('the same claim while the contract runs (a 402 proposal): paused, divergence, not co-signed', async () => {
  const t = await active({ deposit: amt(UNIT * 3n) });
  await query(t);
  await lose(t);
  inflate(t, 1);
  await assert.rejects(query(t));
  assert.deepEqual(pauses(t).map((e) => e.data.reason), ['divergence']);
  assert.equal(L(t).cp.units, 1, 'the last total signed is the one before the loss: nothing co-signed above it');
  assert.ok(t.checkpoints.every((c) => /\|Units:1\|/.test(c.text)), 'nor posted');
  assert.deepEqual(counts(t), [1, 1, 0]);
  t.engine.stop();
});

test('a query refused before it was sent does not raise the allowance: the closing total is the buyer\'s own count', async () => {
  const t = await active();
  await query(t);
  for (const e of [relayError(429, 'RATE_LIMITED'), relayError(502, 'SELLER_UNREACHABLE'), relayError(409, 'CONTRACT_NOT_ACTIVE'),
    relayError(503, 'RELAY_UNAVAILABLE'), netError('ECONNREFUSED'), netError('ENOTFOUND')]) {
    nextRelay(t, async function* refused() { throw e; }); // eslint-disable-line require-yield
    await assert.rejects(query(t));
    assert.deepEqual(counts(t), [1, 0, 0], `${e.code || e.cause.code}: never sent`);
  }
  // The seller's own sealed refusal: sent, and refused, so not served.
  t.gateFull = true;
  await assert.rejects(query(t), (e) => e.code === 'refused' && e.reason === 'dataset_busy');
  t.gateFull = false;
  assert.deepEqual(counts(t), [1, 0, 0], 'dataset_busy');
  await t.engine.endContract(t.localId, 'buyer');
  assert.match(finals(t)[0].text, /\|Units:1\|Price:0\.0001\|Final:1\|/);
  t.engine.stop();
});

test('what raises it: a query the relay took that ended with no receipt, unless its answer was 400 or more', async () => {
  const t = await active();
  const cases = [
    ['cut after the answer began', async function* cut(real) { for await (const x of real()) { yield x; throw relayError(502, 'RELAY_TRUNCATED'); } }],
    ['idle after the answer began', async function* idle(real) { for await (const x of real()) { yield x; throw relayError(408, 'TIMEOUT'); } }],
    ['the receipt came, then the stream was cut (a receipt never settled)', async function* late(real) {
      for await (const x of real()) { if (x.outcome) throw relayError(502, 'RELAY_TRUNCATED'); yield x; }
    }],
    ['the relay ended it with an error outcome and no frame', async function* none() { yield { outcome: 'error' }; }],
    ['the connection dropped after the request may have gone', async function* reset() { throw netError('ECONNRESET'); }], // eslint-disable-line require-yield
    ['a proxy before the relay answered 502, with no code of Junction41\'s', async function* proxy() { throw relayError(502, 'HTTP_ERROR'); }], // eslint-disable-line require-yield
    ['the relay took it and its stream ended empty', async function* empty() { throw relayError(502, 'RELAY_TRUNCATED'); }], // eslint-disable-line require-yield
    ['the relay\'s first line was too long', async function* long() { throw relayError(502, 'RESPONSE_TOO_LARGE'); }], // eslint-disable-line require-yield
    ['timed out before the relay answered', async function* slow() { throw relayError(408, 'TIMEOUT'); }], // eslint-disable-line require-yield
  ];
  let n = 0;
  for (const [what, gen] of cases) {
    nextRelay(t, gen);
    await assert.rejects(query(t), undefined, what);
    n += 1;
    assert.equal(L(t).unreceipted, n, what);
  }
  // A 410 answer whose receipt was lost: the seller bills nothing for it.
  t.ds.status = 'retired';
  t.dropMsg = (msg) => msg.receipt !== undefined;
  await assert.rejects(query(t), (e) => e.code === 'no_receipt');
  t.dropMsg = null;
  t.ds.status = 'active';
  // The seller served three of the nine and asked for a checkpoint before this query: the buyer signed its 3 units out of
  // the allowance. The six it never served stay open, and the 410 adds none.
  assert.deepEqual(counts(t), [3, 6, 3], 'a 410');
  assert.match(t.checkpoints.at(-1).text, /\|Units:3\|Price:0\.0003\|Final:0\|/);
  t.engine.stop();
});

test('a 402 proposal at own + unreceipted is co-signed, not a divergence, and spends the gap', async () => {
  const t = await active({ deposit: amt(UNIT * 3n) });
  await query(t);
  await query(t);
  await lose(t);
  await assert.rejects(query(t), (e) => e.code === 'no_credit');
  assert.equal(pauses(t).length, 0, 'not a divergence');
  assert.equal(L(t).cp.units, 3);
  assert.deepEqual(counts(t), [3, 0, 1]);
  assert.deepEqual(t.bus.filter((e) => e.type === 'contract.unreceipted_paid').map((e) => e.data),
    [{ localId: t.localId, contractId: t.id, units: 1, total: 3, final: false }]);
  // Topped up, the next receipt follows the total signed: it is not taken for one that skips the lost one.
  ageSends();
  await t.engine.topUp(t.localId, '0.001');
  await t.engine.whenTopupsReported(t.localId);
  const r = await query(t);
  assert.equal(r.receipt.cumUnits, 4);
  assert.equal(pauses(t).length, 0);
  assert.deepEqual(counts(t), [4, 0, 1]);
  t.engine.stop();
});

test('the allowance is kept with the contract: a restart between the loss and the end signs the seller\'s total', async () => {
  const t = await active();
  await query(t);
  await lose(t);
  t.restart();
  assert.deepEqual(counts(t), [1, 1, 0], 'read back from disk');
  await t.engine.endContract(t.localId, 'buyer');
  assert.match(finals(t)[0].text, /\|Units:2\|Price:0\.0002\|Final:1\|/);
  t.engine.stop();
});

test('a query that was out when the dispatcher stopped is counted at the next start, once', async () => {
  const t = await active();
  await query(t);
  const h = holdNextAnswer(t);
  const x = query(t).catch(() => null); // the seller has served it; its answer is still on the way
  await h.reached;
  assert.deepEqual([L(t).out, ...counts(t)], [1, 1, 0, 0]);
  t.restart();
  t.engine.start();
  assert.deepEqual([L(t).out, ...counts(t)], [0, 1, 1, 0]);
  h.release();
  await x;
  // Wiring fix wave (audit 3): the last run did not stop cleanly, so this run's first query asks the seller's total first:
  // the one that was out is paid from the allowance.
  await query(t);
  assert.deepEqual([L(t).out, ...counts(t)], [0, 3, 0, 1]);
  // Started again in this run (not a restart): the query out now is this engine's, and it counts it when it ends.
  const h2 = holdNextAnswer(t);
  const y = query(t).catch(() => null);
  await h2.reached;
  t.engine.start();
  assert.deepEqual([L(t).out, ...counts(t)], [1, 3, 0, 1], 'not counted while it is out');
  h2.release();
  await y;
  assert.equal(L(t).out, 0);
  assert.equal(L(t).own.units + L(t).unreceipted, 4, 'four sent in all');
  await t.engine.endContract(t.localId, 'buyer');
  assert.match(finals(t)[0].text, /\|Units:4\|Price:0\.0004\|Final:1\|/);
  t.engine.stop();
});

// 2B fix wave 2 (N1): resuming at the seller's count pays for the lost query once. The allowance was left open, so the
// same query could be charged again at the next checkpoint.
for (const choice of ['resume_accept_seller_count', 'resume_checkpoint']) {
  test(`N1: ${choice} spends the allowance: a seller then claiming own + the old allowance is refused`, async () => {
    const t = await active();
    await query(t);
    await lose(t);
    await query(t); // answered; the seller's third receipt does not follow the first, so the contract pauses
    assert.deepEqual(pauses(t).map((e) => e.data.reason), ['receipt_skipped']);
    assert.deepEqual(counts(t), [2, 1, 0]);
    await t.engine.pauseResolution(t.localId, choice, { acceptSellerCount: true });
    assert.deepEqual(counts(t), [3, 0, 1], 'the lost query is in the count now, and no longer open');
    inflate(t, 1); // the seller claims 4: own 3 + the allowance it was already paid for
    await t.engine.endContract(t.localId, 'buyer');
    assert.equal(finals(t).length, 0, 'not signed');
    assert.deepEqual(counts(t), [3, 0, 1]);
    t.engine.stop();
  });
}

test('N1: a resume at a count below what was lost keeps the rest of the allowance', async () => {
  const t = await active();
  await query(t);
  await lose(t);
  await query(t);
  await lose2(t);
  await t.engine.pauseResolution(t.localId, 'resume_accept_seller_count');
  assert.deepEqual(counts(t), [3, 1, 1], 'one paid for by the resume; the other, never served, still open');
  await t.engine.endContract(t.localId, 'buyer');
  assert.match(finals(t)[0].text, /\|Units:3\|/);
  t.engine.stop();
});

test('the owner sees the gap on the contract: what is open, and what was paid', () => {
  const { buyerView } = require('../src/harness-owner');
  const off = { approvals: { forContract: () => null }, autoTopUp: { status: () => null } };
  const c = { nonce: 'n', kind: 'data', datasetId: DATASET, ledger: { unreceipted: 2, unreceiptedPaid: 1 } };
  assert.deepEqual(buyerView(c, off).unreceipted, { open: 2, paid: 1 });
  assert.deepEqual(buyerView({ ...c, ledger: undefined }, off).unreceipted, { open: 0, paid: 0 });
  assert.equal(buyerView({ ...c, kind: undefined, ledger: {} }, off).unreceipted, null, 'a model contract has none');
});
