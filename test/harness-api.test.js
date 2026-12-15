'use strict';
// Stage 1D Task 6: the harness API — catalog, requests, the caller's own records (I10, R11, R16; review focus 1, 2).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-hapi-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher'), { recursive: true });

const { createFrontDoor } = require('../src/harness-frontdoor');
const { createIdempotency } = require('../src/harness-api');
const { startControlApi } = require('../src/control-api');
const { _resetDispatcherRateLimit } = require('../src/spend-policy');
const { buyerWorld, TERMS, chatAnswer } = require('./helpers/buyer-world');
const { SELLER, TERMS_HASH } = require('./helpers/seller-world');

const flush = () => new Promise((r) => setImmediate(r));
const T0 = new Date(2026, 11, 14, 10, 0, 0).getTime();
const MARK = 'PURPOSE-MARKER-7f3a';

const listing = (over = {}) => ({
  id: 'svc-model-1', name: 'Model One', verusId: SELLER, serviceType: 'api-endpoint', sovguard: false, termsHash: TERMS_HASH, contractTerms: TERMS,
  currency: 'VRSCTEST', price: 1, models: ['Llama-3.1 70B'], sellerAuthenticity: { tier: 'new', score: null }, publicRating: null, ...over,
});
const ask = (over = {}) => ({ kind: 'model', seller: SELLER, listingId: 'svc-model-1', mode: 'metered_term', term: 30, budget: '10', purpose: MARK, ...over });
const allowRule = (over = {}) => ({ effect: 'allow', kind: 'model', seller: 'any', listing: 'any', modes: ['metered_term', 'pass'], maxTotal: '10', dailyCap: '50', ...over });

function fakeEngine(agentId) {
  const e = { agentId, calls: [], records: [], waiters: new Map() };
  e.requestContract = (o) => {
    // As 1C's: idempotent on the localId (a restart asks again).
    if (e.records.some((r) => r.nonce === o.localId)) return { localId: o.localId };
    e.calls.push(o);
    e.records.push({ nonce: o.localId, role: 'buyer', step: 'check', state: null, outcome: null, seller: o.seller, listing: o.listingId, mode: o.mode, budget: o.budget, ledger: {} });
    return { localId: o.localId };
  };
  e.whenDone = (id) => new Promise((res) => e.waiters.set(id, res));
  e.listContracts = () => e.records;
  e.ratings = [];
  e.rateContract = async (id, rating) => { e.ratings.push([id, rating]); return { rating }; };
  e.start = () => {};
  e.stop = () => {};
  e.activate = async (localId) => {
    const r = e.records.find((x) => x.nonce === localId);
    Object.assign(r, { step: 'done', outcome: 'active', state: 'active', id: `c-${localId.slice(0, 8)}`, ledger: { balance: '5', deposits: '10' } });
    e.waiters.get(localId)('active');
    await flush(); await flush();
  };
  return e;
}

