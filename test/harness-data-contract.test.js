'use strict';
// Stage 2B Task 5: the harness buys a data contract on one dataset through the approvals queue and queries it
// (POST /v1/harness/contracts/:id/query), wired end to end: the front door on a real control server, the real 1C buyer
// engine, and the real seller engine serving the dataset `apples` through the real data handler.
const test = require('node:test');
const assert = require('node:assert/strict');
require('./helpers/all-contract-modes'); // these contracts are metered
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-hdata-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher'), { recursive: true });

const SP = require('../src/spend-policy');
const { createFrontDoor } = require('../src/harness-frontdoor');
const { startControlApi } = require('../src/control-api');
const { createDataHandler } = require('../src/contract-data-handler');
const { createScanGate } = require('../src/dataset-door');
const { buyerWorld } = require('./helpers/buyer-world');
const { SELLER, DATASET, DATA_LISTING } = require('./helpers/seller-world');

const FIELDS = [{ name: 'id', type: 'number' }, { name: 'color', type: 'string' }, { name: 'name', type: 'string' }];
const ROWS = [{ id: 1, color: 'red', name: 'apple 1' }, { id: 2, color: 'green', name: 'apple 2' }, { id: 3, color: 'red', name: 'apple 3' }];
const RED = { where: [{ field: 'color', op: 'eq', value: 'red' }], q: '', offset: 0 };
const dataRule = (over = {}) => ({ effect: 'allow', kind: 'data', seller: 'any', listing: 'any', modes: ['metered_term'], maxTotal: '1', dailyCap: '1', ...over });
const dataAsk = (over = {}) => ({
  kind: 'data', datasetId: DATASET, seller: SELLER, listingId: DATA_LISTING, mode: 'metered_term', term: 30, deposit: '0.00015', budget: '0.01', ...over,
});

/** Time passes for the spend gate: every recorded send moves a minute back (past its 30-second cooldown). */
function ageSends() {
  const h = SP.loadSendHistory();
  for (const r of h.global || []) r.timestamp -= 60_000;
  for (const list of Object.values(h.perJob || {})) for (const r of list) r.timestamp -= 60_000;
  SP.saveSendHistory(h);
}

/**
 * A buyer world whose seller serves `apples` from ROWS through the real data handler (t.ds: the dataset as served now;
 * t.gateFull: the scan gate turns queries away; t.queries: every query body the seller's handler got), behind a front
 * door on a real control server. The engine's bus events reach the front door, as in the dispatcher.
 */
async function dataDoor(opts = {}) {
  _reset();
  const file = path.join(fs.mkdtempSync(path.join(TEST_HOME, 'rows-')), 'rows.jsonl');
  fs.writeFileSync(file, ROWS.map((r) => `${JSON.stringify(r)}\n`).join(''));
  const ds = { file, fields: FIELDS, status: 'active' };
  const gate = createScanGate();
  const queries = [];
  let t = null;
  const handler = createDataHandler({ datasets: (id) => (id === DATASET ? ds : null), scanGate: { acquire: () => (t.gateFull ? null : gate.acquire()) } });
  const data = { terms: (r) => handler.terms(r), answer: (r, body, o) => { queries.push(String(body)); return handler.answer(r, body, o); } };
  t = await buyerWorld({ ...opts, serveOpts: { data } });
  Object.assign(t, { ds, queries, gateFull: false });
  const client = { ...t.client, getSellerRecord: async () => ({ contracts: 0, endedEarly: 0, notServedReports: 0 }) };
  const events = [];
  const fd = createFrontDoor({
    dir: fs.mkdtempSync(path.join(TEST_HOME, 'fd-')), agentIds: () => ['agent-b'], makeEngine: () => t.engine, publicClient: client,
    sellerRuntimes: () => new Map(), emit: (type, d) => events.push({ type, data: d }), now: () => t.clock * 1000, log: () => {},
  });
  fd.start();
  const push = t.bus.push.bind(t.bus);
  t.bus.push = (e) => { const n = push(e); fd.onEvent(e.type, e.data); return n; };
  const api = startControlApi({}, {}, { port: 0, routes: fd.routes, harnessByToken: fd.registry.byToken });
  await new Promise((r) => api.server.once('listening', r));
  const port = api.server.address().port;
  const call = (method, p, token, body) => new Promise((resolve, reject) => {
    const d = body !== undefined ? JSON.stringify(body) : null;
    const rq = http.request({ host: '127.0.0.1', port, method, path: p, headers: { Authorization: `Bearer ${token}`, ...(d ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(d) } : {}) } }, (rs) => {
      let s = ''; rs.on('data', (c) => { s += c; }); rs.on('end', () => resolve({ status: rs.statusCode, headers: rs.headers, body: s ? JSON.parse(s) : null }));
    });
    rq.on('error', reject); if (d) rq.write(d); rq.end();
  });
  const close = async () => { fd.stop(); t.engine.stop(); api.server.closeAllConnections?.(); await new Promise((r) => api.server.close(r)); };
  return { t, fd, api, call, events, close };
}
function _reset() { SP._resetDispatcherRateLimit(false); }

