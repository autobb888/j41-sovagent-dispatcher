'use strict';
// Stage 1D Task 5: the owner routes, the spend summary, auto top-up and the front door's wiring (I10, R11, map §3.5).
const test = require('node:test');
const assert = require('node:assert/strict');
require('./helpers/all-contract-modes'); // these contracts are metered
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-owner-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher'), { recursive: true });

const { createFrontDoor } = require('../src/harness-frontdoor');
const { createAutoTopUp, spendSummary } = require('../src/harness-owner');
const { createBuyerFleet } = require('../src/harness-fleet');
const { createContractContexts } = require('../src/access-contract-runtime');
const { startControlApi } = require('../src/control-api');
const { loadSendHistory, saveSendHistory, _resetDispatcherRateLimit } = require('../src/spend-policy');
const { poolFor, _resetPools } = require('../src/access-contract-admission');
const { buyerWorld, TERMS } = require('./helpers/buyer-world');
const { SELLER, TERMS_HASH, plainKeystore } = require('./helpers/seller-world');

const flush = () => new Promise((r) => setImmediate(r));
const T0 = new Date(2026, 11, 14, 10, 0, 0).getTime();
const HTOKEN_RE = /^j41h_[0-9a-f]{64}$/;
const codeErr = (code, extra = {}) => Object.assign(new Error(code), { code }, extra);
/** The gate's per-contract cooldown is 30 s: move every recorded send a minute into the past. */
function age() {
  const H = loadSendHistory();
  for (const k of Object.keys(H.perJob)) H.perJob[k] = H.perJob[k].map((r) => ({ ...r, timestamp: r.timestamp - 60_000 }));
  H.global = H.global.map((r) => ({ ...r, timestamp: r.timestamp - 60_000 }));
  saveSendHistory(H);
}

const listing = (over = {}) => ({
  id: 'svc-model-1', name: 'Model One', verusId: SELLER, serviceType: 'api-endpoint', sovguard: false, termsHash: TERMS_HASH, contractTerms: TERMS,
  currency: 'VRSCTEST', sellerAuthenticity: { tier: 'new', score: null }, publicRating: null, ...over,
});
const ask = (over = {}) => ({ kind: 'model', seller: SELLER, listingId: 'svc-model-1', mode: 'metered_term', term: 30, budget: '10', purpose: 'p', ...over });
// 2B Task 5: a dataset listing and the record of its dataset `orchard`, sold by the query at 0.001.
const { parseContractTerms: parseTerms, termsHash: hashTerms } = require('@junction41/sovagent-sdk/dist/contracts/terms.js');
const DATA_RAW = { modes: ['metered_term', 'pass'], unit: 'query', unitPrice: '0.001', minDeposit: '0.002', termOptions: [{ days: 30, passPrice: '2' }], fairUse: { dailyUnits: 100 }, capacity: { maxContracts: 10, maxConcurrent: 2 } };
const DATA_TERMS = parseTerms(DATA_RAW, 'data');
const DATA_SVC = { id: 'svc-data-1', name: 'Orchard data', verusId: SELLER, serviceType: 'dataset', sovguard: false, termsHash: null, contractTerms: null };
const DATA_RECORD = {
  seller: SELLER, datasetId: 'orchard', title: 'Orchard', pricing: { currency: 'VRSCTEST', amount: '0.0001' }, contractTerms: DATA_RAW,
  contractTermsHash: hashTerms(DATA_TERMS), serviceId: 'svc-data-1', catalogState: 'verified',
};
const dataAsk = (over = {}) => ({ kind: 'data', datasetId: 'orchard', seller: SELLER, listingId: 'svc-data-1', mode: 'metered_term', term: 30, budget: '10', purpose: 'p', ...over });

/** A fake 1C engine for one agent: records calls; contracts the test shapes. */
function fakeEngine(agentId) {
  const e = { agentId, calls: [], topups: [], ends: [], records: [], waiters: new Map(), topUpImpl: null };
  e.requestContract = (o) => {
    e.calls.push(o);
    // As 1C's record: its kind and dataset, and (once checked) its terms.
    e.records.push({
      nonce: o.localId, role: 'buyer', step: 'check', state: null, outcome: null, seller: o.seller, listing: o.listingId, kind: o.kind || 'model',
      datasetId: o.kind === 'data' ? o.datasetId : null, terms: o.kind === 'data' ? DATA_TERMS : null, mode: o.mode, budget: o.budget, ledger: {},
    });
    return { localId: o.localId };
  };
  e.whenDone = (id) => new Promise((res) => e.waiters.set(id, res));
  e.listContracts = () => e.records;
  e.topUp = async (id, amount) => { e.topups.push([id, amount]); if (e.topUpImpl) return e.topUpImpl(id, amount); return { txid: 'tx', amount, reported: true }; };
  e.endContract = async (id, reason) => { e.ends.push([id, reason]); return { ok: true }; };
  e.pauseResolution = async () => ({ ok: true });
  e.onContractEvent = async () => ({ ok: true });
  e.start = () => {};
  e.stop = () => {};
  /** Make a contract active with a balance and deposits as 1C's ledger keeps them. */
  e.activate = async (localId, balance, deposits) => {
    const r = e.records.find((x) => x.nonce === localId);
    Object.assign(r, { step: 'done', outcome: 'active', state: 'active', id: `c-${localId.slice(0, 6)}`, ledger: { balance, deposits } });
    e.waiters.get(localId)('active');
    await flush(); await flush();
  };
  return e;
}

function door({ engines = { 'agent-b': fakeEngine('agent-b') }, svc = listing(), runtimes = new Map(), clock = { t: T0 }, mayBuyAs } = {}) {
  const dir = fs.mkdtempSync(path.join(TEST_HOME, 'fd-'));
  const events = [];
  const fd = createFrontDoor({
    dir,
    agentIds: () => Object.keys(engines),
    makeEngine: (agentId) => engines[agentId] || null,
    publicClient: {
      getService: async (id) => (id === svc.id ? svc : id === DATA_SVC.id ? DATA_SVC : null),
      getSellerRecord: async () => ({ contracts: 0, endedEarly: 0, notServedReports: 0 }),
      // 2B Task 5: Junction41's record of the dataset `orchard` (GET /v1/datasets/:seller/:datasetId).
      getDataset: async (seller, id) => {
        if (seller !== SELLER || id !== 'orchard') throw Object.assign(new Error('No such dataset for sale'), { statusCode: 404, code: 'DATASET_NOT_FOUND' });
        return DATA_RECORD;
      },
    },
    sellerRuntimes: () => runtimes,
    emit: (type, data) => events.push({ type, data }),
    now: () => clock.t,
    log: () => {},
    ...(mayBuyAs ? { mayBuyAs } : {}),
  });
  fd.start();
  return { fd, dir, events, engines, clock, svc };
}