function door({ engines = { 'agent-b': fakeEngine('agent-b') }, svc = listing(), services = null, datasets = [], client = null, dir = null, slowMs = 0 } = {}) {
  const d = { dir: dir || fs.mkdtempSync(path.join(TEST_HOME, 'fd-')), engines, searches: [], datasetSearches: [] };
  const publicClient = client || {
    getService: async (id) => { if (slowMs) await new Promise((r) => setTimeout(r, slowMs)); return id === svc.id ? svc : null; },
    getServices: async (p) => { d.searches.push(p); return { data: services || [svc] }; },
    getDatasets: async (p) => { d.datasetSearches.push(p); return { data: datasets, nextCursor: null }; },
    getSellerRecord: async () => ({ contracts: 0, endedEarly: 0, notServedReports: 0 }),
  };
  d.fd = createFrontDoor({
    dir: d.dir, agentIds: () => Object.keys(engines), makeEngine: (id) => engines[id] || null, publicClient,
    sellerRuntimes: () => new Map(), emit: () => {}, now: () => T0, log: () => {},
  });
  d.fd.start();
  return d;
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

async function harness(d, name, rules = [allowRule()]) {
  const { harness: h, token } = await d.fd.registry.addHarness({ name, buyerAgent: 'agent-b' });
  d.fd.buylists.put(h.id, rules);
  return { h, token };
}

test('every harness route answers only its own harness: the owner gets 403, another harness 404 or nothing', async () => {
  const d = door();
  const a = await harness(d, 'alpha');
  const b = await harness(d, 'beta');
  const s = await serve(d.fd);
  try {
    const made = await s.call('POST', '/v1/harness/requests', a.token, { ...ask(), idempotencyKey: 'k1' });
    assert.equal(made.status, 200);
    assert.equal(made.body.data.state, 'in_progress');
    const reqId = made.body.data.requestId;
    const localId = d.engines['agent-b'].calls[0].localId;
    await d.engines['agent-b'].activate(localId);
    const cid = d.engines['agent-b'].records[0].id;

    const routes = d.fd.routes.filter((r) => r.path.startsWith('/v1/harness/'));
    assert.deepEqual(routes.map((r) => `${r.method} ${r.path}`).sort(), [
      'GET /v1/harness/catalog', 'GET /v1/harness/contracts', 'GET /v1/harness/contracts/:id', 'GET /v1/harness/events', 'GET /v1/harness/jobs/:id',
      'GET /v1/harness/models/:alias/v1/models', 'GET /v1/harness/requests/:id', 'POST /v1/harness/contracts/:id/rating',
      'POST /v1/harness/models/:alias/v1/chat/completions', 'POST /v1/harness/requests',
    ]);
    const sample = (p) => p.replace(':id', p.includes('requests') ? reqId : localId);
    for (const r of routes) {
      const body = r.method === 'GET' ? undefined : r.path.endsWith('/rating') ? { rating: 4 } : { ...ask(), idempotencyKey: 'owner' };
      assert.equal((await s.call(r.method, sample(r.path), s.api.token, body)).status, 403, `${r.method} ${r.path} with the owner token`);
    }
    for (const r of routes.filter((x) => x.path.includes(':id'))) {
      const body = r.path.endsWith('/rating') ? { rating: 4 } : undefined;
      assert.equal((await s.call(r.method, sample(r.path), b.token, body)).status, 404, `${r.method} ${r.path} with another harness's token`);
    }
    assert.deepEqual((await s.call('GET', '/v1/harness/contracts', b.token)).body.data, []);
    assert.equal((await s.call('GET', `/v1/harness/contracts/${cid}`, b.token)).status, 404, 'by Junction41 id too');

    const own = await s.call('GET', '/v1/harness/contracts', a.token);
    assert.deepEqual(own.body.data.map((c) => [c.localId, c.id, c.state, c.requestId, c.alias]), [[localId, cid, 'active', reqId, 'llama-3.1-70b']]);
    assert.ok(!JSON.stringify(own.body).includes('keys'));
    assert.equal((await s.call('GET', `/v1/harness/contracts/${cid}`, a.token)).body.data.localId, localId);
    const r = await s.call('GET', `/v1/harness/requests/${reqId}`, a.token);
    assert.equal(r.body.data.state, 'active');
    assert.ok(!JSON.stringify(r.body).includes(MARK), 'the purpose is the owner\'s to read, not echoed');
    assert.equal((await s.call('GET', '/v1/harness/jobs/j1', a.token)).status, 404);
  } finally {
    await s.close();
    d.fd.stop();
  }
});

test('the same idempotencyKey posted twice at the same moment: one purchase and one request id; kept across a restart', async () => {
  // A catalog that takes a moment: the two requests overlap inside the purchase.
  const d = door({ slowMs: 30 });
  const a = await harness(d, 'alpha');
  const b = await harness(d, 'beta');
  const s = await serve(d.fd);
  let firstId;
  try {
    const body = { ...ask(), idempotencyKey: 'same-key' };
    const [x, y] = await Promise.all([s.call('POST', '/v1/harness/requests', a.token, body), s.call('POST', '/v1/harness/requests', a.token, body)]);
    assert.equal(x.status, 200);
    assert.equal(y.status, 200);
    assert.equal(x.body.data.requestId, y.body.data.requestId);
    firstId = x.body.data.requestId;
    assert.equal(d.engines['agent-b'].calls.length, 1, 'one purchase');
    const reordered = { idempotencyKey: 'same-key', budget: '10', ...ask() };
    assert.equal((await s.call('POST', '/v1/harness/requests', a.token, reordered)).body.data.requestId, x.body.data.requestId, 'key order does not matter');
    const other = await s.call('POST', '/v1/harness/requests', b.token, { ...body, alias: 'b-model' });
    assert.notEqual(other.body.data.requestId, x.body.data.requestId, 'keys are per harness');
    assert.equal((await s.call('POST', '/v1/harness/requests', a.token, ask())).status, 400, 'a key is required');
    assert.equal((await s.call('POST', '/v1/harness/requests', a.token, { ...ask(), idempotencyKey: 'bad key!' })).status, 400);
  } finally {
    await s.close();
    d.fd.stop();
  }
  const again = door({ dir: d.dir, engines: d.engines });
  const s2 = await serve(again.fd);
  try {
    const r = await s2.call('POST', '/v1/harness/requests', a.token, { ...ask(), idempotencyKey: 'same-key' });
    assert.equal(r.body.data.requestId, firstId);
    assert.equal(d.engines['agent-b'].calls.length, 2, 'no new purchase after the restart (alpha once, beta once)');
  } finally {
    await s2.close();
    again.fd.stop();
  }
});

test('a different body with the same key is a 409, and buys nothing', async () => {
  const d = door();
  const a = await harness(d, 'alpha');
  const s = await serve(d.fd);
  try {
    assert.equal((await s.call('POST', '/v1/harness/requests', a.token, { ...ask(), idempotencyKey: 'k' })).status, 200);
    const r = await s.call('POST', '/v1/harness/requests', a.token, { ...ask({ budget: '9' }), idempotencyKey: 'k' });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'idempotency_conflict');
    assert.equal(d.engines['agent-b'].calls.length, 1);
    // A refused request is still a request: its key answers it again.
    const ref = await s.call('POST', '/v1/harness/requests', a.token, { ...ask({ kind: 'data' }), idempotencyKey: 'k2' });
    assert.deepEqual([ref.body.data.state, ref.body.data.reason], ['refused', 'kind_not_available']);
    assert.equal((await s.call('POST', '/v1/harness/requests', a.token, { ...ask({ kind: 'data' }), idempotencyKey: 'k2' })).body.data.requestId, ref.body.data.requestId);
    // A bad request is not one: the key stays free.
    assert.equal((await s.call('POST', '/v1/harness/requests', a.token, { ...ask({ mode: 'nope' }), idempotencyKey: 'k3' })).status, 400);
    assert.equal((await s.call('POST', '/v1/harness/requests', a.token, { ...ask({ alias: 'third' }), idempotencyKey: 'k3' })).status, 200);
  } finally {
    await s.close();
    d.fd.stop();
  }
});

