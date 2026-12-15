'use strict';
// Stage 2B Task 4: the buyer's dispatcher requests a data contract on one dataset and queries it (design 2026-12-15
// §3.4; plan 2B "A query, exact", "Units", "resultHash", Review focus 1), against the real seller engines.
//
// A data request carries its kind and datasetId; its J41-CONTRACT text says Kind:data and Dataset:<id>, with the
// dataset record's terms, Terms hash and Currency. queryContract sends the sealed POST /data/query
// {"where":[…], "q": text, "offset": n} and returns {rows, total, nextOffset, receipt}. An answered query (status
// below 400) is one unit of the buyer's own count; nothing else is. Every data receipt must carry resultHash, the sha256
// of the answer as received (its parts' text joined, as UTF-8): one without it, or with another, pauses the contract
// receipt_result_hash; that query is not counted as served, and its receipt is kept. Fix round 1: every data receipt
// bills exactly unitsIn 1 for an answer (0 for a refused or failed query) and unitsOut 0, else receipt_units; a receipt paused
// for its own units or answer is kept as evidence but never settled, so no checkpoint signs it; a data checkpoint is
// exact (no tokenizer band); an answer without a receipt returns no rows (no_receipt).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

// Sandbox HOME before spend-policy loads: it resolves its paths from os.homedir() at require time.
const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-data-query-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher'), { recursive: true });

const SP = require('../src/spend-policy');
const { buyerWorld } = require('./helpers/buyer-world');
const { SELLER, PAY, DATASET, DATA_LISTING } = require('./helpers/seller-world');
const { createDataHandler } = require('../src/contract-data-handler');
const { createScanGate } = require('../src/dataset-door');
const { pieces } = require('../src/access-contract-serve');
const { createBuyerFleet } = require('../src/harness-fleet');
const { REASONS } = require('../src/harness-events');
const { DISPUTABLE } = require('../src/access-contract-buyer');
const { buildContractText, contractRef } = require('@junction41/sovagent-sdk/dist/signing/contract-messages.js');

const sha256hex = (b) => crypto.createHash('sha256').update(b).digest('hex');
const FIELDS = [{ name: 'id', type: 'number' }, { name: 'color', type: 'string' }, { name: 'name', type: 'string' }];
const apple = (i, color = 'red', name = `apple ${i}`) => ({ id: i, color, name });
const ROWS = [apple(1), apple(2, 'green'), apple(3)];
const RED = { where: [{ field: 'color', op: 'eq', value: 'red' }], q: '', offset: 0 };
const answerOf = (rows, total, nextOffset) => JSON.stringify({ rows, total, nextOffset });
const rec = (t) => t.store.get(t.localId);
/** A query naming a field the dataset does not publish: 400 bad_query, a 0-unit receipt. */
const BAD_Q = { where: [{ field: 'weight', op: 'eq', value: 1 }] };
/** One unit of the seller world's data terms (0.0001), in sats; amounts as the seller writes them. */
const UNIT = 10000n;
const sats = (a) => { const [w, f = ''] = String(a).replace('-', '').split('.'); const v = BigInt(w) * 100000000n + BigInt((f + '00000000').slice(0, 8)); return String(a).startsWith('-') ? -v : v; };
const amt = (s) => { const v = s < 0n ? -s : s; const f = (v % 100000000n).toString().padStart(8, '0').replace(/0+$/, ''); return `${s < 0n ? '-' : ''}${v / 100000000n}${f ? `.${f}` : ''}`; };
/** A receipt billing `extra` units more than the seller served, every total kept consistent: only the units lie. */
const overbill = (extra) => (r) => {
  const add = BigInt(extra) * UNIT;
  return { ...r, unitsIn: r.unitsIn + extra, price: amt(sats(r.price) + add), cumUnits: r.cumUnits + extra, cumPrice: amt(sats(r.cumPrice) + add), balance: amt(sats(r.balance) - add) };
};
/** Data terms with room for many queries a day (the seller world's default is 10). */
const MANY = { dataTerms: { fairUse: { rps: 1000, concurrent: 64, dailyUnits: 1000 } } };
/** `n` honest answered queries, one after another. */
async function answered(t, n) {
  for (let i = 0; i < n; i += 1) await query(t);
}
const pauses = (t) => t.bus.filter((e) => e.type === 'contract.paused');