async function serve(fd) {
  const api = startControlApi({}, {}, { port: 0, routes: fd.routes, harnessByToken: fd.registry.byToken });
  await new Promise((res) => api.server.once('listening', res));
  const port = api.server.address().port;
  const call = (method, p, token, body) => new Promise((res, rej) => {
    const data = body !== undefined ? JSON.stringify(body) : null;
    const rq = http.request({ host: '127.0.0.1', port, method, path: p, headers: { Authorization: `Bearer ${token}`, ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}) } }, (rs) => {
      let s = ''; rs.on('data', (c) => { s += c; }); rs.on('end', () => res({ status: rs.statusCode, body: s ? JSON.parse(s) : null }));
    });
    rq.on('error', rej); if (data) rq.write(data); rq.end();
  });
  return { api, call, close: () => new Promise((r) => api.server.close(r)) };
}

const allowRule = (over = {}) => ({ effect: 'allow', kind: 'model', seller: 'any', listing: 'any', modes: ['metered_term', 'pass'], maxTotal: '10', dailyCap: '20', ...over });

/** A harness whose purchases the rule allows, and one active contract bought through it. */
async function bought(d, ruleOver = {}, askOver = {}) {
  const { harness } = await d.fd.registry.addHarness({ name: `h${Math.random().toString(16).slice(2, 8)}`, buyerAgent: 'agent-b' });
  d.fd.buylists.put(harness.id, [allowRule(ruleOver)]);
  const r = await d.fd.approvals.submit(harness.id, ask(askOver));
  assert.equal(r.state, 'in_progress');
  const localId = d.fd.approvals.get(r.requestId).localId;
  return { harness, requestId: r.requestId, localId, ruleId: d.fd.buylists.get(harness.id)[0].id };
}

test('every owner route answers the owner and refuses a harness token', async () => {
  const runtimes = new Map([['agent-s', { store: { list: () => [
    { nonce: 'ab'.repeat(32), role: 'seller', id: 'c-s', state: 'active', listing: 'svc-model-1', mode: 'metered_term', buyer: 'iBuyer' },
    { nonce: 'ef'.repeat(32), role: 'seller', id: 'c-e', state: 'ended', listing: 'svc-model-1', mode: 'metered_term', buyer: 'iBuyer' },
    { nonce: 'cd'.repeat(32), role: 'buyer' },
  ] } }]]);
  _resetPools();
  poolFor('http://127.0.0.1:9/v1', { maxConcurrent: 3 });
  const d = door({ runtimes });
  const { harness, token } = await d.fd.registry.addHarness({ name: 'coder', buyerAgent: 'agent-b' });
  const s = await serve(d.fd);
  try {
    const owner = s.api.token;
    const routes = d.fd.routes.filter((r) => r.path.startsWith('/v1/owner/'));
    const sample = (p) => p.replace(':id', harness.id);
    const expected = [
      'GET /v1/owner/harnesses', 'POST /v1/owner/harnesses', 'POST /v1/owner/harnesses/:id/rotate', 'DELETE /v1/owner/harnesses/:id',
      'GET /v1/owner/harnesses/:id/buylist', 'PUT /v1/owner/harnesses/:id/buylist', 'GET /v1/owner/contracts', 'POST /v1/owner/contracts/:id/end',
      'POST /v1/owner/contracts/:id/topup', 'GET /v1/owner/spend', 'GET /v1/owner/seller/contracts', 'GET /v1/owner/seller/capacity',
      'GET /v1/owner/approvals', 'POST /v1/owner/approvals/:id/approve', 'POST /v1/owner/approvals/:id/deny', 'POST /v1/owner/contracts/:id/pause-resolution',
      'POST /v1/owner/contracts/:id/payment',
      'GET /v1/owner/seller/disputes', 'POST /v1/owner/seller/contracts/:id/answer', // 1F Task 8
      'POST /v1/owner/seller/contracts/:id/end', // 2B final fix wave (I2)
      'POST /v1/owner/contracts/:id/dispute/withdraw', // owner round
    ];
    assert.deepEqual(routes.map((r) => `${r.method} ${r.path}`).sort(), expected.sort());
    for (const r of routes) {
      assert.equal((await s.call(r.method, sample(r.path), token, r.method === 'GET' ? undefined : {})).status, 403, `${r.method} ${r.path} with a harness token`);
    }
    const list = await s.call('GET', '/v1/owner/harnesses', owner);
    assert.equal(list.status, 200);
    assert.equal(list.body.data[0].id, harness.id);
    assert.ok(!JSON.stringify(list.body).includes('tokenHash') && !JSON.stringify(list.body).includes(token));
    const add = await s.call('POST', '/v1/owner/harnesses', owner, { name: 'second', buyerAgent: 'agent-b' });
    assert.equal(add.status, 200);
    assert.match(add.body.data.token, HTOKEN_RE);
    assert.equal((await s.call('POST', '/v1/owner/harnesses', owner, { name: 'third', buyerAgent: 'agent-zz' })).status, 400, 'an agent this dispatcher does not run');
    const rot = await s.call('POST', `/v1/owner/harnesses/${harness.id}/rotate`, owner, {});
    assert.match(rot.body.data.token, HTOKEN_RE);
    assert.equal(d.fd.registry.byToken(token), null, 'the old token is dead');
    const sc = await s.call('GET', '/v1/owner/seller/contracts', owner);
    assert.deepEqual(sc.body.data.map((c) => [c.agentId, c.id, c.state]), [['agent-s', 'c-s', 'active'], ['agent-s', 'c-e', 'ended']]);
    const cap = await s.call('GET', '/v1/owner/seller/capacity', owner);
    assert.equal(cap.status, 200);
    assert.deepEqual(Object.keys(cap.body.data).sort(), ['pools', 'queueDepth', 'slotsHeld']);
    assert.deepEqual(cap.body.data.slotsHeld, [{ agentId: 'agent-s', listing: 'svc-model-1', held: 1 }], 'an ended contract holds no slot');
    assert.deepEqual(cap.body.data.pools.map((p) => [p.max, p.active, p.queued]), [[3, 0, 0]]);
    assert.equal(cap.body.data.queueDepth, 0);
    assert.equal((await s.call('GET', '/v1/owner/spend', owner)).status, 200);
    assert.equal((await s.call('GET', '/v1/owner/contracts', owner)).status, 200);
    const del = await s.call('DELETE', `/v1/owner/harnesses/${harness.id}`, owner);
    assert.equal(del.status, 200);
    assert.ok(d.fd.registry.get(harness.id).revokedAt);
    assert.equal((await s.call('POST', '/v1/owner/harnesses/h_nope/rotate', owner, {})).status, 404);
  } finally {
    await s.close();
    d.fd.stop();
    _resetPools();
  }
});