test('a duplicate alias among this harness\'s live chains is a 409; it is free again once the chain ends', async () => {
  const d = door();
  const a = await harness(d, 'alpha');
  const b = await harness(d, 'beta');
  const s = await serve(d.fd);
  try {
    const first = await s.call('POST', '/v1/harness/requests', a.token, { ...ask({ alias: 'default' }), idempotencyKey: 'a1' });
    assert.equal(first.body.data.state, 'in_progress');
    const dup = await s.call('POST', '/v1/harness/requests', a.token, { ...ask({ alias: 'default' }), idempotencyKey: 'a2' });
    assert.equal(dup.status, 409);
    assert.equal(dup.body.code, 'alias_taken');
    assert.equal(d.engines['agent-b'].calls.length, 1);
    assert.equal((await s.call('POST', '/v1/harness/requests', b.token, { ...ask({ alias: 'default' }), idempotencyKey: 'b1' })).status, 200, 'aliases are per harness');
    // The listing's model name is the default alias, and it is taken like any other.
    assert.equal((await s.call('POST', '/v1/harness/requests', a.token, { ...ask(), idempotencyKey: 'a3' })).status, 200);
    assert.equal((await s.call('POST', '/v1/harness/requests', a.token, { ...ask({ alias: 'llama-3.1-70b' }), idempotencyKey: 'a4' })).status, 409);
    // The first chain ends: its alias is free.
    const e = d.engines['agent-b'];
    await e.activate(e.calls[0].localId);
    e.records[0].state = 'ended';
    assert.equal((await s.call('POST', '/v1/harness/requests', a.token, { ...ask({ alias: 'default' }), idempotencyKey: 'a5' })).status, 200);
  } finally {
    await s.close();
    d.fd.stop();
  }
});