/** Backend test/fixtures/contract-text-goldens.json (sha256 2b05ab79…), its three "data contract, …" entries, copied byte for byte. */
const GOLDEN_BASE = {"nonce": "a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1", "buyer": "iBuyer1111111111111111111111111111", "seller": "iSeller111111111111111111111111111", "listing": "7c1e0d2a-9b3f-4e5d-8a6b-1c2d3e4f5a6b", "kind": "data", "currency": "VRSCTEST", "pay": "iSeller111111111111111111111111111", "feePay": "iFee11111111111111111111111111111", "buyerKey": "c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3", "buyerSig": "d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4", "relay": "e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5", "wrap": "f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6", "sgToBuyer": false, "sgToSeller": false, "sgEpoch": 0, "carry": "0", "ts": 1765800000};
const DATA_TEXT_GOLDENS = [
  { name: "data contract, per_request, a named dataset", params: { ...GOLDEN_BASE, ...{"dataset": "orchard-2026", "mode": "per_request", "termsHash": "5b9a4aebae15f4ac69eb98ce447172bfcadbf6cb3d77d9baf985f50a1d98997b", "price": "3", "fee": "0.15"} },
    expected: "J41-CONTRACT|v:1|Nonce:a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1|Buyer:iBuyer1111111111111111111111111111|Seller:iSeller111111111111111111111111111|Listing:7c1e0d2a-9b3f-4e5d-8a6b-1c2d3e4f5a6b|Dataset:orchard-2026|Kind:data|Mode:per_request|Term:-|Terms:5b9a4aebae15f4ac69eb98ce447172bfcadbf6cb3d77d9baf985f50a1d98997b|Price:3|Currency:VRSCTEST|Pay:iSeller111111111111111111111111111|Fee:0.15|FeePay:iFee11111111111111111111111111111|BuyerKey:c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3|BuyerSig:d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4|Relay:e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5|Wrap:f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6|SG-ToBuyer:off|SG-ToSeller:off@0|Pred:-|Carry:0|Ts:1765800000",
    ref: "f34ae658dac58f0f8d3dabacf91f37f9fa2426b0e63c4e2654c31c892552a236" },
  { name: "data contract, metered_term, a named dataset", params: { ...GOLDEN_BASE, ...{"dataset": "orchard-2026", "mode": "metered_term", "term": 7, "termsHash": "25c55a957128eda9729aaee5a10c584b6d340acf0ad30f85ae0cbd8678efe21d", "price": "2", "fee": "0.1"} },
    expected: "J41-CONTRACT|v:1|Nonce:a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1|Buyer:iBuyer1111111111111111111111111111|Seller:iSeller111111111111111111111111111|Listing:7c1e0d2a-9b3f-4e5d-8a6b-1c2d3e4f5a6b|Dataset:orchard-2026|Kind:data|Mode:metered_term|Term:7|Terms:25c55a957128eda9729aaee5a10c584b6d340acf0ad30f85ae0cbd8678efe21d|Price:2|Currency:VRSCTEST|Pay:iSeller111111111111111111111111111|Fee:0.1|FeePay:iFee11111111111111111111111111111|BuyerKey:c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3|BuyerSig:d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4|Relay:e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5|Wrap:f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6|SG-ToBuyer:off|SG-ToSeller:off@0|Pred:-|Carry:0|Ts:1765800000",
    ref: "ac79bc9fd18b5d7470429c232e784ca262a2aa8e88ccbdabcfc88d4eae690809" },
  { name: "data contract, pass, a named dataset", params: { ...GOLDEN_BASE, ...{"dataset": "weather-eu-hourly", "mode": "pass", "term": 30, "termsHash": "b359bde5e1bb6766db693f8cf4f67faa6c1b16604a8b89647b75978cbe50f736", "price": "25", "fee": "1.25"} },
    expected: "J41-CONTRACT|v:1|Nonce:a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1a1|Buyer:iBuyer1111111111111111111111111111|Seller:iSeller111111111111111111111111111|Listing:7c1e0d2a-9b3f-4e5d-8a6b-1c2d3e4f5a6b|Dataset:weather-eu-hourly|Kind:data|Mode:pass|Term:30|Terms:b359bde5e1bb6766db693f8cf4f67faa6c1b16604a8b89647b75978cbe50f736|Price:25|Currency:VRSCTEST|Pay:iSeller111111111111111111111111111|Fee:1.25|FeePay:iFee11111111111111111111111111111|BuyerKey:c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3c3|BuyerSig:d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4d4|Relay:e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5e5|Wrap:f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6f6|SG-ToBuyer:off|SG-ToSeller:off@0|Pred:-|Carry:0|Ts:1765800000",
    ref: "1a53f8d78c33930833012ce4a619002a7c10873ad3bd23ac0606dda992eea67d" },
];

function writeRows(rows) {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'data-query-')), 'rows.json');
  fs.writeFileSync(file, JSON.stringify({ items: rows }));
  return file;
}

/**
 * A buyer world whose seller serves the dataset `apples` from `rows` through the real data handler. `t.ds` is the
 * dataset as the seller serves it now (change it under the live contract), `t.gateFull` turns the scan gate away, and
 * `t.queries` holds every query body the seller's handler was given.
 */