test('2B final fix wave (I4): the seller capacity view counts a data contract\'s slots on its dataset, a model one\'s on the listing', async () => {
  const row = (n, state, datasetId) => ({ nonce: n.repeat(32), role: 'seller', id: `c-${n}`, state, listing: 'svc-data-1', buyer: 'iBuyer',
    ...(datasetId ? { kind: 'data', datasetId } : {}) });
  const runtimes = new Map([['agent-s', { store: { list: () => [
    row('a1', 'active', 'apples'), row('a2', 'accepted', 'apples'), row('b1', 'active', 'pears'), row('c1', 'ended', 'pears'), row('d1', 'active', null),
  ] } }]]);
  _resetPools();
  const d = door({ runtimes });
  const s = await serve(d.fd);
  try {
    const cap = await s.call('GET', '/v1/owner/seller/capacity', s.api.token);
    assert.equal(cap.status, 200);
    assert.deepEqual(cap.body.data.slotsHeld, [
      { agentId: 'agent-s', listing: 'svc-data-1', dataset: 'apples', held: 2 },
      { agentId: 'agent-s', listing: 'svc-data-1', dataset: 'pears', held: 1 },
      { agentId: 'agent-s', listing: 'svc-data-1', held: 1 },
    ]);
  } finally {
    await s.close();
    d.fd.stop();
    _resetPools();
  }
});

test('a buy-list PUT with one bad rule is refused whole', async () => {
  const d = door();
  const { harness } = await d.fd.registry.addHarness({ name: 'coder', buyerAgent: 'agent-b' });
  const s = await serve(d.fd);
  try {
    const owner = s.api.token;
    const ok = await s.call('PUT', `/v1/owner/harnesses/${harness.id}/buylist`, owner, { rules: [allowRule({ id: 'a' })] });
    assert.equal(ok.status, 200);
    const bad = await s.call('PUT', `/v1/owner/harnesses/${harness.id}/buylist`, owner, { rules: [allowRule({ id: 'b' }), allowRule({ id: 'c', autoTopUp: { belowPct: 80, amount: '1' } })] });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /rule 2/);
    const got = await s.call('GET', `/v1/owner/harnesses/${harness.id}/buylist`, owner);
    assert.deepEqual(got.body.data.map((r) => r.id), ['a']);
    assert.equal((await s.call('PUT', '/v1/owner/harnesses/h_nope/buylist', owner, { rules: [] })).status, 404);
  } finally {
    await s.close();
    d.fd.stop();
  }
});

test('a key that is kept out of buying is never bought with: not by name, and not as the only one', async () => {
  const kept = door({ mayBuyAs: (id) => id !== 'agent-b' });
  for (const more of [{ buyerAgent: 'agent-b' }, {}]) {
    const { harness } = await kept.fd.registry.addHarness({ name: `h${Object.keys(more).length}`, ...more });
    kept.fd.buylists.put(harness.id, [allowRule()]);
    assert.deepEqual(await kept.fd.approvals.submit(harness.id, ask()).then((r) => [r.state, r.reason]), ['refused', 'no_buyer_agent']);
  }
  const other = door({ engines: { 'agent-b': fakeEngine('agent-b'), 'agent-c': fakeEngine('agent-c') }, mayBuyAs: (id) => id !== 'agent-b' });
  const { harness } = await other.fd.registry.addHarness({ name: 'solo' });
  other.fd.buylists.put(harness.id, [allowRule()]);
  assert.notEqual((await other.fd.approvals.submit(harness.id, ask())).reason, 'no_buyer_agent', 'the only one that may');
  assert.equal(other.engines['agent-b'].records.length, 0);
  kept.fd.stop();
  other.fd.stop();
});

test('a harness with no buying agent, or one the dispatcher does not run, is refused (nothing bought)', async () => {
  const d = door({ engines: { 'agent-b': fakeEngine('agent-b'), 'agent-c': fakeEngine('agent-c') } });
  const { harness } = await d.fd.registry.addHarness({ name: 'nobody' });
  d.fd.buylists.put(harness.id, [allowRule()]);
  assert.deepEqual(await d.fd.approvals.submit(harness.id, ask()).then((r) => [r.state, r.reason]), ['refused', 'no_buyer_agent'], 'two agents: the owner must name one');
  const { harness: q } = await d.fd.registry.addHarness({ name: 'nobody-queued' });
  assert.deepEqual(await d.fd.approvals.submit(q.id, ask()).then((r) => [r.state, r.reason]), ['refused', 'no_buyer_agent'], 'not queued for an approval that could never buy');
  assert.deepEqual(d.fd.ruleSpend.today(harness.id, d.clock.t), {}, 'no cap spent');
  const { harness: gone } = await d.fd.registry.addHarness({ name: 'gone-agent', buyerAgent: 'agent-gone' });
  d.fd.buylists.put(gone.id, [allowRule()]);
  assert.deepEqual(await d.fd.approvals.submit(gone.id, ask()).then((r) => [r.state, r.reason]), ['refused', 'no_buyer_agent'], 'an agent no longer run here');
  assert.deepEqual(d.fd.ruleSpend.today(gone.id, d.clock.t), {});
  const one = door();
  const { harness: h1 } = await one.fd.registry.addHarness({ name: 'solo' });
  one.fd.buylists.put(h1.id, [allowRule()]);
  assert.equal((await one.fd.approvals.submit(h1.id, ask())).state, 'in_progress', 'one agent: it buys');
  assert.equal(one.engines['agent-b'].calls[0].agentId, 'agent-b');
  d.fd.stop(); one.fd.stop();
});

test('an approval buys as the harness\'s own agent', async () => {
  const engines = { 'agent-b': fakeEngine('agent-b'), 'agent-c': fakeEngine('agent-c') };
  const d = door({ engines });
  const { harness } = await d.fd.registry.addHarness({ name: 'c-buyer', buyerAgent: 'agent-c' });
  const r = await d.fd.approvals.submit(harness.id, ask());
  await d.fd.approvals.approve(r.requestId);
  assert.equal(engines['agent-b'].calls.length, 0);
  assert.equal(engines['agent-c'].calls.length, 1);
  await engines['agent-c'].activate(engines['agent-c'].calls[0].localId, '5', '10');
  assert.equal(d.fd.approvals.get(r.requestId).state, 'active', 'the fleet follows the outcome on the right engine');
  d.fd.stop();
});