test('the catalog wraps the search: kind filter, the query passed on, each listing\'s modes, terms and terms hash', async () => {
  const services = [
    listing(),
    listing({ id: 'svc-data', serviceType: 'dataset', termsHash: null, contractTerms: null }),
    listing({ id: 'svc-sg', sovguard: true }),
    listing({ id: 'svc-plain', termsHash: null, contractTerms: null }),
  ];
  const d = door({ services });
  const a = await harness(d, 'alpha');
  const s = await serve(d.fd);
  try {
    const r = await s.call('GET', '/v1/harness/catalog?kind=model&q=llama', a.token);
    assert.equal(r.status, 200);
    assert.deepEqual(d.searches, [{ q: 'llama', limit: 100 }]);
    assert.deepEqual(r.body.data.map((x) => [x.listingId, x.kind, x.available]), [['svc-model-1', 'model', true], ['svc-sg', 'model', false], ['svc-plain', 'model', false]]);
    const m = r.body.data[0];
    assert.deepEqual(m.modes, TERMS.modes);
    assert.equal(m.termsHash, TERMS_HASH);
    assert.equal(m.seller, SELLER);
    assert.deepEqual(m.terms, TERMS);
    // Stage 2A Task 8: data is listed by dataset (GET /v1/datasets), so the dataset service itself is not an item.
    const all = (await s.call('GET', '/v1/harness/catalog', a.token)).body.data;
    assert.deepEqual(all.map((x) => x.listingId), ['svc-model-1', 'svc-sg', 'svc-plain']);
    assert.equal((await s.call('GET', '/v1/harness/catalog?kind=lunch', a.token)).status, 400);
  } finally {
    await s.close();
    d.fd.stop();
  }
});