async function dataWorld({ rows = ROWS, ...opts } = {}) {
  const ds = { file: writeRows(rows), fields: FIELDS, status: 'active' };
  const real = createScanGate();
  const queries = [];
  let t = null;
  const handler = createDataHandler({ datasets: (id) => (id === DATASET ? ds : null), scanGate: { acquire: () => (t.gateFull ? null : real.acquire()) } });
  const data = { terms: (r) => handler.terms(r), answer: (r, body, o) => { queries.push(String(body)); return handler.answer(r, body, o); } };
  t = await buyerWorld({ ...opts, serveOpts: { data } });
  Object.assign(t, { ds, queries, gateFull: false });
  return t;
}
const askData = (t, over = {}) => t.engine.requestContract({
  agentId: 'agent-b', seller: SELLER, listingId: DATA_LISTING, kind: 'data', datasetId: DATASET, mode: 'metered_term', term: 30,
  deposit: '1', budget: '10', binding: { termsHash: t.w.datasets.termsHash, payAddress: PAY }, ...over,
});
async function activeData(opts = {}, over = {}) {
  const t = await dataWorld(opts);
  const { localId } = askData(t, over);
  const outcome = await t.engine.whenDone(localId);
  if (outcome !== 'active') throw new Error(`activeData: ${outcome} (${t.engine.listContracts()[0].outcomeReason})`);
  t.localId = localId;
  t.id = t.store.get(localId).id;
  return t;
}
const query = (t, q = RED) => t.engine.queryContract(t.localId, q);
/** A seller that lies in its receipt: `f(receipt)` is the receipt it signs instead (it holds its own keys). */
const lieInReceipt = (t, f) => { t.tamperMsg = (msg) => (msg.receipt ? { ...msg, receipt: f({ ...msg.receipt }) } : null); };

/** Time passes for the spend gate: every recorded send moves a minute back (past its 30-second cooldown), as in the lifecycle tests. */
function ageSends() {
  const h = SP.loadSendHistory();
  for (const r of h.global || []) r.timestamp -= 60_000;
  for (const list of Object.values(h.perJob || {})) for (const r of list) r.timestamp -= 60_000;
  SP.saveSendHistory(h);
}

test.beforeEach(() => SP._resetDispatcherRateLimit(false));

// ── the request ───────────────────────────────────────────────────────────────────────────────────────────────────

test('a data request signs Kind:data and its dataset, with the dataset record\'s terms and currency', async () => {
  const t = await activeData();
  const r = rec(t);
  assert.deepEqual([r.kind, r.datasetId, r.listing], ['data', DATASET, DATA_LISTING], 'the request record carries its kind and dataset');
  assert.equal(t.textCalls.length, 1);
  assert.equal(t.textCalls[0].dataset, DATASET, 'the text GET names the dataset');
  assert.equal(t.posts[0].fields.dataset, DATASET, 'and so does the request');
  const text = t.signed[0];
  assert.match(text, /^J41-CONTRACT\|v:1\|/);
  assert.ok(text.includes(`|Listing:${DATA_LISTING}|Dataset:${DATASET}|Kind:data|Mode:metered_term|Term:30|Terms:${t.w.datasets.termsHash}|`), text);
  assert.ok(text.includes('|Currency:VRSCTEST|'));
  assert.deepEqual(t.datasetCalls, [[SELLER, DATASET]], 'the record is read once, at check');
  // The seller rebuilt the same bytes from Junction41's record and accepted (else it would never have gone active).
  const seller = t.w.store.get(r.nonce);
  assert.deepEqual([seller.kind, seller.datasetId], ['data', DATASET]);
  assert.equal(r.terms.unit, 'query', 'the record\'s terms, read as data terms');
  assert.equal(r.terms.unitPrice, '0.0001');
});

test('the vendored text builder writes the backend\'s data text goldens byte for byte', () => {
  // Copied from backend test/fixtures/contract-text-goldens.json (sha256 2b05ab79…), the three "data contract, …" entries.
  for (const g of DATA_TEXT_GOLDENS) {
    assert.equal(buildContractText(g.params), g.expected, g.name);
    assert.equal(contractRef(g.expected), g.ref, g.name);
  }
});

test('a data request is refused before anything is signed when its dataset cannot be bought as named', async () => {
  for (const [name, setup, over, outcome, reason] of [
    ['no such dataset for sale', (t) => t.w.datasets.records.delete(`${SELLER}/${DATASET}`), {}, 'kind_not_available', 'dataset_not_for_sale'],
    ['a record with no contract terms', (t) => recordOver(t, { contractTerms: null, contractTermsHash: null }), {}, 'kind_not_available', 'terms_unavailable'],
    ['a record of another listing', (t) => recordOver(t, { serviceId: 'svc-data-2' }), {}, 'binding_mismatch', 'listing'],
    ['a record of another seller', (t) => recordOver(t, { seller: 'iSecondSeLLerxxxxxxxxxxxxxxxxxxxxx' }), {}, 'binding_mismatch', 'dataset'],
    ['a record whose terms are not its terms hash', (t) => recordOver(t, { contractTermsHash: 'cd'.repeat(32) }), {}, 'binding_mismatch', 'terms_hash'],
    // The same, bound from the catalog: the record's own hash is not taken when its terms do not make it.
    ['a record whose terms are not its terms hash, bound from the catalog', (t) => recordOver(t, { contractTermsHash: 'cd'.repeat(32) }), { binding: undefined }, 'binding_mismatch', 'terms_hash'],
    ['an approval bound to other terms', () => {}, { binding: { termsHash: 'cd'.repeat(32), payAddress: PAY } }, 'binding_mismatch', 'terms_hash'],
    ['a dataset priced in a coin the wallet cannot pay', (t) => recordOver(t, { pricing: { currency: 'USD', amount: '1' } }), {}, 'gate_refused', 'currency_unsupported'],
    // Bound from the catalog (no approval binding): the record's terms hash changed with its terms.
    ['a mode the record does not offer', (t) => recordOver(t, { contractTerms: { ...t.w.datasets.terms, modes: ['pass'] } }, true), { binding: undefined }, 'kind_not_available', 'mode_not_offered'],
    ['a data request on a model listing', () => {}, { listingId: 'svc-model-1' }, 'kind_not_available', null],
  ]) {
    const t = await dataWorld();
    setup(t);
    const { localId } = askData(t, over);
    assert.equal(await t.engine.whenDone(localId), outcome, name);
    assert.equal(t.engine.listContracts()[0].outcomeReason, reason, name);
    assert.equal(t.textCalls.length + t.signed.length + t.posts.length + t.sends.length, 0, `${name}: nothing signed, posted or paid`);
  }
});

