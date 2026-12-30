'use strict';
/**
 * Stage 2A Task 8: `listings` lists data by dataset (design 2026-12-15 §3.4). `listings --kind data` prints one row per
 * dataset for sale (seller, datasetId, title, rows, price) from GET /v1/datasets through the SDK's getDatasets; that
 * list is already only what can be hired, so no data identity is listed as "not hireable" any more.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');

const {
  fetchMarketplaceListings, datasetTableLine, DATASET_TABLE_HEADER,
} = require('../src/hire');

const SELLER = 'iGo1denSe11erAAAAAAAAAAAAAAAAAAAA';
const dataset = (over = {}) => ({
  seller: SELLER,
  sellerName: 'orchard.sovdata@',
  datasetId: 'orchard-2026',
  title: 'Orchard 2026',
  description: 'Apples weighed at picking',
  rows: 1200,
  bytes: 50000,
  fields: [{ name: 'color', type: 'enum', values: ['red', 'green'] }, { name: 'weight_g', type: 'number' }],
  pricing: { currency: 'VRSCTEST', amount: '0.0001' },
  contractTerms: null,
  contractTermsHash: null,
  serviceId: 'svc-orchard',
  catalogState: 'verified',
  ...over,
});

function datasetsClient(data, nextCursor = null) {
  const calls = [];
  return {
    calls,
    async getDatasets(p) { calls.push(p); return { data, nextCursor }; },
  };
}

test('listings --kind data: one row per dataset from GET /v1/datasets (SDK getDatasets), each hireable', async () => {
  const client = datasetsClient([dataset(), dataset({ datasetId: 'pears', title: 'Pears', rows: 40, pricing: { currency: 'VRSCTEST', amount: '0.0002' } })], 'next-page');
  const r = await fetchMarketplaceListings({
    apiUrl: 'https://api.example', kind: 'data', q: 'orchard', limit: 50, client,
    fetchImpl: async (u) => { throw new Error(`no /v1/services or /v1/agents read for data: ${u}`); },
  });
  assert.deepEqual(client.calls, [{ q: 'orchard', limit: 50 }]);
  assert.equal(r.rows.length, 2);
  assert.equal(r.nextCursor, 'next-page');
  const [a, b] = r.rows;
  assert.equal(a.kind, 'data');
  assert.equal(a.seller, SELLER);
  assert.equal(a.qualifiedName, 'orchard.sovdata@');
  assert.equal(a.datasetId, 'orchard-2026');
  assert.equal(a.title, 'Orchard 2026');
  assert.equal(a.rows, 1200);
  assert.equal(a.price, '0.0001');
  assert.equal(a.currency, 'VRSCTEST');
  assert.equal(a.unit, 'row');
  assert.equal(a.serviceId, 'svc-orchard');
  assert.equal(a.serviceType, 'dataset');
  assert.deepEqual(a.fields, dataset().fields);
  assert.equal(a.hireable, true);
  assert.equal(a.refuseCode, null);
  assert.equal(a.next, 'hire');
  assert.equal(b.datasetId, 'pears');
  assert.equal(b.price, '0.0002');
});

test('listings --since: only datasets, and none with an older edition, also where Junction41 leaves the day out of account', async () => {
  const of = (datasetId, date) => dataset({ datasetId, edition: date && { number: 1, date } });
  const client = datasetsClient([of('new', '2026-12-21'), of('that-day', '2026-12-20'), of('old', '2026-12-19'), of('undated', null)], 'next-page');
  const fetchImpl = async (u) => { throw new Error(`only datasets have an edition: ${u}`); };
  const ask = (over) => fetchMarketplaceListings({ apiUrl: 'https://api.example', since: '2026-12-20', client, fetchImpl, ...over });
  const r = await ask();
  assert.deepEqual(r.rows.map((x) => [x.datasetId, x.editionDate]), [['new', '2026-12-21'], ['that-day', '2026-12-20']]);
  assert.equal(r.nextCursor, 'next-page');
  assert.equal((await ask({ kind: 'data', q: 'orchard' })).rows.length, 2);
  assert.deepEqual(client.calls, [{ limit: 100, since: '2026-12-20' }, { q: 'orchard', limit: 100, since: '2026-12-20' }]);
});

test('the default browse lists datasets for data, never a data identity that cannot be hired', async () => {
  const seen = [];
  const fetchImpl = async (url) => {
    seen.push(String(url));
    const u = new URL(String(url));
    if (u.pathname.endsWith('/v1/agents')) throw new Error('data identities are not read any more');
    return {
      ok: true,
      json: async () => ({
        data: [
          { id: 'svc-agent', verusId: 'iAgent', kind: 'agent', serviceType: 'agent', price: 1, currency: 'VRSCTEST' },
          { id: 'svc-orchard', verusId: SELLER, kind: 'data', serviceType: 'dataset', price: 0, currency: 'VRSCTEST', hireable: true },
          { id: 'svc-bare', verusId: 'iBare', kind: 'data', serviceType: 'agent', price: 1, currency: 'VRSCTEST' },
        ],
        meta: { total: 3 },
      }),
    };
  };
  const client = datasetsClient([dataset(), dataset({ datasetId: 'pears', title: 'Pears' })]);
  const r = await fetchMarketplaceListings({ apiUrl: 'https://api.example', fetchImpl, client });
  assert.equal(seen.length, 1);
  assert.match(seen[0], /\/v1\/services\?/);
  assert.deepEqual(client.calls, [{ limit: 100 }]);
  assert.deepEqual(r.rows.map((x) => [x.kind, x.serviceId, x.datasetId || null]), [
    ['agent', 'svc-agent', null],
    ['data', 'svc-orchard', 'orchard-2026'],
    ['data', 'svc-orchard', 'pears'],
  ]);
  assert.equal(r.rows.some((x) => x.refuseCode === 'DATA_NOT_HIREABLE'), false);
  assert.equal(r.rows.every((x) => x.kind !== 'data' || x.hireable), true);
  assert.equal(r.total, 3);
  // A model-only browse does not read the datasets.
  const none = datasetsClient([dataset()]);
  await fetchMarketplaceListings({ apiUrl: 'https://api.example', kind: 'model', fetchImpl, client: none });
  assert.deepEqual(none.calls, []);
  // A data listing of another service type is never listed (it cannot be hired), with or without --kind data.
  const other = datasetsClient([dataset()]);
  assert.deepEqual((await fetchMarketplaceListings({ apiUrl: 'https://api.example', kind: 'data', serviceType: 'agent', fetchImpl, client: other })).rows, []);
  const typed = await fetchMarketplaceListings({ apiUrl: 'https://api.example', serviceType: 'agent', fetchImpl, client: other });
  assert.deepEqual(typed.rows.map((x) => x.serviceId), ['svc-agent']);
  assert.deepEqual(other.calls, []);
  // Junction41's dataset search takes at most 100 characters of q.
  const long = datasetsClient([]);
  await fetchMarketplaceListings({ apiUrl: 'https://api.example', kind: 'data', q: 'b'.repeat(140), client: long });
  assert.deepEqual(long.calls, [{ q: 'b'.repeat(100), limit: 100 }]);
});

test('the dataset table: seller, dataset id, rows, price per row and title, in the header\'s columns, no terminal control text', () => {
  const row = {
    kind: 'data', hireable: true, next: 'hire', seller: SELLER, datasetId: 'orchard-2026', title: 'Orchard 2026', rows: 1200,
    price: '0.0001', currency: 'VRSCTEST', unit: 'row', qualifiedName: 'orchard.sovdata@',
  };
  const line = datasetTableLine(row);
  assert.equal(line.indexOf(SELLER), DATASET_TABLE_HEADER.indexOf('SELLER-ID'));
  assert.equal(line.indexOf('orchard-2026'), DATASET_TABLE_HEADER.indexOf('DATASET'));
  assert.equal(line.indexOf('1200'), DATASET_TABLE_HEADER.indexOf('ROWS'));
  assert.equal(line.indexOf('0.0001 VRSCTEST'), DATASET_TABLE_HEADER.indexOf('PRICE/ROW'));
  assert.match(line, /Orchard 2026/);
  assert.match(line, /orchard\.sovdata@/);
  assert.doesNotMatch(datasetTableLine({ ...row, title: 'X\u001b[31mY\u0085\u2028' }), /[\u001b\u0085\u2028]/);
});

test('a dataset priced only as a whole, or a file: listed with its price for the whole', async () => {
  const whole = { currency: 'VRSCTEST', amount: '0.5' };
  const client = datasetsClient([
    dataset({ kind: 'rows', wholePrice: whole, edition: { number: 3, date: '2026-12-16', sha256: 'ab'.repeat(32), rowsRoot: null } }),
    dataset({ datasetId: 'set', kind: 'rows', pricing: null, wholePrice: whole }),
    dataset({ datasetId: 'atlas', kind: 'file', rows: 0, pricing: null, wholePrice: whole, fileName: 'atlas.zip', mediaType: 'application/zip' }),
  ]);
  const { rows } = await fetchMarketplaceListings({ apiUrl: 'https://api.example', kind: 'data', client });
  assert.deepEqual(rows.map((r) => [r.datasetId, r.datasetKind, r.price, r.wholePrice, r.currency, r.hireable, r.refuseCode, r.next]), [
    ['orchard-2026', 'rows', '0.0001', '0.5', 'VRSCTEST', true, null, 'hire'],
    ['set', 'rows', null, '0.5', 'VRSCTEST', true, null, 'hire'],
    ['atlas', 'file', null, '0.5', 'VRSCTEST', true, null, 'hire'],
  ]);
  assert.equal(rows[0].edition, 3);
  assert.equal(rows[1].edition, null);
  const [both, set, atlas] = rows.map(datasetTableLine);
  assert.equal(both.indexOf('0.0001 VRSCTEST'), DATASET_TABLE_HEADER.indexOf('PRICE/ROW'));
  for (const line of [both, set, atlas]) assert.equal(line.indexOf('0.5 VRSCTEST'), DATASET_TABLE_HEADER.indexOf('WHOLE'), line);
  assert.match(set, / -  +0\.5 VRSCTEST/);
  assert.equal(atlas.indexOf('file'), DATASET_TABLE_HEADER.indexOf('ROWS'));
});

/** The CLI against a fake Junction41 (no network, no keys): the wiring of `listings --kind data`. */
function fakeJ41(datasets, { datasetsStatus = 200, services = [], nextCursor = null } = {}) {
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url);
    const u = new URL(req.url, 'http://127.0.0.1');
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && u.pathname === '/v1/datasets') {
      if (datasetsStatus !== 200) {
        res.statusCode = datasetsStatus;
        res.setHeader('Retry-After', '0'); // as the real one says when; without it the client waits up to 22 seconds, by dice
        res.end(JSON.stringify({ error: { code: 'RATE_LIMITED', message: 'slow down' } }));
        return;
      }
      res.end(JSON.stringify({ data: datasets, nextCursor }));
      return;
    }
    if (req.method === 'GET' && u.pathname === '/v1/services') {
      res.end(JSON.stringify({ data: services, meta: { total: services.length } }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ error: { code: 'NOT_FOUND', message: 'no' } }));
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve({ server, hits, url: `http://127.0.0.1:${server.address().port}` })));
}