test('auto top-up fires once per crossing', async () => {
  const d = door();
  const e = d.engines['agent-b'];
  const { localId } = await bought(d, { autoTopUp: { belowPct: 20, amount: '1' } });
  await e.activate(localId, '0.5', '10');
  await d.fd.autoTopUp.tick();
  await d.fd.autoTopUp.tick();
  assert.deepEqual(e.topups, [[localId, '1']], 'below 20%: once');
  e.records[0].ledger = { balance: '1.5', deposits: '11' };
  await d.fd.autoTopUp.tick();
  assert.equal(e.topups.length, 1, 'still below: no second top-up for this crossing');
  e.records[0].ledger = { balance: '3', deposits: '11' };
  await d.fd.autoTopUp.tick();
  e.records[0].ledger = { balance: '2', deposits: '11' };
  await d.fd.autoTopUp.tick();
  assert.equal(e.topups.length, 2, 'back above 20% and down again: a new crossing');
  // A restart in the middle of a crossing does not top up again.
  const again = createAutoTopUp({ dir: d.dir, approvals: d.fd.approvals, buylists: d.fd.buylists, ruleSpend: d.fd.ruleSpend, fleet: d.fd.fleet, emit: () => {}, now: () => d.clock.t, log: () => {} });
  await again.tick();
  assert.equal(e.topups.length, 2);
  // An ended contract is never topped up, however low.
  const d4 = door();
  const { localId: l4 } = await bought(d4, { autoTopUp: { belowPct: 20, amount: '1' } });
  await d4.engines['agent-b'].activate(l4, '0.1', '10');
  d4.engines['agent-b'].records[0].state = 'ended';
  await d4.fd.autoTopUp.tick();
  assert.equal(d4.engines['agent-b'].topups.length, 0);
  d4.fd.stop();
  // A pass is not metered: never topped up.
  const d3 = door();
  const { localId: l3 } = await bought(d3, { autoTopUp: { belowPct: 20, amount: '1' } }, { mode: 'pass' });
  await d3.engines['agent-b'].activate(l3, '0.1', '10');
  d3.engines['agent-b'].records[0].mode = 'pass';
  await d3.fd.autoTopUp.tick();
  assert.equal(d3.engines['agent-b'].topups.length, 0);
  d3.fd.stop();
  // No autoTopUp on the rule: nothing.
  const d2 = door();
  const { localId: l2 } = await bought(d2);
  await d2.engines['agent-b'].activate(l2, '0.1', '10');
  await d2.fd.autoTopUp.tick();
  assert.equal(d2.engines['agent-b'].topups.length, 0);
  d.fd.stop(); d2.fd.stop();
});

test('auto top-up stops at the rule\'s daily cap', async () => {
  const d = door();
  const e = d.engines['agent-b'];
  // The first payment (0.001 + fee = 0.00105) and one top-up (1 + 0.05) fit a cap of 2; a second does not.
  const { localId, harness, ruleId } = await bought(d, { dailyCap: '2', autoTopUp: { belowPct: 20, amount: '1' } });
  await e.activate(localId, '0.1', '10');
  await d.fd.autoTopUp.tick();
  assert.equal(e.topups.length, 1);
  assert.equal(d.fd.ruleSpend.today(harness.id, d.clock.t)[ruleId], String(105000n + 105000000n), 'the top-up counts on the rule\'s day');
  e.records[0].ledger = { balance: '5', deposits: '11' };
  await d.fd.autoTopUp.tick();
  e.records[0].ledger = { balance: '0.1', deposits: '11' };
  await d.fd.autoTopUp.tick();
  await d.fd.autoTopUp.tick();
  assert.equal(e.topups.length, 1, 'the cap holds');
  const skipped = d.events.filter((x) => x.type === 'contract.autotopup_skipped');
  assert.deepEqual(skipped.map((x) => x.data.reason), ['daily_cap'], 'said once');
  // The next day the cap is fresh and the same crossing tops up.
  d.clock.t += 24 * 3600 * 1000;
  await d.fd.autoTopUp.tick();
  assert.equal(e.topups.length, 2);
  d.fd.stop();
});

test('a gate refusal is shown and not retried in a loop', async () => {
  const d = door();
  const e = d.engines['agent-b'];
  const { localId } = await bought(d, { autoTopUp: { belowPct: 20, amount: '1' } });
  await e.activate(localId, '0.1', '10');
  e.topUpImpl = async () => { throw codeErr('gate_refused', { message: 'Total value exceeds the contract budget', retryable: false }); };
  for (let i = 0; i < 4; i += 1) await d.fd.autoTopUp.tick();
  assert.equal(e.topups.length, 1);
  assert.deepEqual(d.events.filter((x) => x.type === 'contract.autotopup_failed').map((x) => x.data.reason), ['gate_refused']);
  const s = await serve(d.fd);
  try {
    const c = (await s.call('GET', '/v1/owner/contracts', s.api.token)).body.data.find((x) => x.localId === localId);
    assert.equal(c.autoTopUp.lastError, 'gate_refused', 'shown to the owner');
  } finally { await s.close(); }
  // A retryable refusal (the gate's cooldown) is tried again, but not before 5 minutes.
  e.topUpImpl = async () => { throw codeErr('gate_refused', { retryable: true }); };
  e.records[0].ledger = { balance: '5', deposits: '11' };
  await d.fd.autoTopUp.tick();
  e.records[0].ledger = { balance: '0.1', deposits: '11' };
  await d.fd.autoTopUp.tick();
  await d.fd.autoTopUp.tick();
  assert.equal(e.topups.length, 2);
  d.clock.t += 5 * 60 * 1000;
  e.topUpImpl = null;
  await d.fd.autoTopUp.tick();
  assert.equal(e.topups.length, 3);
  d.fd.stop();
});