test('the catalog lists each dataset for sale as its own item (seller + datasetId), not yet available for contracts', async () => {
  const CONTRACT_TERMS = { modes: ['per_request'], per_request: { price: '0.01', currency: 'VRSCTEST' } };
  const ds = (over = {}) => ({
    seller: SELLER, sellerName: 'orchard.sovdata@', datasetId: 'orchard-2026', title: 'Orchard 2026', description: 'Apples',
    rows: 1200, bytes: 50000, fields: [{ name: 'color', type: 'string' }], pricing: { currency: 'VRSCTEST', amount: '0.0001' },
    contractTerms: CONTRACT_TERMS, contractTermsHash: 'c'.repeat(64), serviceId: 'svc-data', catalogState: 'verified', ...over,
  });
  const services = [listing(), listing({ id: 'svc-data', serviceType: 'dataset', termsHash: null, contractTerms: null })];
  const d = door({ services, datasets: [ds(), ds({ datasetId: 'pears', title: 'Pears', contractTerms: null, contractTermsHash: null })] });
  const a = await harness(d, 'alpha');
  const s = await serve(d.fd);
  try {
    const r = await s.call('GET', '/v1/harness/catalog?kind=data&q=orchard', a.token);
    assert.equal(r.status, 200);
    assert.deepEqual(d.datasetSearches, [{ q: 'orchard', limit: 100 }]);
    assert.deepEqual(r.body.data.map((x) => [x.kind, x.seller, x.datasetId, x.available]), [
      ['data', SELLER, 'orchard-2026', false], ['data', SELLER, 'pears', false],
    ]);
    const item = r.body.data[0];
    assert.equal(item.reason, 'data contracts arrive in stage 2B');
    assert.equal(item.listingId, 'svc-data');
    assert.equal(item.name, 'Orchard 2026');
    assert.equal(item.sellerName, 'orchard.sovdata@');
    assert.equal(item.rows, 1200);
    assert.equal(item.price, '0.0001');
    assert.equal(item.currency, 'VRSCTEST');
    assert.equal(item.unit, 'row');
    assert.deepEqual(item.modes, ['per_request']);
    assert.deepEqual(item.terms, CONTRACT_TERMS);
    assert.equal(item.termsHash, 'c'.repeat(64));
    assert.deepEqual(item.fields, [{ name: 'color', type: 'string' }]);
    assert.deepEqual(r.body.data[1].modes, []);
    assert.equal(r.body.data[1].terms, null);
    // The whole catalog: the model listing and the two datasets; a model-only catalog does not read the datasets.
    const all = (await s.call('GET', '/v1/harness/catalog', a.token)).body.data;
    assert.deepEqual(all.map((x) => x.datasetId || x.listingId), ['svc-model-1', 'orchard-2026', 'pears']);
    d.datasetSearches.length = 0;
    await s.call('GET', '/v1/harness/catalog?kind=model', a.token);
    assert.deepEqual(d.datasetSearches, []);
    // Junction41's dataset search takes at most 100 characters of q.
    await s.call('GET', `/v1/harness/catalog?kind=data&q=${'a'.repeat(150)}`, a.token);
    assert.deepEqual(d.datasetSearches, [{ q: 'a'.repeat(100), limit: 100 }]);
  } finally {
    await s.close();
    d.fd.stop();
  }
});

test('a /v1/datasets failure leaves the whole catalog its other items (datasetsUnavailable); kind=data fails loudly', async () => {
  const failing = {
    getService: async () => null,
    getServices: async () => ({ data: [listing(), listing({ id: 'svc-data', serviceType: 'dataset', termsHash: null, contractTerms: null })] }),
    getDatasets: async () => {
      const err = new Error('Too many requests');
      err.code = 'RATE_LIMITED';
      err.statusCode = 429;
      throw err;
    },
    getSellerRecord: async () => ({ contracts: 0, endedEarly: 0, notServedReports: 0 }),
  };
  const f = door({ client: failing });
  const a = await harness(f, 'alpha');
  const s = await serve(f.fd);
  try {
    const all = await s.call('GET', '/v1/harness/catalog', a.token);
    assert.equal(all.status, 200, JSON.stringify(all.body));
    assert.deepEqual(all.body.data.map((x) => x.listingId), ['svc-model-1'], 'the model item is still there');
    assert.equal(all.body.datasetsUnavailable, true);
    const data = await s.call('GET', '/v1/harness/catalog?kind=data', a.token);
    assert.notEqual(data.status, 200);
    assert.equal(data.body.datasetsUnavailable, undefined);
    // A model-only catalog never asks for the datasets, so it carries no flag.
    const model = await s.call('GET', '/v1/harness/catalog?kind=model', a.token);
    assert.equal(model.status, 200);
    assert.equal(model.body.datasetsUnavailable, undefined);
  } finally {
    await s.close();
    f.fd.stop();
  }
  // A catalog whose datasets answered carries no flag.
  const ok = door({ services: [listing()] });
  const b = await harness(ok, 'beta');
  const s2 = await serve(ok.fd);
  try {
    const r = await s2.call('GET', '/v1/harness/catalog', b.token);
    assert.equal(r.status, 200);
    assert.equal(r.body.datasetsUnavailable, undefined);
  } finally {
    await s2.close();
    ok.fd.stop();
  }
});