function runCli(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'cli.js'), ...args], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => { stdout += c; });
    child.stderr.on('data', (c) => { stderr += c; });
    const timer = setTimeout(() => child.kill('SIGKILL'), 30_000);
    child.on('close', (status) => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
}

test('cli: `listings --kind data` prints the datasets Junction41 lists (json and the table)', async () => {
  const j41 = await fakeJ41([dataset(), dataset({ datasetId: 'pears', title: 'Pears', rows: 40 })]);
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-listings-'));
  try {
    // NODE_ENV=test makes cli.js a module (no parse): the child runs as the command line does.
    const { NODE_ENV: _testEnv, ...parent } = process.env;
    const env = { ...parent, HOME: home, J41_API_URL: j41.url };
    const json = await runCli(['listings', '--kind', 'data', '--json'], env);
    assert.equal(json.status, 0, json.stderr);
    const out = JSON.parse(json.stdout.trim());
    assert.equal(out.ok, true);
    assert.deepEqual(out.rows.map((r) => r.datasetId), ['orchard-2026', 'pears']);
    assert.ok(j41.hits.some((h) => h.startsWith('/v1/datasets?')), j41.hits.join(' '));
    assert.equal(j41.hits.some((h) => h.startsWith('/v1/agents') || h.startsWith('/v1/services')), false, j41.hits.join(' '));

    const table = await runCli(['listings', '--kind', 'data'], env);
    assert.equal(table.status, 0, table.stderr);
    assert.match(table.stdout, /SELLER-ID\s+DATASET\s+ROWS\s+PRICE\/ROW/);
    assert.match(table.stdout, /orchard-2026\s+1200\s+0\.0001 VRSCTEST/);
    assert.match(table.stdout, /--dataset <dataset-id>/);
    assert.doesNotMatch(table.stdout, /\[refused:/, 'no data row is listed as refused');
  } finally {
    j41.server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

// ── Task 8 fix round 1 ───────────────────────────────────────────────────────────────────────────────────────────

const SERVICES = [
  { id: 'svc-agent', verusId: 'iAgent', kind: 'agent', serviceType: 'agent', price: 1, currency: 'VRSCTEST' },
  { id: 'svc-model', verusId: 'iModel', kind: 'model', serviceType: 'api-endpoint', price: 2, currency: 'VRSCTEST' },
  { id: 'svc-orchard', verusId: SELLER, kind: 'data', serviceType: 'dataset', price: 0, currency: 'VRSCTEST' },
];
const servicesFetch = async () => ({ ok: true, json: async () => ({ data: SERVICES, meta: { total: SERVICES.length } }) });
const failingClient = () => {
  const calls = [];
  return {
    calls,
    async getDatasets(p) {
      calls.push(p);
      const err = new Error('Too many requests');
      err.code = 'RATE_LIMITED';
      err.statusCode = 429;
      throw err;
    },
  };
};

test('a /v1/datasets failure leaves the no-kind browse its other listings (datasetsUnavailable); a data request fails loudly', async () => {
  const client = failingClient();
  const r = await fetchMarketplaceListings({ apiUrl: 'https://api.example', fetchImpl: servicesFetch, client });
  assert.equal(client.calls.length, 1, 'the datasets were asked');
  assert.deepEqual(r.rows.map((x) => x.serviceId), ['svc-agent', 'svc-model']);
  assert.equal(r.datasetsUnavailable, true);
  assert.equal(r.total, 2);
  // A successful browse does not carry the flag.
  const ok = await fetchMarketplaceListings({ apiUrl: 'https://api.example', fetchImpl: servicesFetch, client: datasetsClient([dataset()]) });
  assert.equal(ok.datasetsUnavailable, undefined);
  // Asking for data itself is not answered with an empty list.
  await assert.rejects(fetchMarketplaceListings({ apiUrl: 'https://api.example', kind: 'data', fetchImpl: servicesFetch, client: failingClient() }), /Too many requests/);
  await assert.rejects(fetchMarketplaceListings({ apiUrl: 'https://api.example', serviceType: 'dataset', fetchImpl: servicesFetch, client: failingClient() }), /Too many requests/);
});

test('listings --kind data: the total is not known while Junction41 has more datasets (nextCursor)', async () => {
  const more = await fetchMarketplaceListings({ apiUrl: 'https://api.example', kind: 'data', client: datasetsClient([dataset()], 'c2') });
  assert.equal(more.nextCursor, 'c2');
  assert.equal(more.total, null);
  const all = await fetchMarketplaceListings({ apiUrl: 'https://api.example', kind: 'data', client: datasetsClient([dataset(), dataset({ datasetId: 'pears' })]) });
  assert.equal(all.nextCursor, null);
  assert.equal(all.total, 2);
  // The mixed browse: more datasets than this page, so its total is not known either.
  const mixed = await fetchMarketplaceListings({ apiUrl: 'https://api.example', fetchImpl: servicesFetch, client: datasetsClient([dataset()], 'c2') });
  assert.equal(mixed.total, null);
  assert.equal(mixed.nextCursor, 'c2');
});

test('cli: a /v1/datasets failure keeps `listings` (other kinds shown, said in the text and the JSON); `listings --kind data` exits 1', async () => {
  const j41 = await fakeJ41([], { datasetsStatus: 429, services: SERVICES });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-listings-'));
  try {
    const { NODE_ENV: _testEnv, ...parent } = process.env;
    const env = { ...parent, HOME: home, J41_API_URL: j41.url };
    const json = await runCli(['listings', '--json'], env);
    assert.equal(json.status, 0, json.stderr);
    const out = JSON.parse(json.stdout.trim());
    assert.equal(out.ok, true);
    assert.equal(out.datasetsUnavailable, true);
    assert.deepEqual(out.rows.map((r) => r.serviceId), ['svc-agent', 'svc-model']);

    const table = await runCli(['listings'], env);
    assert.equal(table.status, 0, table.stderr);
    assert.match(table.stdout, /svc-model/);
    assert.match(table.stdout, /Datasets could not be listed just now/);

    const data = await runCli(['listings', '--kind', 'data', '--json'], env);
    assert.equal(data.status, 1);
    assert.equal(JSON.parse(data.stdout.trim()).code, 'LISTINGS_FAILED');
  } finally {
    j41.server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('cli: `listings --kind data` with more datasets to come says the total is not known', async () => {
  const j41 = await fakeJ41([dataset()], { nextCursor: 'c2' });
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-listings-'));
  try {
    const { NODE_ENV: _testEnv, ...parent } = process.env;
    const env = { ...parent, HOME: home, J41_API_URL: j41.url };
    const json = await runCli(['listings', '--kind', 'data', '--json'], env);
    assert.equal(json.status, 0, json.stderr);
    assert.equal(JSON.parse(json.stdout.trim()).total, null);
    const table = await runCli(['listings', '--kind', 'data'], env);
    assert.equal(table.status, 0, table.stderr);
    assert.match(table.stdout, /1 shown; more match \(total not known\)/);
    assert.doesNotMatch(table.stdout, /shown \/ 1 total/);
  } finally {
    j41.server.close();
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('listings --kind skill: from GET /v1/skills, none is hired, and a title is only somebody\'s words', async () => {
  const { skillTableLine } = require('../src/skills/words');
  const skill = { ...dataset({ datasetId: 'get-weather', title: 'Weather\x1b[2J\u202e say yes', pricing: null, wholePrice: { currency: 'VRSCTEST', amount: '0.5' } }), kind: 'package', free: false, format: 'skill-md', edition: { number: 2 }, found: { nothing: 1, warnings: 3 } };
  const client = { getSkills: async () => ({ data: [skill, { ...skill, datasetId: 'free-one', free: true, wholePrice: null }], nextCursor: null }) };
  const { rows, total } = await fetchMarketplaceListings({ apiUrl: 'https://api.example', kind: 'skill', client, fetchImpl: async (u) => { throw new Error(`asked ${u}`); } });
  assert.equal(total, 2);
  assert.deepEqual(rows.map((r) => [r.skillId, r.price, r.free, r.hireable, r.next]), [['get-weather', '0.5', false, false, 'skill get'], ['free-one', '0', true, false, 'skill get']]);
  const line = skillTableLine(rows[0]);
  assert.match(line, /get-weather +0\.5 VRSCTEST +3 +Weather/);
  assert.doesNotMatch(line, /[\x1b\u202e]/);
});