test('wiring with the real 1C engine and gate: a top-up over budget is refused with nothing sent; the spend summary is the gate\'s records', async () => {
  _resetDispatcherRateLimit();
  const t = await buyerWorld();
  const engines = { 'agent-b': t.engine };
  // The gate stamps its records with the real clock: the summary's day is today's.
  const d = door({ engines, svc: await t.client.getService('svc-model-1'), clock: { t: Date.now() } });
  d.fd.fleet.engine('agent-b');
  const { harness, localId, ruleId } = await bought(d);
  assert.equal(await t.engine.whenDone(localId), 'active');
  await flush();
  const s = await serve(d.fd);
  try {
    const owner = s.api.token;
    const id = t.store.get(localId).id;
    age();
    // The first payment was the listing's minDeposit (0.001 + fee); 9.6 + its fee (0.48) goes past the budget of 10.
    const over = await s.call('POST', `/v1/owner/contracts/${id}/topup`, owner, { amount: '9.6' });
    assert.equal(over.status, 409);
    assert.equal(over.body.code, 'gate_refused');
    assert.match(over.body.error, /budget/);
    assert.equal(t.sends.length, 1, 'only the first payment was ever sent');
    const ok = await s.call('POST', `/v1/owner/contracts/${id}/topup`, owner, { amount: '1' });
    assert.equal(ok.status, 200);
    assert.equal(t.sends.length, 2);
    assert.equal(d.fd.ruleSpend.today(harness.id, Date.now())._owner, String(105000000n), 'the owner\'s top-up counts on the harness\'s day, not the rule\'s');
    assert.equal((await s.call('POST', `/v1/owner/contracts/${id}/topup`, owner, { amount: 'lots' })).status, 400);
    assert.equal((await s.call('POST', '/v1/owner/contracts/nope/topup', owner, { amount: '1' })).status, 404);

    const sum = (await s.call('GET', '/v1/owner/spend', owner)).body.data;
    const records = loadSendHistory().perJob[`contract:${localId}`];
    const gateSats = records.reduce((a, r) => a + BigInt(Math.round(r.amount * 1e8)), 0n);
    const toSats = (v) => { const [i, f = ''] = String(v).split('.'); return BigInt(i) * 100000000n + BigInt((f + '00000000').slice(0, 8)); };
    assert.equal(toSats(sum.today.total), gateSats);
    assert.equal(toSats(sum.month.total), gateSats);
    assert.equal(toSats(sum.today.byHarness[harness.id]), gateSats);
    assert.equal(toSats(sum.today.byRule[`${harness.id}/${ruleId}`]), gateSats);
    assert.equal(sum.gate.suspended, false);
    assert.equal(typeof sum.gate.hourlySendsLeft, 'number');
    const live = sum.gate.contracts.find((c) => c.localId === localId);
    assert.equal(toSats(live.budgetLeft), toSats('10') - gateSats);
    assert.equal(live.sendsLeft, 100 - records.length);

    // Owner round: with a dispute open the owner's end goes through and keeps it; withdrawing is its own route.
    const cid = t.engine.listContracts().find((c) => c.nonce === localId).id;
    t.store.update(localId, (r) => { r.dispute = { id: 'd-9', state: 'open', how: null }; });
    t.disputeOf.set(cid, { id: 'd-9', state: 'open', how: null });
    const end = await s.call('POST', `/v1/owner/contracts/${id}/end`, owner, {});
    assert.equal(end.status, 200);
    assert.equal(t.w.records.get(cid).state, 'ended');
    const disputeOf = () => t.engine.listContracts().find((c) => c.nonce === localId).dispute.state;
    assert.equal(disputeOf(), 'open', 'ending keeps the dispute');
    const wd = await s.call('POST', `/v1/owner/contracts/${id}/dispute/withdraw`, owner, {});
    assert.equal(wd.status, 200);
    assert.equal(wd.body.data.dispute.state, 'withdrawn');
    assert.equal(disputeOf(), 'withdrawn');
    const again = await s.call('POST', `/v1/owner/contracts/${id}/dispute/withdraw`, owner, {});
    assert.equal(again.status, 409);
    assert.equal(again.body.code, 'no_dispute');
  } finally {
    await s.close();
    d.fd.stop();
  }
});

test('the seller runtime and the buyer engine of one agent share one contract store and one key checker', () => {
  const dirs = fs.mkdtempSync(path.join(TEST_HOME, 'cx-'));
  const cx = createContractContexts({ agentDir: (id) => path.join(dirs, id), keystore: plainKeystore, network: 'verustest', client: () => ({}) });
  const a = cx.for('agent-b');
  assert.equal(cx.for('agent-b'), a, 'one context per agent');
  assert.equal(cx.for('agent-b').store, a.store);
  assert.notEqual(cx.for('agent-c').store, a.store);
  assert.equal(typeof a.keyChecker.checkSellerIntake, 'function');
  cx.stop();
});

test('the fleet routes a contract call to the engine that holds the contract', async () => {
  const b = fakeEngine('agent-b');
  const c = fakeEngine('agent-c');
  const made = [];
  const fleet = createBuyerFleet({ makeEngine: (id) => { made.push(id); return { 'agent-b': b, 'agent-c': c }[id] || null; }, log: () => {} });
  fleet.startAll(['agent-b', 'agent-c', 'agent-x']);
  fleet.engine('agent-b'); fleet.engine('agent-c');
  assert.deepEqual(made.filter((x) => x !== 'agent-x'), ['agent-b', 'agent-c'], 'one engine per agent, made once');
  c.requestContract({ localId: 'ef'.repeat(32), seller: SELLER, listingId: 'svc-model-1', mode: 'pass', budget: '3' });
  await fleet.endContract('ef'.repeat(32), 'buyer');
  assert.deepEqual(c.ends, [['ef'.repeat(32), 'buyer']]);
  assert.equal(b.ends.length, 0);
  await assert.rejects(fleet.endContract('00'.repeat(32), 'buyer'), (e) => e.code === 'unknown_contract');
  assert.throws(() => fleet.requestContract({ agentId: 'agent-x', localId: '11'.repeat(32) }), (e) => e.code === 'no_buyer_agent');
  assert.deepEqual(fleet.listContracts().map((r) => r.agentId), ['agent-c']);
  fleet.stop();
});

test('the spend summary counts the gate\'s contract records by day and month, per harness and rule, and the gate\'s hour as it does', () => {
  const DAY = 24 * 3600 * 1000;
  const sum = spendSummary({
    approvals: { list: () => [{ id: 'req_1', harnessId: 'h_1', ruleId: 'r1', attempts: ['L1'] }, { id: 'req_2', harnessId: 'h_1', ruleId: null, attempts: ['L3'] }] },
    fleet: { live: () => [{ nonce: 'L1', agentId: 'agent-b', budget: '10' }] },
    history: () => ({
      perJob: {
        'contract:L1': [{ timestamp: T0, amount: 1 }, { timestamp: T0 - DAY, amount: 2 }, { timestamp: T0 - 40 * DAY, amount: 4 }],
        'contract:L2': [{ timestamp: T0, amount: 0.5 }],
        'contract:L3': [{ timestamp: T0, amount: 0.25 }],
        'job-x': [{ timestamp: T0, amount: 8 }],
      },
      global: [{ timestamp: T0 - 1000 }, { timestamp: T0 - 2 * 3600 * 1000 }],
    }),
    limits: () => ({ maxSendsPerHour: 10 }), suspended: () => false, contractMaxSends: 100, now: () => T0,
  });
  assert.deepEqual(sum.today, { total: '1.75', byHarness: { h_1: '1.25', _other: '0.5' }, byRule: { 'h_1/r1': '1', 'h_1/_owner': '0.25', _other: '0.5' } });
  assert.deepEqual(sum.month, { total: '3.75', byHarness: { h_1: '3.25', _other: '0.5' }, byRule: { 'h_1/r1': '3', 'h_1/_owner': '0.25', _other: '0.5' } });
  assert.equal(sum.gate.hourlySendsLeft, 9, 'one send in the gate\'s hour');
  assert.deepEqual(sum.gate.contracts, [{ localId: 'L1', agentId: 'agent-b', sendsLeft: 97, budgetLeft: '3' }]);
});