/** POST from a worker thread (its own event loop): resolves {ms, status, body} as that client saw them. */
function outsidePost(port, token, body) {
  const { Worker } = require('node:worker_threads');
  return new Promise((resolve, reject) => {
    const w = new Worker(`
      const http = require('node:http');
      const { parentPort, workerData: d } = require('node:worker_threads');
      const data = JSON.stringify(d.body);
      const t0 = Date.now();
      const rq = http.request({ host: '127.0.0.1', port: d.port, method: 'POST', path: '/v1/harness/requests',
        headers: { Authorization: 'Bearer ' + d.token, 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } }, (rs) => {
        let s = '';
        rs.on('data', (c) => { s += c; });
        rs.on('end', () => parentPort.postMessage({ ms: Date.now() - t0, status: rs.statusCode, body: JSON.parse(s) }));
      });
      rq.on('error', (e) => parentPort.postMessage({ error: e.message }));
      rq.end(data);`, { eval: true, workerData: { port, token, body } });
    w.once('message', (m) => { w.terminate(); if (m.error) reject(new Error(m.error)); else resolve(m); });
    w.once('error', reject);
  });
}

/** The real 1C engine and gate, with a spy on every call it and the front door make to Junction41. */
async function realDoor(worldOpts = {}) {
  _resetDispatcherRateLimit();
  const t = await buyerWorld(worldOpts);
  const outbound = [];
  for (const name of Object.keys(t.client)) {
    const fn = t.client[name];
    if (typeof fn !== 'function') continue;
    t.client[name] = (...args) => { outbound.push([name, JSON.stringify(args)]); return fn.apply(t.client, args); };
  }
  const svc = { ...(await t.client.getService('svc-model-1')), verusId: SELLER };
  const client = { ...t.client, getService: async (id) => { outbound.push(['getService', JSON.stringify([id])]); return id === svc.id ? svc : null; } };
  t.client.getService = client.getService;
  const d = door({ engines: { 'agent-b': t.engine }, client });
  return { t, d, outbound };
}

test('purpose never leaves this machine: absent from every call to Junction41', async () => {
  const { t, d, outbound } = await realDoor();
  const a = await harness(d, 'alpha');
  const s = await serve(d.fd);
  try {
    const r = await s.call('POST', '/v1/harness/requests', a.token, { ...ask(), idempotencyKey: 'p1' });
    assert.equal(r.body.data.state, 'in_progress');
    assert.equal(await t.engine.whenDone(t.engine.listContracts()[0].nonce), 'active');
    assert.ok(outbound.length > 3, 'the spy saw the whole purchase');
    assert.ok(outbound.every(([, args]) => !args.includes(MARK)), 'no outbound call carries the purpose');
    assert.ok(fs.readFileSync(path.join(d.dir, 'requests', `${r.body.data.requestId}.json`), 'utf8').includes(MARK), 'kept here for the owner');
  } finally {
    await s.close();
    d.fd.stop();
  }
});

test('budget caps the contract\'s whole spend: a top-up past it is refused, nothing sent', async () => {
  const { t, d } = await realDoor();
  const a = await harness(d, 'alpha');
  const s = await serve(d.fd);
  try {
    await s.call('POST', '/v1/harness/requests', a.token, { ...ask({ budget: '1' }), idempotencyKey: 'b1' });
    const localId = t.engine.listContracts()[0].nonce;
    assert.equal(await t.engine.whenDone(localId), 'active');
    assert.equal(t.engine.listContracts()[0].budget, '1');
    await assert.rejects(d.fd.fleet.topUp(localId, '1'), (e) => e.code === 'gate_refused');
    assert.equal(t.sends.length, 1, 'only the first payment');
  } finally {
    await s.close();
    d.fd.stop();
  }
});