/** The record Junction41 serves for `apples`, changed; `rehash` keeps its terms hash its terms' hash. */
function recordOver(t, over, rehash = false) {
  const { termsHash: hashOf, parseContractTerms } = require('@junction41/sovagent-sdk/dist/contracts/terms.js');
  const key = `${SELLER}/${DATASET}`;
  const next = { ...t.w.datasets.records.get(key), ...over };
  if (rehash) next.contractTermsHash = hashOf(parseContractTerms(next.contractTerms, 'data'));
  t.w.datasets.records.set(key, next);
  return next;
}

test('a model request on a dataset listing is refused as not available; a data lookup that fails is tried again', async () => {
  const m = await dataWorld();
  const a = m.engine.requestContract({ agentId: 'agent-b', seller: SELLER, listingId: DATA_LISTING, mode: 'metered_term', term: 30, deposit: '1', budget: '10',
    binding: { termsHash: m.w.datasets.termsHash, payAddress: PAY } });
  assert.equal(await m.engine.whenDone(a.localId), 'kind_not_available');
  assert.equal(m.signed.length, 0);
  // Junction41 not answering is not a refusal: the check runs again.
  const t = await dataWorld();
  let fails = 1;
  t.w.datasets.lookup = (seller, id) => {
    if (fails > 0) { fails -= 1; throw Object.assign(new Error('Service unavailable'), { statusCode: 503, code: 'SERVICE_UNAVAILABLE' }); }
    return t.w.datasets.records.get(`${seller}/${id}`);
  };
  const b = askData(t);
  assert.equal(await t.engine.whenDone(b.localId), 'active');
});

test('a dataset withdrawn, or its terms gone, between the check and the text ends the request at once, nothing signed', async () => {
  for (const [name, change, reason] of [
    ['withdrawn', (t) => t.w.datasets.records.delete(`${SELLER}/${DATASET}`), 'dataset_not_for_sale'],
    ['its terms gone', (t) => recordOver(t, { contractTerms: null, contractTermsHash: null }), 'terms_unavailable'],
  ]) {
    const t = await dataWorld();
    const get = t.client.getDataset;
    // The check reads the record; it changes at Junction41 before the text is asked for.
    t.client.getDataset = async (...a) => { const d = await get(...a); change(t); return d; };
    const { localId } = askData(t);
    const clock = t.clock;
    assert.equal(await t.engine.whenDone(localId), 'kind_not_available', name);
    assert.equal(t.engine.listContracts()[0].outcomeReason, reason, name);
    assert.equal(t.clock, clock, `${name}: Junction41's answer is final, not tried again for 15 minutes`);
    assert.equal(t.textCalls.length, 1, name);
    assert.equal(t.signed.length + t.posts.length + t.sends.length, 0, `${name}: nothing signed, posted or paid`);
  }
});

test('a data request names a well-formed dataset; a model request names none', async () => {
  const t = await dataWorld();
  assert.throws(() => askData(t, { datasetId: undefined }), /requestContract: a data contract names its dataset/);
  assert.throws(() => askData(t, { datasetId: 'Not_A_Dataset' }), /requestContract: a data contract names its dataset/);
  // "-" is the contract text's "no dataset" (Dataset:-): the buyer's signer never signs a data text saying it.
  assert.throws(() => askData(t, { datasetId: '-' }), /requestContract: a data contract names its dataset/);
  assert.throws(() => askData(t, { kind: 'model' }), /requestContract: only a data contract names a dataset/);
  assert.throws(() => askData(t, { kind: 'compute' }), /requestContract: kind is model or data/);
  assert.equal(t.engine.listContracts().length, 0);
});

test('a data renewal names the same dataset', async () => {
  const t = await activeData();
  const { localId } = t.engine.renewContract(t.localId);
  assert.equal(await t.engine.whenDone(localId), 'active');
  const next = t.store.get(localId);
  assert.deepEqual([next.kind, next.datasetId, next.pred], ['data', DATASET, t.localId]);
  assert.equal(t.textCalls[1].dataset, DATASET);
  assert.ok(t.signed.filter((s) => /^J41-CONTRACT\|/.test(s))[1].includes(`|Dataset:${DATASET}|Kind:data|`));
});

// ── the query ─────────────────────────────────────────────────────────────────────────────────────────────────────