test('review I3: a restart while an auto top-up is being sent never sends it again, and the send counts against the day', async () => {
  const d = door();
  const e = d.engines['agent-b'];
  const { harness, localId, ruleId } = await bought(d, { autoTopUp: { belowPct: 20, amount: '1' } });
  await e.activate(localId, '0.5', '10');
  const day0 = BigInt(d.fd.ruleSpend.today(harness.id, d.clock.t)[ruleId] || '0');
  e.topUpImpl = () => new Promise(() => {}); // the money went out; the process dies before topUp returns
  d.fd.autoTopUp.tick();
  for (let i = 0; i < 5; i += 1) await new Promise((r) => setImmediate(r));
  assert.equal(e.topups.length, 1);
  e.topUpImpl = null;
  const again = createAutoTopUp({ dir: d.dir, approvals: d.fd.approvals, buylists: d.fd.buylists, ruleSpend: d.fd.ruleSpend, fleet: d.fd.fleet, emit: () => {}, now: () => d.clock.t, log: () => {} });
  await again.tick();
  assert.equal(e.topups.length, 1, 'not sent again after the restart');
  assert.ok(BigInt(d.fd.ruleSpend.today(harness.id, d.clock.t)[ruleId] || '0') > day0, 'the send counts against the rule\'s day');
  d.fd.stop();
});

test('review I3: a top-up refused before its send gives the day back; a retryable refusal is tried again', async () => {
  const d = door();
  const e = d.engines['agent-b'];
  const { harness, localId, ruleId } = await bought(d, { autoTopUp: { belowPct: 20, amount: '1' } });
  await e.activate(localId, '0.5', '10');
  const day0 = BigInt(d.fd.ruleSpend.today(harness.id, d.clock.t)[ruleId] || '0');
  e.topUpImpl = async () => { throw Object.assign(new Error('cooldown'), { code: 'gate_refused', retryable: true }); };
  await d.fd.autoTopUp.tick();
  assert.equal(BigInt(d.fd.ruleSpend.today(harness.id, d.clock.t)[ruleId] || '0'), day0, 'nothing moved: the day is given back');
  e.topUpImpl = null;
  d.clock.t += 10 * 60 * 1000;
  await d.fd.autoTopUp.tick();
  assert.equal(e.topups.length, 2, 'tried again after the wait');
  assert.ok(BigInt(d.fd.ruleSpend.today(harness.id, d.clock.t)[ruleId] || '0') > day0);
  d.fd.stop();
});

test('review I3: a top-up whose send may have gone out keeps its spend and is not tried again', async () => {
  for (const code of ['payment_unknown', 'STOP', undefined]) {
    const d = door();
    const e = d.engines['agent-b'];
    const { harness, localId, ruleId } = await bought(d, { autoTopUp: { belowPct: 20, amount: '1' } });
    await e.activate(localId, '0.5', '10');
    const day0 = BigInt(d.fd.ruleSpend.today(harness.id, d.clock.t)[ruleId] || '0');
    e.topUpImpl = async () => { e.topups.length; throw Object.assign(new Error('after the send'), { code, retryable: true }); };
    await d.fd.autoTopUp.tick();
    assert.ok(BigInt(d.fd.ruleSpend.today(harness.id, d.clock.t)[ruleId] || '0') > day0, `${code}: the spend stays`);
    e.topUpImpl = null;
    d.clock.t += 10 * 60 * 1000;
    await d.fd.autoTopUp.tick();
    assert.equal(e.topups.length, 1, `${code}: not tried again`);
    d.fd.stop();
  }
});

test('review I7: revoking a harness stops every spend on its behalf', async () => {
  const d = door();
  const e = d.engines['agent-b'];
  const { harness, localId } = await bought(d, { autoTopUp: { belowPct: 20, amount: '1' }, autoRenew: true });
  const queued = await d.fd.approvals.submit(harness.id, ask({ budget: '15', alias: 'other' }));
  assert.equal(queued.state, 'pending_approval');
  d.fd.registry.revoke(harness.id);
  await e.activate(localId, '0.5', '10');
  await d.fd.autoTopUp.tick();
  assert.equal(e.topups.length, 0, 'no auto top-up for a revoked harness');
  const r = await d.fd.approvals.submit(harness.id, ask({ alias: 'third' }), { renewal: true, pred: localId });
  assert.equal(r.state, 'refused');
  assert.equal(r.reason, 'harness_revoked', 'no renewal (auto-renew asks through submit)');
  await assert.rejects(d.fd.approvals.approve(queued.requestId), (err) => err.code === 'harness_revoked');
  assert.equal(e.calls.length, 1, 'nothing more bought');
  d.fd.stop();
});

test('owner settle: a payment with no txid shows on the owner\'s contracts, queue and CLI, and settles through the route', async () => {
  _resetDispatcherRateLimit();
  const t = await buyerWorld();
  t.walletReturns = null;
  const engines = { 'agent-b': t.engine };
  const d = door({ engines, svc: await t.client.getService('svc-model-1'), clock: { t: Date.now() } });
  d.fd.fleet.engine('agent-b');
  const { localId } = await bought(d);
  assert.equal(await t.engine.whenDone(localId), null);
  await flush();
  const s = await serve(d.fd);
  try {
    const owner = s.api.token;
    const id = t.store.get(localId).id;
    const c = (await s.call('GET', '/v1/owner/contracts', owner)).body.data.find((x) => x.localId === localId);
    assert.equal(c.paymentUnknown.length, 1);
    assert.equal(c.paymentUnknown[0].kind, 'initial');
    assert.equal(c.paymentUnknown[0].amount, t.store.get(localId).payUnknown.amount);
    const q = (await s.call('GET', '/v1/owner/approvals', owner)).body.data.filter((e) => e.type === 'payment');
    assert.equal(q.length, 1);
    assert.equal(q[0].localId, localId);
    assert.equal(q[0].kind, 'initial');
    const { runApprovalsCommand } = require('../src/harness-approvals');
    const out = [];
    const io = { log: (l) => out.push(String(l)) };
    const opts = { port: s.api.server.address().port, token: owner };
    await runApprovalsCommand('list', [], {}, io, opts);
    assert.match(out.join('\n'), /PAYMENT UNKNOWN/);
    assert.match(out.join('\n'), new RegExp(`approvals payment ${id} <txid>\\|not-sent`));
    assert.equal((await s.call('POST', `/v1/owner/contracts/${id}/payment`, owner, {})).status, 400);
    assert.equal((await s.call('POST', `/v1/owner/contracts/${id}/payment`, owner, { txid: 'nothex' })).status, 400);
    assert.equal((await s.call('POST', '/v1/owner/contracts/nope/payment', owner, { sent: false })).status, 404);
    const t0 = await s.call('POST', `/v1/owner/contracts/${id}/payment`, owner, { topup: 0, sent: false });
    assert.equal(t0.status, 409, 'the route passes the top-up through: no top-up 0 waits');
    assert.equal(t0.body.code, 'not_unknown');
    const txid = require('node:crypto').randomBytes(32).toString('hex');
    await runApprovalsCommand('payment', [id, txid], {}, io, opts);
    assert.equal(await t.engine.whenDone(localId), 'active');
    assert.equal(t.sends.length, 1, 'never sent again');
    const again = await s.call('POST', `/v1/owner/contracts/${id}/payment`, owner, { sent: false });
    assert.equal(again.status, 409);
    assert.equal(again.body.code, 'not_unknown');
    assert.equal((await s.call('GET', '/v1/owner/approvals', owner)).body.data.filter((e) => e.type === 'payment').length, 0, 'settled: off the queue');
  } finally {
    await s.close();
    d.fd.stop();
  }
});