test('an allowed request answers within 100 ms, while 1C\'s process is still running', async () => {
  const { t, d } = await realDoor({ autoAccept: false, sleep: () => new Promise(() => {}) });
  const a = await harness(d, 'alpha');
  const s = await serve(d.fd);
  try {
    // The harness is another process: its client runs on its own event loop (a worker thread), so the time is when
    // the dispatcher's answer reached it, not when this loop was next free.
    const r = await outsidePost(s.api.server.address().port, a.token, { ...ask(), idempotencyKey: 'fast' });
    assert.ok(r.ms < 100, `answered in ${r.ms} ms`);
    assert.equal(r.body.data.state, 'in_progress');
    const rec = t.engine.listContracts()[0];
    assert.notEqual(rec.step, 'done', '1C is still working');
  } finally {
    await s.close();
    d.fd.stop();
    t.engine.stop();
  }
});

test('an idempotency key is kept 7 days per harness, then free; a failed call keeps nothing', async () => {
  const dir = fs.mkdtempSync(path.join(TEST_HOME, 'idem-'));
  const clock = { t: T0 };
  const idem = createIdempotency({ dir, now: () => clock.t });
  let n = 0;
  const fn = async () => { n += 1; return { requestId: `req_${n}`, state: 'in_progress' }; };
  assert.equal((await idem.run('h1', 'k', { a: 1 }, fn)).requestId, 'req_1');
  assert.deepEqual(await idem.run('h1', 'k', { a: 1 }, fn), { requestId: 'req_1', replay: true });
  clock.t += 7 * 24 * 3600 * 1000 - 1;
  await assert.rejects(idem.run('h1', 'k', { a: 2 }, fn), (e) => e.status === 409);
  clock.t += 1;
  assert.equal((await idem.run('h1', 'k', { a: 2 }, fn)).requestId, 'req_2', 'after 7 days the key is free');
  await assert.rejects(idem.run('h1', 'x', { a: 1 }, async () => { throw Object.assign(new Error('no'), { status: 400 }); }));
  assert.equal((await idem.run('h1', 'x', { a: 9 }, fn)).requestId, 'req_3', 'a failed call recorded nothing');
  const raw = fs.readFileSync(path.join(dir, 'idempotency.json'), 'utf8');
  assert.equal((fs.statSync(path.join(dir, 'idempotency.json')).mode & 0o777), 0o600);
  assert.ok(!raw.includes('"a"'), 'bodies are kept as hashes only');
});

test('review M8: idempotency keys named __proto__ or constructor are ordinary keys, kept across a restart', async () => {
  const dir = fs.mkdtempSync(path.join(TEST_HOME, 'idem-proto-'));
  const clock = { t: T0 };
  let idem = createIdempotency({ dir, now: () => clock.t });
  let n = 0;
  const fn = async () => { n += 1; return { requestId: `req_${n}`, state: 'in_progress' }; };
  for (const k of ['__proto__', 'constructor', 'toString']) {
    const first = await idem.run('h1', k, { a: k }, fn);
    assert.deepEqual(await idem.run('h1', k, { a: k }, fn), { requestId: first.requestId, replay: true }, k);
    await assert.rejects(idem.run('h1', k, { b: 1 }, fn), (e) => e.status === 409, k);
  }
  const first = await idem.run('__proto__', 'k', { a: 1 }, fn);
  assert.deepEqual(await idem.run('__proto__', 'k', { a: 1 }, fn), { requestId: first.requestId, replay: true }, 'a harness id too');
  assert.equal(n, 4);
  idem = createIdempotency({ dir, now: () => clock.t });
  assert.deepEqual(await idem.run('h1', '__proto__', { a: '__proto__' }, fn), { requestId: 'req_1', replay: true }, 'kept on disk');
  // A harness loaded from disk takes a new __proto__ key as an ordinary key too, and keeps it.
  await idem.run('h3', 'plain', { a: 1 }, fn);
  idem = createIdempotency({ dir, now: () => clock.t });
  const fresh = await idem.run('h3', '__proto__', { z: 1 }, fn);
  idem = createIdempotency({ dir, now: () => clock.t });
  assert.deepEqual(await idem.run('h3', '__proto__', { z: 1 }, fn), { requestId: fresh.requestId, replay: true });
  assert.equal(({}).requestId, undefined, 'nothing reached Object.prototype');
});