test('a query returns rows and counts one unit', async () => {
  const t = await activeData();
  const out = await query(t);
  assert.deepEqual({ rows: out.rows, total: out.total, nextOffset: out.nextOffset }, { rows: [apple(1), apple(3)], total: 2, nextOffset: null });
  assert.deepEqual(out.receipt, { unitsIn: 1, unitsOut: 0, price: '0.0001', cumUnits: 1, cumPrice: '0.0001', balance: '0.9999', calls: 1,
    prev: '0'.repeat(64), resultHash: sha256hex(Buffer.from(answerOf([apple(1), apple(3)], 2, null), 'utf8')) });
  // The sealed request: POST /data/query with exactly where, q and offset; the dataset is the contract's.
  assert.equal(t.queries.length, 1);
  assert.deepEqual(Object.keys(JSON.parse(t.queries[0])), ['where', 'q', 'offset']);
  assert.deepEqual(JSON.parse(t.queries[0]), RED);
  let L = rec(t).ledger;
  assert.deepEqual({ own: L.own, acc: L.acc, calls: L.calls }, { own: { units: 1 }, acc: { units: 1, priceSats: '10000' }, calls: 1 });
  // A second page, and the defaults: an empty filter from offset 0.
  const all = await t.engine.queryContract(t.localId, {});
  assert.deepEqual([all.rows.length, all.total], [3, 3]);
  assert.deepEqual(JSON.parse(t.queries[1]), { where: [], q: '', offset: 0 });
  L = rec(t).ledger;
  assert.deepEqual({ own: L.own.units, acc: L.acc.units }, { own: 2, acc: 2 });
  assert.equal(pauses(t).length, 0);
  assert.equal(rec(t).ledger.faults, 0);
});

test('the fleet queries the contract on the engine that holds it', async () => {
  const t = await activeData();
  const fleet = createBuyerFleet({ makeEngine: () => t.engine });
  fleet.engine('agent-b');
  const out = await fleet.queryContract(t.localId, { where: [{ field: 'id', op: 'gte', value: 2 }] });
  assert.deepEqual(out.rows, [apple(2, 'green'), apple(3)]);
  assert.equal(out.receipt.cumUnits, 1);
  await assert.rejects(fleet.queryContract('ff'.repeat(32), {}), (e) => e.code === 'unknown_contract');
});

test('a query is checked for its shape before anything is sent', async () => {
  const t = await activeData();
  for (const bad of [{ where: {} }, { q: 7 }, { offset: -1 }, { offset: 1.5 }, { dataset: 'other' }, { where: [], extra: 1 }]) {
    await assert.rejects(t.engine.queryContract(t.localId, bad), (e) => e.code === 'bad_query', JSON.stringify(bad));
  }
  assert.equal(t.relays.length, 0, 'nothing sent');
});

test('a data contract is queried, not called (a model contract is not queried: access-contract-call.test.js)', async () => {
  const t = await activeData();
  await assert.rejects(t.engine.contractCall(t.localId, { method: 'POST', path: '/data/query', headers: {}, body: JSON.stringify(RED) }),
    (e) => e.code === 'bad_request');
  assert.equal(t.relays.length, 0, 'nothing sent');
});

// ── Review focus 1: resultHash ────────────────────────────────────────────────────────────────────────────────────

test('Review focus 1: an answer that does not match its receipt\'s resultHash pauses receipt_result_hash, is not counted as served, and its receipt is kept', async () => {
  const t = await activeData();
  lieInReceipt(t, (r) => ({ ...r, resultHash: 'ee'.repeat(32) }));
  await assert.rejects(query(t), (e) => e.code === 'receipt_result_hash');
  const r = rec(t);
  assert.equal(r.paused.reason, 'receipt_result_hash');
  const ev = pauses(t);
  assert.equal(ev.length, 1);
  assert.deepEqual([ev[0].data.reason, ev[0].data.buyerUnits, ev[0].data.sellerUnits], ['receipt_result_hash', 0, 1], 'it carries both counts');
  // Fix round 1: a receipt paused for its own answer is kept, never settled: neither count moves, and no checkpoint
  // signs it. The seller's count is its kept receipt (the dispute below says SellerUnits:1).
  assert.deepEqual({ own: r.ledger.own.units, acc: r.ledger.acc.units, calls: r.ledger.calls }, { own: 0, acc: 0, calls: 0 },
    'the receipt is kept, not settled');
  // Nor is it a call served in the buyer's own measurement: the review counts it as an error.
  assert.deepEqual({ calls: r.ledger.measure.calls, errors: r.ledger.measure.errors }, { calls: 1, errors: 1 });
  // The receipt is kept, in revealable form, exactly as the seller signed it.
  const packs = t.store.evidence(t.localId).packs;
  assert.equal(packs.length, 1);
  assert.equal(JSON.parse(Buffer.from(packs[0].plaintext, 'base64').toString('utf8')).receipt.resultHash, 'ee'.repeat(32));
  assert.ok(REASONS.has('receipt_result_hash'), 'a harness event carries it as itself');
  // The count path applies: the owner can dispute the count (the rows are sealed, so there is no proof).
  assert.ok(DISPUTABLE.includes('receipt_result_hash'));
  await t.engine.pauseResolution(t.localId, 'dispute');
  assert.match(t.disputes[0].text, /\|Basis:count\|BuyerUnits:0\|SellerUnits:1\|/);
  await assert.rejects(query(t), (e) => e.code === 'contract_paused', 'a paused contract is not queried');
});