test('owner settle: the CLI settles an unknown top-up by its index, and not-sent', async () => {
  const calls = [];
  const control = require('../src/control-client');
  const real = control.controlCall;
  control.controlCall = async (method, p, body) => { calls.push({ method, p, body }); return { settled: 'not_sent' }; };
  try {
    const { runApprovalsCommand } = require('../src/harness-approvals');
    const io = { log: () => {} };
    await runApprovalsCommand('payment', ['c-1', 'not-sent'], { topup: '2' }, io, {});
    await runApprovalsCommand('payment', ['c-1', 'ab'.repeat(32)], {}, io, {});
    assert.deepEqual(calls, [
      { method: 'POST', p: '/v1/owner/contracts/c-1/payment', body: { sent: false, topup: 2 } },
      { method: 'POST', p: '/v1/owner/contracts/c-1/payment', body: { txid: 'ab'.repeat(32) } },
    ]);
    await assert.rejects(runApprovalsCommand('payment', ['c-1'], {}, io, {}), /approvals payment <contract-id> <txid>\|not-sent/);
    await assert.rejects(runApprovalsCommand('payment', ['c-1', 'not-sent'], { topup: 'x' }, io, {}), /--topup/);
  } finally {
    control.controlCall = real;
  }
});

// ── Fable fix A1: no top-up reaches a contract the engine has paused, or one under an open dispute ──
test('fix A1: auto top-up sends nothing to a paused or disputed contract; the crossing waits for the resume', async () => {
  for (const [name, shape] of [
    ['paused by the engine', (r) => { r.paused = { reason: 'divergence' }; }],
    ['paused at Junction41', (r) => { r.state = 'paused'; }],
    ['under an open dispute', (r) => { r.dispute = { id: 'd-1', state: 'open', how: null }; }],
  ]) {
    const d = door();
    const e = d.engines['agent-b'];
    const { localId } = await bought(d, { autoTopUp: { belowPct: 20, amount: '1' } });
    await e.activate(localId, '0.5', '10');
    shape(e.records[0]);
    await d.fd.autoTopUp.tick();
    await d.fd.autoTopUp.tick();
    assert.equal(e.topups.length, 0, `${name}: nothing sent`);
    Object.assign(e.records[0], { paused: null, state: 'active', dispute: null });
    await d.fd.autoTopUp.tick();
    assert.deepEqual(e.topups, [[localId, '1']], `${name}: once it runs again, the low balance is topped up`);
    d.fd.stop();
  }
});

test('fix A1 (revised): a contract Junction41 suspended for credit is what auto top-up is for: it is topped up', async () => {
  const d = door();
  const e = d.engines['agent-b'];
  const { localId } = await bought(d, { autoTopUp: { belowPct: 20, amount: '1' } });
  await e.activate(localId, '0.05', '10');
  Object.assign(e.records[0], { state: 'suspended', suspendReason: 'credit' });
  await d.fd.autoTopUp.tick();
  assert.deepEqual(e.topups, [[localId, '1']], 'suspended for credit: topped up');
  d.fd.stop();
});

test('fix A1: a paused contract, or one with a dispute open, refuses the owner\'s top-up with contract_paused unless forced (route and CLI)', async () => {
  _resetDispatcherRateLimit();
  const t = await buyerWorld();
  const d = door({ engines: { 'agent-b': t.engine }, svc: await t.client.getService('svc-model-1'), clock: { t: Date.now() } });
  d.fd.fleet.engine('agent-b');
  const { localId } = await bought(d);
  assert.equal(await t.engine.whenDone(localId), 'active');
  await flush();
  const s = await serve(d.fd);
  const control = require('../src/control-client');
  const real = control.controlCall;
  try {
    const owner = s.api.token;
    const id = t.store.get(localId).id;
    const sent = () => t.sends.length;
    await t.engine.pauseContract(localId, 'canary');
    assert.ok(t.store.get(localId).paused);
    age();
    let n = sent();
    const refused = await s.call('POST', `/v1/owner/contracts/${id}/topup`, owner, { amount: '1' });
    assert.equal(refused.status, 409);
    assert.equal(refused.body.code, 'contract_paused');
    assert.equal(sent(), n, 'nothing sent');
    const forced = await s.call('POST', `/v1/owner/contracts/${id}/topup`, owner, { amount: '1', force: true });
    assert.equal(forced.status, 200, JSON.stringify(forced.body));
    assert.equal(sent(), n + 1, 'force: sent');

    // Resumed, with a dispute open (the dispute outlives the pause only in a record; the engine's own view is what counts).
    await t.engine.pauseResolution(localId, 'resume');
    t.store.update(localId, (r) => { r.dispute = { id: 'd-1', state: 'open', how: null }; });
    age();
    n = sent();
    const open = await s.call('POST', `/v1/owner/contracts/${id}/topup`, owner, { amount: '1' });
    assert.equal(open.status, 409);
    assert.equal(open.body.code, 'contract_paused');
    assert.equal(sent(), n, 'nothing sent while the dispute is open');

    // The owner CLI: --force sends force: true; without it the refusal is shown.
    const { runContractsCommand } = require('../src/access-contract-seller');
    const bodies = [];
    control.controlCall = async (method, p, body, o) => { bodies.push(body); return real(method, p, body, o); };
    const opts = { port: s.api.server.address().port, token: owner };
    await assert.rejects(runContractsCommand('topup', [id, '1'], {}, { log: () => {} }, opts), /paused|dispute/i);
    assert.equal(sent(), n, 'the CLI without --force sends nothing');
    age();
    await runContractsCommand('topup', [id, '1'], { force: true }, { log: () => {} }, opts);
    assert.equal(sent(), n + 1, 'the CLI with --force sends');
    assert.deepEqual(bodies, [{ amount: '1' }, { amount: '1', force: true }]);
  } finally {
    control.controlCall = real;
    await s.close();
    d.fd.stop();
  }
});