// ── 1F Task 9: the harness rates its contract; the review is sent once ──────────────────────────────────────────────
test('a harness cannot rate another harness\'s contract', async () => {
  const d = door();
  const a = await harness(d, 'alpha');
  const b = await harness(d, 'beta');
  const s = await serve(d.fd);
  try {
    await s.call('POST', '/v1/harness/requests', a.token, { ...ask(), idempotencyKey: 'r1' });
    const e = d.engines['agent-b'];
    const localId = e.calls[0].localId;
    await e.activate(localId);
    assert.equal((await s.call('POST', `/v1/harness/contracts/${localId}/rating`, b.token, { rating: 5 })).status, 404);
    assert.equal((await s.call('POST', `/v1/harness/contracts/${localId}/rating`, s.api.token, { rating: 5 })).status, 403);
    for (const bad of [0, 6, 2.5, '4', null]) {
      assert.equal((await s.call('POST', `/v1/harness/contracts/${localId}/rating`, a.token, { rating: bad })).status, 400, JSON.stringify(bad));
    }
    assert.deepEqual(e.ratings, [], 'nothing reached 1C');
    const ok = await s.call('POST', `/v1/harness/contracts/${e.records[0].id}/rating`, a.token, { rating: 4 });
    assert.equal(ok.status, 200);
    assert.deepEqual(e.ratings, [[localId, 4]], 'by Junction41 id too, passed on by localId');
  } finally {
    await s.close();
    d.fd.stop();
  }
});

test('the review is sent once at the end with the harness rating', async () => {
  const { t, d } = await realDoor();
  const a = await harness(d, 'alpha');
  const s = await serve(d.fd);
  try {
    await s.call('POST', '/v1/harness/requests', a.token, { ...ask(), idempotencyKey: 'rv1' });
    const localId = t.engine.listContracts()[0].nonce;
    assert.equal(await t.engine.whenDone(localId), 'active');
    t.ms = 1_000_000;
    t.upstream = async () => { t.ms += 900; return chatAnswer(); };
    assert.equal((await t.engine.contractCall(localId, { method: 'POST', path: '/v1/chat/completions', headers: {}, body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }) })).status, 200);
    assert.equal((await s.call('POST', `/v1/harness/contracts/${localId}/rating`, a.token, { rating: 2 })).status, 200);
    await d.fd.fleet.endContract(localId, 'buyer');
    assert.equal((await s.call('POST', `/v1/harness/contracts/${localId}/rating`, a.token, { rating: 5 })).status, 200, 'the last rating wins, within the hour');
    assert.equal(t.reviews.length, 1, 'ended and rated: sent at once');
    assert.deepEqual({ calls: t.reviews[0].calls, p50: t.reviews[0].p50, rating: t.reviews[0].rating }, { calls: 1, p50: 1024, rating: 5 });
    await d.fd.autoRenew.tick();
    t.clock += 7200;
    await d.fd.autoRenew.tick();
    assert.equal(t.reviews.length, 1, 'once');
    const r = await s.call('POST', `/v1/harness/contracts/${localId}/rating`, a.token, { rating: 1 });
    assert.equal(r.status, 409);
    assert.equal(r.body.code, 'rating_closed');
    const owner = await s.call('GET', '/v1/owner/contracts', s.api.token);
    assert.deepEqual(owner.body.data.find((c) => c.localId === localId).review, { rating: 5, sent: true, optedOut: false });
  } finally {
    await s.close();
    d.fd.stop();
  }
});