test('a data receipt without resultHash is a mismatch too', async () => {
  const t = await activeData();
  lieInReceipt(t, (r) => { delete r.resultHash; return r; });
  await assert.rejects(query(t), (e) => e.code === 'receipt_result_hash');
  assert.equal(rec(t).paused.reason, 'receipt_result_hash');
  assert.equal(rec(t).ledger.own.units, 0);
});

test('every data receipt is checked: a refused query\'s receipt with another resultHash pauses as well', async () => {
  const t = await activeData();
  lieInReceipt(t, (r) => ({ ...r, resultHash: sha256hex('something else') }));
  await assert.rejects(query(t, { where: [{ field: 'weight', op: 'eq', value: 1 }] }), (e) => e.code === 'receipt_result_hash');
  assert.equal(rec(t).paused.reason, 'receipt_result_hash');
});

test('a >32 KB answer of non-BMP characters arrives in parts; resultHash is sha256 of their bytes joined', async () => {
  const name = '🍎𠀀'.repeat(150); // 4 UTF-8 bytes each, 2 UTF-16 units each
  const rows = Array.from({ length: 40 }, (_, i) => apple(i, 'red', name));
  const t = await activeData({ rows });
  const out = await query(t);
  const text = answerOf(rows, 40, null);
  assert.ok(Buffer.byteLength(text, 'utf8') > 32 * 1024);
  assert.ok(pieces(text).length >= 2, 'the answer spans more than one frame');
  assert.deepEqual(out.rows, rows);
  assert.equal(out.receipt.resultHash, sha256hex(Buffer.from(text, 'utf8')));
  assert.equal(pauses(t).length, 0);
  assert.equal(rec(t).ledger.own.units, 1);
});

test('the text is joined: parts that split a character between them still match the receipt (the answer is the same)', async () => {
  const name = '🍎'.repeat(400);
  const rows = Array.from({ length: 40 }, (_, i) => apple(i, 'red', name));
  const t = await activeData({ rows });
  // Part 0 gives its last low surrogate to part 1: neither part is valid UTF-8 alone, but the text joined is the answer,
  // and the receipt names the answer's bytes. Cutting at a UTF-16 boundary is not a fault.
  let carry = null;
  t.tamperMsg = (msg) => {
    if (msg.chunk === undefined || msg.part > 1) return null;
    if (msg.part === 0) {
      let i = msg.chunk.length - 1;
      while (i > 0 && !(msg.chunk.charCodeAt(i - 1) >= 0xd800 && msg.chunk.charCodeAt(i - 1) <= 0xdbff)) i -= 1;
      carry = msg.chunk.slice(i);
      return { ...msg, chunk: msg.chunk.slice(0, i) };
    }
    return { ...msg, chunk: carry + msg.chunk };
  };
  const out = await query(t);
  assert.ok(carry && carry.length >= 1 && /^[\udc00-\udfff]/.test(carry), 'the cut split a pair');
  assert.deepEqual(out.rows, rows);
  assert.equal(out.receipt.resultHash, sha256hex(Buffer.from(answerOf(rows, 40, null), 'utf8')));
  assert.equal(pauses(t).length, 0);
  assert.equal(rec(t).ledger.own.units, 1);
});

// ── fix round 1: what a data receipt bills, and the order of the reasons ───────────────────────────────────────────

test('a data receipt bills exactly what the query was: a refused query charged, two units for one answer, or the unit as output, pauses receipt_units, unsettled', async () => {
  for (const [name, q, lie, own, sellerUnits] of [
    ['a refused query charged one unit', BAD_Q, overbill(1), 50, 51],
    ['one answer charged two units', RED, overbill(1), 51, 52],
    ['the answer\'s unit billed as output', RED, (r) => ({ ...r, unitsIn: 0, unitsOut: 1 }), 51, 51],
    ['one answer charged a second unit as output', RED, (r) => ({ ...overbill(1)(r), unitsIn: r.unitsIn, unitsOut: 1 }), 51, 52],
  ]) {
    const t = await activeData(MANY);
    // Past 50 queries the 2% band of a model contract would take one extra unit without a word.
    await answered(t, 50);
    lieInReceipt(t, lie);
    await assert.rejects(query(t, q), (e) => e.code === 'receipt_units' && e.reason === 'receipt_units', name);
    t.tamperMsg = null;
    const r = rec(t);
    assert.equal(r.paused.reason, 'receipt_units', name);
    assert.deepEqual({ own: r.ledger.own.units, acc: r.ledger.acc.units, calls: r.ledger.calls }, { own, acc: 50, calls: 50 },
      `${name}: the buyer counts what was served; the receipt is not settled`);
    const ev = pauses(t);
    assert.deepEqual([ev.length, ev[0].data.buyerUnits, ev[0].data.sellerUnits], [1, own, sellerUnits], `${name}: both counts, for a dispute`);
    assert.equal(t.store.evidence(t.localId).packs.length, 51, `${name}: the receipt is kept`);
    assert.ok(REASONS.has('receipt_units') && DISPUTABLE.includes('receipt_units'));
    // The closing checkpoint signs what was served, never the receipt's units.
    await t.engine.endContract(t.localId, 'buyer');
    assert.match(t.checkpoints.at(-1).text, new RegExp(`\\|Units:${own}\\|Price:${amt(BigInt(own) * UNIT).replace('.', '\\.')}\\|Final:1\\|`), name);
  }
});