// ── Fable fix A3: a pause case leaves the owner's queue when its contract ends by another path ──
test('fix A3: pause, then the owner\'s end or Junction41\'s term sweep: the pause case leaves the queue', async () => {
  for (const how of ['owner end', 'term sweep']) {
    _resetDispatcherRateLimit();
    const t = await buyerWorld();
    const d = door({ engines: { 'agent-b': t.engine }, svc: await t.client.getService('svc-model-1'), clock: { t: Date.now() } });
    // The dispatcher's bus: every engine event reaches the front door (cli.js does this).
    t.bus.push = function push(ev) { Array.prototype.push.call(this, ev); d.fd.onEvent(ev.type, ev.data); return this.length; };
    d.fd.fleet.engine('agent-b');
    const { localId } = await bought(d);
    assert.equal(await t.engine.whenDone(localId), 'active');
    await flush();
    const s = await serve(d.fd);
    try {
      const owner = s.api.token;
      const id = t.store.get(localId).id;
      const pauseOf = async () => (await s.call('GET', '/v1/owner/approvals', owner)).body.data.filter((e) => e.type === 'pause' && e.localId === localId);
      await t.engine.pauseContract(localId, 'canary');
      await flush(); await flush();
      assert.equal((await pauseOf()).length, 1, `${how}: the pause is queued`);
      if (how === 'owner end') {
        assert.equal((await s.call('POST', `/v1/owner/contracts/${id}/end`, owner, {})).status, 200);
      } else {
        t.w.records.set(id, { ...t.w.records.get(id), state: 'ended', endReason: 'term' });
        await t.engine.onContractEvent('contract.ended', id);
      }
      await flush(); await flush();
      assert.equal(t.store.get(localId).state, 'ended');
      assert.deepEqual(await pauseOf(), [], `${how}: off the queue`);
    } finally {
      await s.close();
      d.fd.stop();
    }
  }
});

// ── 2B Task 5: a data contract's credit, one query at a time ───────────────────────────────────────────────────────
// The seller answers a metered data query only while one unit price is free (2B Task 3), and Junction41 suspends for
// credit only at 0: a data contract can stop at 0 < balance < one unit price with nothing to wait for.

test('2B Task 5: a data contract below one query\'s price says so once per crossing (contract.no_credit), with or without auto top-up', async () => {
  const d = door();
  const e = d.engines['agent-b'];
  const { harness } = await d.fd.registry.addHarness({ name: 'h-nc', buyerAgent: 'agent-b' });
  d.fd.buylists.put(harness.id, [allowRule({ kind: 'data' })]);
  const r = await d.fd.approvals.submit(harness.id, dataAsk());
  assert.equal(r.state, 'in_progress');
  const { localId } = d.fd.approvals.get(r.requestId);
  // 0.0015 of 0.002: above 10% of the deposits and above one query (0.001).
  await e.activate(localId, '0.0015', '0.002');
  const noCredit = () => d.events.filter((x) => x.type === 'contract.no_credit');
  await d.fd.autoTopUp.tick();
  assert.equal(noCredit().length, 0);
  // 0.0005: above 10% of the deposits (0.0002), so contract.low_credit's line is not crossed, but no query is paid.
  e.records[0].ledger = { balance: '0.0005', deposits: '0.002' };
  await d.fd.autoTopUp.tick();
  await d.fd.autoTopUp.tick();
  assert.deepEqual(noCredit().map((x) => x.data), [{ localId, contractId: e.records[0].id, balance: '0.0005', unitPrice: '0.001' }], 'once');
  assert.deepEqual(d.fd.events.list(harness.id).filter((x) => x.type === 'contract.no_credit').map((x) => [x.contractId, x.state]), [[localId, 'active']], 'the harness hears it');
  assert.deepEqual(e.topups, [], 'no auto top-up on the rule: nothing sent');
  // Back above one query, and down again: a new crossing. Exactly one query's price is enough.
  e.records[0].ledger = { balance: '0.001', deposits: '0.003' };
  await d.fd.autoTopUp.tick();
  assert.equal(noCredit().length, 1);
  e.records[0].ledger = { balance: '0', deposits: '0.003' };
  await d.fd.autoTopUp.tick();
  assert.equal(noCredit().length, 2);
  // A restart in the middle of a crossing does not say it again.
  const again = createAutoTopUp({ dir: d.dir, approvals: d.fd.approvals, buylists: d.fd.buylists, ruleSpend: d.fd.ruleSpend, fleet: d.fd.fleet, emit: (type, data) => d.events.push({ type, data }), now: () => d.clock.t, log: () => {} });
  await again.tick();
  assert.equal(noCredit().length, 2);
  // A model contract and a data pass are never told (a pass is not paid by the query).
  const m = await bought(d, {}, {});
  await e.activate(m.localId, '0.0005', '10');
  e.records.find((x) => x.nonce === m.localId).terms = { unitPrice: '0.001' };
  const p = await d.fd.approvals.submit(harness.id, dataAsk({ mode: 'pass', alias: 'orchard-pass' }));
  const pl = d.fd.approvals.get(p.requestId).localId;
  await e.activate(pl, '0', '2');
  e.records.find((x) => x.nonce === pl).mode = 'pass';
  await d.fd.autoTopUp.tick();
  assert.deepEqual(noCredit().map((x) => x.data.localId), [localId, localId]);
  d.fd.stop();
});

test('2B Task 5: auto top-up tops a data contract up when less than one query\'s price is left, though belowPct of its deposits is less', async () => {
  const d = door();
  const e = d.engines['agent-b'];
  const { harness } = await d.fd.registry.addHarness({ name: 'h-at', buyerAgent: 'agent-b' });
  // belowPct 10 of deposits 0.002 is 0.0002: the 10% line alone never fires above it.
  d.fd.buylists.put(harness.id, [allowRule({ kind: 'data', autoTopUp: { belowPct: 10, amount: '0.01' } })]);
  const r = await d.fd.approvals.submit(harness.id, dataAsk());
  const { localId } = d.fd.approvals.get(r.requestId);
  await e.activate(localId, '0.0015', '0.002');
  await d.fd.autoTopUp.tick();
  assert.deepEqual(e.topups, []);
  e.records[0].ledger = { balance: '0.0005', deposits: '0.002' };
  await d.fd.autoTopUp.tick();
  await d.fd.autoTopUp.tick();
  assert.deepEqual(e.topups, [[localId, '0.01']], 'below one query: once for the crossing');
  assert.deepEqual(d.events.filter((x) => x.type === 'contract.autotopup').map((x) => x.data.localId), [localId]);
  assert.equal(d.fd.autoTopUp.status(localId).low, true);
  // Credited (above one query again), then down below one query: a new crossing, a second top-up.
  e.records[0].ledger = { balance: '0.0105', deposits: '0.012' };
  await d.fd.autoTopUp.tick();
  e.records[0].ledger = { balance: '0.0009', deposits: '0.012' };
  await d.fd.autoTopUp.tick();
  assert.equal(e.topups.length, 2);
  // A model contract with the same numbers is held to its belowPct line only: not topped up.
  const d2 = door();
  const m = await bought(d2, { autoTopUp: { belowPct: 10, amount: '0.01' } });
  await d2.engines['agent-b'].activate(m.localId, '0.0005', '0.002');
  d2.engines['agent-b'].records[0].terms = { unitPrice: '0.001' };
  await d2.fd.autoTopUp.tick();
  assert.deepEqual(d2.engines['agent-b'].topups, []);
  d.fd.stop(); d2.fd.stop();
});