/** A harness whose rule allows data (or none: the owner decides), and an active data contract it bought through the API. */
async function bought(m, { rules = [dataRule()], ask = {} } = {}) {
  const { harness: h, token } = await m.fd.registry.addHarness({ name: `h${Math.random().toString(16).slice(2, 8)}`, buyerAgent: 'agent-b' });
  m.fd.buylists.put(h.id, rules);
  const r = await m.call('POST', '/v1/harness/requests', token, { ...dataAsk(ask), idempotencyKey: 'k1' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return { h, token, requestId: r.body.data.requestId, state: r.body.data.state };
}
const queryOf = (m, a, localId, body = RED) => m.call('POST', `/v1/harness/contracts/${localId}/query`, a.token, body);

test.beforeEach(() => _reset());

test('wiring: a data request through the owner\'s queue, approved, signed on its dataset, then queried for rows', async () => {
  const m = await dataDoor();
  try {
    const a = await bought(m, { rules: [], ask: { deposit: '0.01', budget: '0.1' } });
    assert.equal(a.state, 'pending_approval');
    const q = (await m.call('GET', '/v1/owner/approvals', m.api.token)).body.data;
    assert.deepEqual([q[0].asked.kind, q[0].asked.datasetId, q[0].asked.listingId], ['data', DATASET, DATA_LISTING], 'the owner sees the dataset asked for');
    assert.deepEqual(q[0].price, { unitPrice: '0.0001', firstPayment: '0.0105', currency: 'VRSCTEST' });
    assert.equal((await m.call('POST', `/v1/owner/approvals/${a.requestId}/approve`, m.api.token, {})).body.data.state, 'in_progress');
    const { localId } = m.fd.approvals.get(a.requestId);
    assert.equal(await m.t.engine.whenDone(localId), 'active');
    assert.ok(m.t.signed[0].includes(`|Listing:${DATA_LISTING}|Dataset:${DATASET}|Kind:data|`), m.t.signed[0]);
    const c = (await m.call('GET', `/v1/harness/contracts/${localId}`, a.token)).body.data;
    assert.deepEqual([c.kind, c.datasetId, c.state], ['data', DATASET, 'active']);

    const r = await queryOf(m, a, localId);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.deepEqual(r.body.data, { rows: [ROWS[0], ROWS[2]], total: 2, nextOffset: null });
    assert.deepEqual(m.t.queries.map((x) => JSON.parse(x)), [RED], 'the seller got the query as sent: no dataset named');
    // The harness cannot name a dataset: refused here, nothing reaches the seller or the count.
    const named = await queryOf(m, a, localId, { ...RED, dataset: 'pears' });
    assert.deepEqual([named.status, named.body.code], [400, 'bad_query']);
    assert.equal(m.t.queries.length, 1);
    // The seller's own refusal of a bad filter: 400, not charged.
    const bad = await queryOf(m, a, localId, { where: [{ field: 'weight', op: 'eq', value: 1 }] });
    assert.deepEqual([bad.status, bad.body.code], [400, 'bad_query']);
    const L = m.t.store.get(localId).ledger;
    assert.deepEqual([L.own.units, L.acc.units], [1, 1], 'one query answered and counted');
  } finally {
    await m.close();
  }
});

test('wiring: a dataset priced only as a whole is requested, approved, signed and queried in that price\'s currency', async () => {
  const m = await dataDoor();
  try {
    const key = `${SELLER}/${DATASET}`;
    m.t.w.datasets.records.set(key, { ...m.t.w.datasets.records.get(key), pricing: null, wholePrice: { currency: 'VRSCTEST', amount: '0.5' } });
    const a = await bought(m, { rules: [], ask: { deposit: '0.01', budget: '0.1' } });
    const q = (await m.call('GET', '/v1/owner/approvals', m.api.token)).body.data;
    assert.equal(q[0].price.currency, 'VRSCTEST', 'the owner sees the currency');
    assert.equal((await m.call('POST', `/v1/owner/approvals/${a.requestId}/approve`, m.api.token, {})).body.data.state, 'in_progress');
    const { localId } = m.fd.approvals.get(a.requestId);
    assert.equal(await m.t.engine.whenDone(localId), 'active');
    assert.match(m.t.signed[0], /\|Currency:VRSCTEST\|/);
    assert.equal((await queryOf(m, a, localId)).body.data.total, 2);
  } finally {
    await m.close();
  }
});

test('wiring: below one query\'s price the harness hears contract.no_credit, a query answers 402, auto top-up fires and the next query is served', async () => {
  const m = await dataDoor();
  try {
    // belowPct 20 of the deposits (0.00015) is 0.00003: that line alone never fires at a balance of 0.00005.
    const a = await bought(m, { rules: [dataRule({ autoTopUp: { belowPct: 20, amount: '0.001' } })] });
    assert.equal(a.state, 'in_progress');
    const { localId } = m.fd.approvals.get(a.requestId);
    assert.equal(await m.t.engine.whenDone(localId), 'active');
    assert.equal((await queryOf(m, a, localId)).status, 200);
    assert.deepEqual([m.t.store.get(localId).ledger.balance, m.t.store.get(localId).ledger.low], ['0.00005', false], 'above contract.low_credit\'s 10% line');
    const no = await queryOf(m, a, localId);
    assert.deepEqual([no.status, no.body.code], [402, 'no_credit']);
    assert.match(no.body.error, /top it up or end it/);
    ageSends();
    await m.fd.autoTopUp.tick();
    const heard = m.fd.events.list(a.h.id).map((e) => e.type);
    assert.ok(heard.includes('contract.no_credit'), heard.join(', '));
    assert.ok(heard.includes('contract.autotopup'), heard.join(', '));
    assert.ok(!heard.includes('contract.low_credit'));
    assert.equal(m.t.sends.length, 2, 'the first payment and one top-up');
    const again = await queryOf(m, a, localId);
    assert.equal(again.status, 200, JSON.stringify(again.body));
    assert.equal(m.t.store.get(localId).ledger.own.units, 2);
    await m.fd.autoTopUp.tick();
    assert.equal(m.fd.events.list(a.h.id).filter((e) => e.type === 'contract.no_credit').length, 1, 'once for that crossing');
  } finally {
    await m.close();
  }
});

test('wiring: the seller\'s refusals and a receipt the buyer does not accept, as the harness sees them', async () => {
  const m = await dataDoor();
  try {
    const a = await bought(m, { ask: { deposit: '0.01', budget: '0.1' }, rules: [dataRule()] });
    const { localId } = m.fd.approvals.get(a.requestId);
    assert.equal(await m.t.engine.whenDone(localId), 'active');
    m.t.gateFull = true;
    const busy = await queryOf(m, a, localId);
    assert.deepEqual([busy.status, busy.body.code], [503, 'dataset_busy']);
    assert.ok(Number(busy.headers['retry-after']) > 0, 'with the seller\'s Retry-After');
    m.t.gateFull = false;
    m.t.ds.status = 'retired';
    const gone = await queryOf(m, a, localId);
    assert.deepEqual([gone.status, gone.body.code], [410, 'dataset_retired']);
    m.t.ds.status = 'active';
    assert.equal(m.t.store.get(localId).ledger.own.units, 0, 'neither was charged');
    // A seller whose receipt names another answer: the contract pauses; the harness is told, gets no rows.
    m.t.tamperMsg = (msg) => (msg.receipt ? { ...msg, receipt: { ...msg.receipt, resultHash: 'ee'.repeat(32) } } : null);
    const lie = await queryOf(m, a, localId);
    assert.deepEqual([lie.status, lie.body.code, lie.body.reason], [409, 'contract_paused', 'receipt_result_hash']);
    assert.equal(lie.body.data, undefined, 'no rows on a paused answer');
    assert.deepEqual(Object.keys(lie.body).sort(), ['code', 'error', 'reason']);
    m.t.tamperMsg = null;
    const after = await queryOf(m, a, localId);
    assert.deepEqual([after.status, after.body.code], [409, 'contract_paused']);
    assert.ok(m.fd.events.list(a.h.id).some((e) => e.type === 'contract.paused' && e.reason === 'receipt_result_hash'));
  } finally {
    await m.close();
  }
});