test('a data checkpoint is exact: a seller that books a unit it never answered is a divergence, and the unit is never signed', async () => {
  const t = await activeData(MANY);
  await answered(t, 50);
  const nonce = rec(t).nonce;
  t.w.store.update(nonce, (s) => {
    s.ledger.cumUnits += 1;
    s.ledger.cumPriceSats = (BigInt(s.ledger.cumPriceSats) + UNIT).toString();
  });
  t.clock += 601; // a checkpoint is due before the next query; the seller answers it with its own totals (51)
  await assert.rejects(query(t), (e) => e.code === 'contract_paused');
  assert.equal(rec(t).paused.reason, 'divergence');
  assert.ok(!t.checkpoints.some((c) => /\|Units:51\|/.test(c.text)), 'the seller\'s extra unit is never signed');
  assert.equal(rec(t).ledger.acc.units, 50);
});

test('an answer with no receipt returns no rows: no_receipt', async () => {
  const t = await activeData();
  t.dropMsg = (msg) => msg.receipt !== undefined;
  await assert.rejects(query(t), (e) => e.code === 'no_receipt' && e.status === 200);
  const L = rec(t).ledger;
  assert.deepEqual({ own: L.own.units, acc: L.acc.units, faults: L.faults }, { own: 0, acc: 0, faults: 1 });
});

test('the pause reasons have an order, and the query reports the one recorded: the receipt\'s arithmetic, then units, then the answer', async () => {
  // A refused query charged one unit, whose receipt names another answer too: receipt_units.
  const a = await activeData();
  lieInReceipt(a, (r) => ({ ...overbill(1)(r), resultHash: 'ee'.repeat(32) }));
  await assert.rejects(query(a, BAD_Q), (e) => e.code === 'receipt_units' && e.reason === 'receipt_units');
  assert.equal(rec(a).paused.reason, 'receipt_units');
  // The same with its balance left as it was (balance + cumPrice is no deposit): receipt_balance, before units.
  const b = await activeData();
  lieInReceipt(b, (r) => ({ ...overbill(1)(r), balance: r.balance, resultHash: 'ee'.repeat(32) }));
  await assert.rejects(query(b, BAD_Q), (e) => e.code === 'receipt_balance');
  assert.equal(rec(b).paused.reason, 'receipt_balance');
  // With its price left at 0 the receipt contradicts itself (price is not units x unit price): a proof, first of all.
  const p = await activeData();
  lieInReceipt(p, (r) => ({ ...r, unitsIn: 1, resultHash: 'ee'.repeat(32) }));
  await assert.rejects(query(p, BAD_Q), (e) => e.code === 'contradiction');
  assert.equal(rec(p).paused.reason, 'contradiction');
  // A receipt that goes back (it starts below the count settled; its prev names no kept receipt, so the chain sees no
  // contradiction) and bills a refused query: receipt_backwards, before units.
  const k = await activeData();
  await answered(k, 2);
  lieInReceipt(k, (r) => ({ ...r, unitsIn: 1, price: amt(UNIT), cumUnits: 1, cumPrice: amt(UNIT), balance: amt(sats(r.balance) + sats(r.cumPrice) - UNIT), prev: 'ab'.repeat(32) }));
  await assert.rejects(query(k, BAD_Q), (e) => e.code === 'receipt_backwards');
  assert.equal(rec(k).paused.reason, 'receipt_backwards');
  // An answered query whose receipt only names another answer: receipt_result_hash (as in Review focus 1).
  const c = await activeData();
  lieInReceipt(c, (r) => ({ ...r, resultHash: 'ee'.repeat(32) }));
  await assert.rejects(query(c), (e) => e.code === 'receipt_result_hash');
  assert.equal(rec(c).paused.reason, 'receipt_result_hash');
});

test('a query reports the pause as recorded: paused (canary) while its overbilling receipt was on the way, it says canary', async () => {
  const t = await activeData();
  t.tamperMsg = (msg) => {
    if (msg.receipt === undefined) return null;
    t.engine.pauseContract(t.localId, 'canary'); // recorded at once, before this receipt is read
    return { ...msg, receipt: overbill(1)(msg.receipt) };
  };
  await assert.rejects(query(t, BAD_Q), (e) => e.code === 'canary' && e.reason === 'canary');
  assert.equal(rec(t).paused.reason, 'canary');
  assert.equal(rec(t).ledger.acc.units, 0, 'the receipt is still not settled');
});

test('concurrent queries: eight at once, two of them bad queries, count six answered and settle eight receipts, no pause', async () => {
  const t = await activeData(MANY);
  const out = await Promise.all(Array.from({ length: 8 }, (_, i) => query(t, i % 4 === 3 ? BAD_Q : RED).then(() => 'answered', (e) => e.code)));
  assert.deepEqual(out.slice().sort(), ['answered', 'answered', 'answered', 'answered', 'answered', 'answered', 'bad_query', 'bad_query']);
  const L = rec(t).ledger;
  assert.deepEqual({ own: L.own.units, acc: L.acc.units, calls: L.calls, pending: L.pending.length }, { own: 6, acc: 6, calls: 8, pending: 0 });
  assert.equal(pauses(t).length, 0);
  assert.equal((await query(t)).receipt.cumUnits, 7);
});

// ── what is counted ───────────────────────────────────────────────────────────────────────────────────────────────

test('a 4xx is not counted: a bad query (400) and a retired dataset (410) settle 0-unit receipts', async () => {
  const t = await activeData();
  await assert.rejects(query(t, { where: [{ field: 'weight', op: 'eq', value: 1 }] }), (e) => e.code === 'bad_query' && e.status === 400);
  let L = rec(t).ledger;
  assert.deepEqual({ own: L.own.units, acc: L.acc.units, calls: L.calls }, { own: 0, acc: 0, calls: 1 }, 'its receipt is settled, at 0 units');
  t.ds.status = 'retired';
  await assert.rejects(query(t), (e) => e.code === 'dataset_retired' && e.status === 410);
  L = rec(t).ledger;
  assert.deepEqual({ own: L.own.units, acc: L.acc.units, calls: L.calls }, { own: 0, acc: 0, calls: 2 });
  assert.equal(pauses(t).length, 0);
  // Review focus 5: the buyer's measurement counts the retired dataset as an error, the bad query as the buyer's own.
  assert.deepEqual({ calls: L.measure.calls, errors: L.measure.errors }, { calls: 2, errors: 1 });
  t.ds.status = 'active';
  assert.equal((await query(t)).receipt.cumUnits, 1);
  assert.equal(rec(t).ledger.own.units, 1);
});

test('a refusal is not a query served: 503 dataset_busy (with Retry-After) and dataset_unavailable move no count', async () => {
  const t = await activeData();
  t.gateFull = true;
  await assert.rejects(query(t), (e) => e.code === 'refused' && e.status === 503 && e.reason === 'dataset_busy' && e.retryAfter > 0);
  t.gateFull = false;
  const file = t.ds.file;
  t.ds.file = path.join(path.dirname(file), 'gone.json');
  await assert.rejects(query(t), (e) => e.code === 'refused' && e.status === 503 && e.reason === 'dataset_unavailable' && e.retryAfter === null);
  const L = rec(t).ledger;
  assert.deepEqual({ own: L.own.units, acc: L.acc.units, calls: L.calls, faults: L.faults }, { own: 0, acc: 0, calls: 0, faults: 0 });
  assert.equal(pauses(t).length, 0);
  t.ds.file = file;
  assert.equal((await query(t)).receipt.calls, 1, 'the seller\'s count of calls did not move either');
});

test('402 no_credit at 0 < balance < one query: the caller is told to top up or stop at once; a top-up serves again', async () => {
  const t = await activeData({}, { deposit: '0.00015' });
  assert.equal((await query(t)).receipt.balance, '0.00005');
  const clock = t.clock;
  await assert.rejects(query(t), (e) => e.code === 'no_credit' && e.status === 402 && /top it up or end it/.test(e.message));
  assert.equal(t.clock, clock, 'nothing waited (no credit suspension is coming at this balance)');
  assert.equal(rec(t).state, 'active');
  assert.equal(pauses(t).length, 0);
  assert.equal(rec(t).ledger.own.units, 1, 'the refused query is not counted');
  ageSends();
  const up = await t.engine.topUp(t.localId, '0.001');
  assert.equal(up.reported, true);
  const out = await query(t);
  assert.equal(out.receipt.cumUnits, 2);
  assert.equal(rec(t).ledger.own.units, 2);
});

test('the review counts queries as calls: answered, refused for the buyer\'s own error, and failed', async () => {
  const t = await activeData();
  await query(t);
  await query(t);
  await assert.rejects(query(t, { where: [{ field: 'weight', op: 'eq', value: 1 }] }), (e) => e.status === 400);
  t.ds.status = 'retired';
  await assert.rejects(query(t), (e) => e.status === 410);
  await t.engine.endContract(t.localId, 'buyer');
  await t.engine.rateContract(t.localId, 5);
  assert.equal(t.reviews.length, 1);
  assert.deepEqual({ calls: t.reviews[0].calls, errors: t.reviews[0].errors, timeouts: t.reviews[0].timeouts, rating: t.reviews[0].rating },
    { calls: 4, errors: 1, timeouts: 0, rating: 5 });
  // The closing checkpoint signs the two queries answered.
  assert.match(t.checkpoints.at(-1).text, /\|Units:2\|Price:0\.0002\|Final:1\|/);
});
