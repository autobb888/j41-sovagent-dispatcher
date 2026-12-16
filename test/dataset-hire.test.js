'use strict';
/**
 * Stage 2A Task 8: the buyer names a dataset (design 2026-12-15 §3.4).
 *  - `hire … --dataset <id> [--where field:op:value]… [--q text]` builds v2 terms from the seller's dataset record
 *    (its declared field types), checked by the same rules as Junction41 (checkV2Terms), hashed into DataFilter;
 *  - no auto-pick when a seller has several datasets; one `default` dataset keeps the legacy hire unchanged;
 *  - the quote, the open and the paid pages use /j41/datasets/<i-address>/<id> (the legacy path for `default`);
 *  - a busy door's Retry-After is honoured with a bounded retry.
 * Every Junction41 and door call here is a fake: nothing is signed or posted against a live network.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const goldens = require('./fixtures/dataset-terms-goldens-before-sales.json');
const {
  parseWhereFlags, planDatasetHire, checkDatasetHirePrice, createDatasetHire, termsUseFlagsMessage,
} = require('../src/dataset-hire');
const { fetchDatasetQuote, datasetQuoteUrl, fetchHonouringRetryAfter } = require('../src/dataset-quote');
const { fetchDatasetPage, datasetPathOfJob } = require('../src/dataset-fetch');

const SELLER = 'iGo1denSe11erAAAAAAAAAAAAAAAAAAAA';
const ORIGIN = 'https://seller.example';
const FIELDS = goldens.records['orchard-2026'].fields;

const record = (over = {}) => ({
  seller: SELLER,
  sellerName: 'orchard.sovdata@',
  datasetId: 'orchard-2026',
  title: 'Orchard 2026',
  description: 'Apples weighed at picking',
  rows: 1200,
  bytes: 50000,
  fields: FIELDS,
  pricing: { currency: 'VRSCTEST', amount: '0.0001' },
  contractTerms: null,
  contractTermsHash: null,
  serviceId: 'svc-orchard',
  catalogState: 'verified',
  ...over,
});
const DEFAULT = record({ datasetId: 'default', title: 'Orchard apples', fields: [], serviceId: 'svc-default', catalogState: 'legacy' });

function fakeClient(datasets, { state = 'verified', nextCursor = null } = {}) {
  const calls = [];
  return {
    calls,
    async getDatasets(p) {
      calls.push(['getDatasets', p]);
      return { data: datasets, nextCursor, sellerCatalogState: state };
    },
    async getDataset(seller, id) {
      calls.push(['getDataset', seller, id]);
      const d = datasets.find((x) => x.datasetId === id);
      if (!d) throw Object.assign(new Error('No such dataset for sale'), { code: 'DATASET_NOT_FOUND', statusCode: 404 });
      return d;
    },
  };
}

// ── --where field:op:value ─────────────────────────────────────────────────────

test('--where splits on the first two colons only: a value may hold colons', () => {
  const fields = [{ name: 'variety', type: 'string' }, { name: 'note', type: 'string' }];
  const r = parseWhereFlags(['variety:eq:a:b:c', 'note:contains::x:'], fields);
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(r.where, [
    { field: 'variety', op: 'eq', value: 'a:b:c' },
    { field: 'note', op: 'contains', value: ':x:' },
  ]);
});

test('--where on a number field parses a number; non-finite and non-numbers are refused', () => {
  const ok = parseWhereFlags(['weight_g:gte:150', 'weight_g:lte:220.5', 'weight_g:gte:-3', 'weight_g:eq:1e2'], FIELDS);
  assert.equal(ok.ok, true, ok.message);
  assert.deepEqual(ok.where.map((c) => c.value), [150, 220.5, -3, 100]);
  assert.equal(typeof ok.where[0].value, 'number');
  for (const bad of ['weight_g:gte:abc', 'weight_g:gte:', 'weight_g:gte:NaN', 'weight_g:gte:Infinity', 'weight_g:gte:1e999', 'weight_g:gte:0x10', 'weight_g:gte: 5', 'weight_g:in:1,,2']) {
    const r = parseWhereFlags([bad], FIELDS);
    assert.equal(r.ok, false, bad);
    assert.equal(r.code, 'VALIDATION_ERROR', bad);
  }
});

test('--where: in values are comma-separated and typed per field; a boolean takes true or false only', () => {
  const r = parseWhereFlags(['color:in:red,green', 'weight_g:in:150,151.5', 'organic:eq:true', 'organic:in:false'], FIELDS);
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(r.where, [
    { field: 'color', op: 'in', value: ['red', 'green'] },
    { field: 'weight_g', op: 'in', value: [150, 151.5] },
    { field: 'organic', op: 'eq', value: true },
    { field: 'organic', op: 'in', value: [false] },
  ]);
  for (const bad of ['organic:eq:yes', 'organic:eq:TRUE', 'organic:eq:1']) {
    assert.equal(parseWhereFlags([bad], FIELDS).code, 'VALIDATION_ERROR', bad);
  }
});

test('--where: an undeclared field, a missing op or value, or an unknown op is refused', () => {
  for (const bad of ['nope:eq:x', 'color', 'color:eq', 'color:like:red', ':eq:red']) {
    const r = parseWhereFlags([bad], FIELDS);
    assert.equal(r.ok, false, bad);
    assert.equal(r.code, 'VALIDATION_ERROR', bad);
  }
  assert.match(parseWhereFlags(['nope:eq:x'], FIELDS).message, /color.*variety.*weight_g.*organic/s);
});

// ── choosing the dataset ───────────────────────────────────────────────────────

test('hire names the dataset in its terms: the record\'s field types, the backend\'s canonical bytes, DataFilter in the signed line', async () => {
  const client = fakeClient([record(), DEFAULT]);
  const plan = await planDatasetHire({ client, seller: SELLER, dataset: 'orchard-2026', where: ['color:eq:red'] });
  assert.equal(plan.ok, true, plan.message);
  assert.deepEqual(client.calls, [['getDataset', SELLER, 'orchard-2026']]);
  assert.equal(plan.version, 2);
  assert.equal(plan.datasetId, 'orchard-2026');
  assert.equal(plan.record.serviceId, 'svc-orchard');
  const golden = goldens.hireLines.find((c) => c.datasetTerms.v === 2);
  assert.deepEqual(plan.built.posted, golden.datasetTerms);
  assert.equal(plan.built.hash, golden.termsHash);

  // The signed line: the platform's line plus DataFilter, byte for byte the golden.
  const p = golden.params;
  const base = golden.line.replace(`DataFilter:${golden.termsHash}|`, '');
  const posted = [];
  const signed = [];
  const agent = {
    defaultCurrency: 'VRSCTEST',
    client: {
      async getJobRequestMessage(q) {
        assert.equal(q.timestamp, p.timestamp);
        assert.equal(q.sellerVerusId, p.sellerVerusId);
        assert.equal(Object.prototype.hasOwnProperty.call(q, 'datasetTerms'), false, 'the filter never rides the GET');
        return { message: base };
      },
      async createJob(body) { posted.push(body); return { id: 'job-1', status: 'requested' }; },
    },
  };
  const job = await createDatasetHire({
    agent, wif: 'wif', network: 'verustest', sellerVerusId: p.sellerVerusId, description: p.description,
    amount: p.amount, currency: p.currency, serviceId: plan.record.serviceId, terms: plan.terms,
    now: () => p.timestamp * 1000,
    sign: (wif, message, network) => { signed.push({ wif, message, network }); return 'sig'; },
  });
  assert.equal(job.id, 'job-1');
  assert.equal(signed.length, 1);
  assert.equal(signed[0].message, golden.line);
  assert.equal(posted.length, 1);
  assert.deepEqual(posted[0].datasetTerms, golden.datasetTerms);
  assert.equal(posted[0].serviceId, 'svc-orchard');
  assert.equal(posted[0].signature, 'sig');
  assert.equal(posted[0].timestamp, p.timestamp);
});

test('the record\'s field types build the values: 150 is a number, true a boolean, q rides as q', async () => {
  const client = fakeClient([record()]);
  const plan = await planDatasetHire({
    client, seller: SELLER, dataset: 'orchard-2026',
    where: ['color:in:red,green', 'weight_g:gte:150', 'weight_g:lte:220.5', 'organic:eq:true', 'variety:contains:crisp'], q: 'ripe firm',
  });
  assert.equal(plan.ok, true, plan.message);
  const golden = goldens.v2.find((c) => c.name === 'every operator and type, with q');
  assert.equal(plan.built.canonical, golden.canonical);
  assert.equal(plan.built.hash, golden.hash);
});

test('a seller with two datasets needs --dataset (no auto-pick), and is told which', async () => {
  const client = fakeClient([record(), DEFAULT]);
  const plan = await planDatasetHire({ client, seller: SELLER, color: 'red' });
  assert.equal(plan.ok, false);
  assert.equal(plan.code, 'DATASET_REQUIRED');
  assert.match(plan.message, /orchard-2026/);
  assert.match(plan.message, /default/);
  assert.match(plan.message, /--dataset/);
  assert.deepEqual(client.calls, [['getDatasets', { seller: SELLER, limit: 100 }]]);
  // More than one page is several too.
  const paged = await planDatasetHire({ client: fakeClient([DEFAULT], { nextCursor: 'abc' }), seller: SELLER, color: 'red' });
  assert.equal(paged.code, 'DATASET_REQUIRED');
});

test('a seller whose one dataset is a catalog dataset still needs --dataset, and is told its name', async () => {
  const plan = await planDatasetHire({ client: fakeClient([record()]), seller: SELLER, where: ['color:eq:red'] });
  assert.equal(plan.ok, false);
  assert.equal(plan.code, 'DATASET_REQUIRED');
  assert.match(plan.message, /--dataset orchard-2026/);
});

test('legacy hire unchanged: one `default` dataset, no --dataset, the v1 bytes, the legacy quote path naming the seller', async () => {
  const client = fakeClient([DEFAULT]);
  const plan = await planDatasetHire({ client, seller: SELLER, color: 'red' });
  assert.equal(plan.ok, true, plan.message);
  assert.equal(plan.version, 1);
  assert.equal(plan.datasetId, 'default');
  assert.equal(plan.named, false);
  assert.match(plan.note, /default/);
  const golden = goldens.hireLines.find((c) => !('v' in c.datasetTerms));
  assert.deepEqual(plan.built.posted, golden.datasetTerms);
  assert.equal(plan.built.hash, golden.termsHash);
  assert.equal(plan.built.canonical, goldens.v1[0].canonical);
  // --dataset default is the same hire.
  const named = await planDatasetHire({ client: fakeClient([DEFAULT, record()]), seller: SELLER, dataset: 'default', color: 'red' });
  assert.equal(named.ok, true, named.message);
  assert.equal(named.built.hash, golden.termsHash);
  // The legacy quote: today's params, then seller= last.
  assert.equal(
    datasetQuoteUrl(ORIGIN, SELLER, 'default', plan.terms),
    `${ORIGIN}/j41/datasets/orchard-apples.json?quote=1&color=red&seller=${SELLER}`,
  );
  const seen = [];
  const q = await fetchDatasetQuote({
    origin: ORIGIN, seller: SELLER, datasetId: 'default', terms: plan.terms,
    fetchImpl: async (url) => { seen.push(String(url)); return { ok: true, status: 200, json: async () => ({ quote: true, matchCount: 2, unitPrice: '0.00010000', amount: '0.00020000' }) }; },
  });
  assert.equal(q.ok, true, q.message);
  assert.deepEqual(seen, [`${ORIGIN}/j41/datasets/orchard-apples.json?quote=1&color=red&seller=${SELLER}`]);
});

test('the legacy flags are for `default` only; --where is for a catalog dataset only', async () => {
  const catalog = await planDatasetHire({ client: fakeClient([record()]), seller: SELLER, dataset: 'orchard-2026', color: 'red' });
  assert.equal(catalog.code, 'VALIDATION_ERROR');
  assert.match(catalog.message, /--where/);
  const legacy = await planDatasetHire({ client: fakeClient([DEFAULT]), seller: SELLER, dataset: 'default', where: ['color:eq:red'] });
  assert.equal(legacy.code, 'VALIDATION_ERROR');
  assert.match(legacy.message, /--color/);
});

test('the CLI refuses locally what Junction41 refuses, with its codes', async () => {
  const c = () => fakeClient([record(), DEFAULT]);
  // The legacy dataset is sold by a filter, never whole.
  assert.equal((await planDatasetHire({ client: c(), seller: SELLER, dataset: 'default' })).code, 'DATASET_TERMS_REQUIRED');
  // A catalog dataset may be pulled whole.
  const whole = await planDatasetHire({ client: c(), seller: SELLER, dataset: 'orchard-2026' });
  assert.equal(whole.ok, true, whole.message);
  assert.equal(whole.built.canonical, goldens.v2.find((x) => x.name.startsWith('a catalog dataset with no filter')).canonical);
  // Nine conditions, an op that does not fit, an enum value not declared, a bad question: VALIDATION_ERROR.
  const nine = Array.from({ length: 9 }, () => 'weight_g:gte:1');
  for (const where of [nine, ['variety:gte:5'], ['color:contains:re'], ['color:eq:purple']]) {
    const r = await planDatasetHire({ client: c(), seller: SELLER, dataset: 'orchard-2026', where });
    assert.equal(r.code, 'VALIDATION_ERROR', JSON.stringify(where));
  }
  assert.equal((await planDatasetHire({ client: c(), seller: SELLER, dataset: 'orchard-2026', q: 'Bad\u2028q' })).code, 'VALIDATION_ERROR');
  assert.equal((await planDatasetHire({ client: c(), seller: SELLER, dataset: 'orchard-2026', where: ['variety:eq:a\u0085b'] })).code, 'VALIDATION_ERROR');
  // A dataset id that is not one, a dataset the seller does not sell, a seller with none for sale.
  assert.equal((await planDatasetHire({ client: c(), seller: SELLER, dataset: 'Bad_ID' })).code, 'VALIDATION_ERROR');
  assert.equal((await planDatasetHire({ client: c(), seller: SELLER, dataset: 'pears' })).code, 'DATASET_NOT_FOUND');
  const none = await planDatasetHire({ client: fakeClient([], { state: 'unreachable' }), seller: SELLER, color: 'red' });
  assert.equal(none.code, 'DATASET_NOT_AVAILABLE');
  assert.match(none.message, /unreachable/);
});

test('a catalog dataset is priced by itself: its currency, at least its per-row price; the description carries no filter', async () => {
  const plan = await planDatasetHire({ client: fakeClient([record()]), seller: SELLER, dataset: 'orchard-2026', where: ['variety:eq:honeycrisp'] });
  assert.equal(plan.ok, true, plan.message);
  const ok = checkDatasetHirePrice({ plan, amount: '0.0003', currency: 'VRSCTEST', description: 'Dataset hire' });
  assert.equal(ok.ok, true, ok.message);
  assert.equal(checkDatasetHirePrice({ plan, amount: '0.0003', currency: 'vrsctest', description: 'Dataset hire' }).ok, true);
  assert.equal(checkDatasetHirePrice({ plan, amount: '0.0003', currency: 'tBTC.vETH', description: 'x' }).code, 'CURRENCY_NOT_ACCEPTED');
  const priced = planDatasetHire({ client: fakeClient([record({ pricing: { currency: 'VRSCTEST', amount: '0.001' } })]), seller: SELLER, dataset: 'orchard-2026' });
  assert.equal(checkDatasetHirePrice({ plan: await priced, amount: '0.0009', currency: 'VRSCTEST', description: 'x' }).code, 'AMOUNT_BELOW_SERVICE_PRICE');
  assert.equal(checkDatasetHirePrice({ plan, amount: '0.0003', currency: 'VRSCTEST', description: 'variety=honeycrisp please' }).code, 'TERMS_IN_DESCRIPTION');
  assert.equal(checkDatasetHirePrice({ plan, amount: '0.0003', currency: 'VRSCTEST', description: 'honeycrisp' }).code, 'TERMS_IN_DESCRIPTION');
  // Priced only as a whole: there is no price per row to hire at, whatever the amount and the currency.
  const whole = await planDatasetHire({ client: fakeClient([record({ pricing: null, wholePrice: { currency: 'VRSCTEST', amount: '0.5' } })]), seller: SELLER, dataset: 'orchard-2026' });
  const r = checkDatasetHirePrice({ plan: whole, amount: '0.5', currency: 'VRSCTEST', description: 'x' });
  assert.equal(r.code, 'DATASET_UNIT_PRICE');
  assert.match(r.message, /orchard-2026.*no price per row/);
  assert.doesNotMatch(r.message, /undefined|null/);
  assert.equal(checkDatasetHirePrice({ plan, amount: '0.0003', currency: 'VRSCTEST', description: `x ${plan.built.hash}` }).code, 'TERMS_IN_DESCRIPTION');
  // `default` keeps today's checks (the listing's), none of these.
  const legacy = await planDatasetHire({ client: fakeClient([DEFAULT]), seller: SELLER, color: 'red' });
  assert.equal(checkDatasetHirePrice({ plan: legacy, amount: '0.0002', currency: 'tBTC.vETH', description: 'Dataset hire' }).ok, true);
});

// ── the quote ──────────────────────────────────────────────────────────────────

const v2Quote = (over = {}) => ({ quote: true, dataset: 'orchard-2026', unit: 'row', unitPrice: '0.00010000', currency: 'VRSCTEST', matchCount: 3, units: 3, amount: '0.00030000', ...over });
const reply = (status, body, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (k) => (Object.prototype.hasOwnProperty.call(headers, k.toLowerCase()) ? headers[k.toLowerCase()] : null) },
  json: async () => body,
});

test('the v2 quote asks the per-identity door path, its terms the base64url of the canonical bytes', async () => {
  const golden = goldens.v2[0];
  const seen = [];
  const q = await fetchDatasetQuote({
    origin: `${ORIGIN}/`, seller: SELLER, datasetId: 'orchard-2026', terms: { canonical: golden.canonical },
    expect: { unitPrice: '0.0001', currency: 'VRSCTEST' },
    fetchImpl: async (url) => { seen.push(String(url)); return reply(200, v2Quote()); },
  });
  assert.equal(q.ok, true, q.message);
  assert.equal(q.quote.amount, '0.00030000');
  assert.equal(seen.length, 1);
  const u = new URL(seen[0]);
  assert.equal(`${u.origin}${u.pathname}`, `${ORIGIN}/j41/datasets/${SELLER}/orchard-2026`);
  assert.deepEqual([...u.searchParams.keys()], ['quote', 'terms']);
  assert.equal(u.searchParams.get('quote'), '1');
  assert.match(u.searchParams.get('terms'), /^[A-Za-z0-9_-]+$/);
  assert.equal(Buffer.from(u.searchParams.get('terms'), 'base64url').toString('utf8'), golden.canonical);
  assert.equal(seen[0], datasetQuoteUrl(ORIGIN, SELLER, 'orchard-2026', { canonical: golden.canonical }));
});

test('a v2 quote is refused when it is not this dataset\'s, not Junction41\'s price or currency, or holds rows', async () => {
  const ask = (body, expect = { unitPrice: '0.0001', currency: 'VRSCTEST' }) => fetchDatasetQuote({
    origin: ORIGIN, seller: SELLER, datasetId: 'orchard-2026', terms: { canonical: goldens.v2[0].canonical }, expect,
    fetchImpl: async () => reply(200, body),
  });
  assert.equal((await ask(v2Quote())).ok, true);
  assert.equal((await ask(v2Quote({ dataset: 'pears' }))).code, 'DATASET_QUOTE');
  assert.equal((await ask(v2Quote({ currency: 'tBTC.vETH' }))).code, 'DATASET_QUOTE');
  assert.equal((await ask(v2Quote({ unitPrice: '0.00020000', amount: '0.00060000' }))).code, 'DATASET_QUOTE');
  assert.equal((await ask(v2Quote({ items: [{ color: 'red' }] }))).code, 'DATASET_QUOTE');
  assert.equal((await ask(v2Quote({ amount: '0.00010000' }))).code, 'DATASET_QUOTE');
  // A v2 quote with no seller i-address has no door path to ask.
  const noSeller = await fetchDatasetQuote({ origin: ORIGIN, seller: 'orchard.sovdata@', datasetId: 'orchard-2026', terms: { canonical: '{}' }, fetchImpl: async () => { throw new Error('no fetch'); } });
  assert.equal(noSeller.ok, false);
});

test('a door that does not serve the seller is DATASET_SELLER_UNKNOWN; a currency refusal keeps its code', async () => {
  const unknown = await fetchDatasetQuote({
    origin: ORIGIN, seller: SELLER, datasetId: 'default', terms: { color: 'red' },
    fetchImpl: async () => reply(404, { error: 'DATASET_SELLER_UNKNOWN', message: 'No data agent of this door has that i-address.' }),
  });
  assert.equal(unknown.ok, false);
  assert.equal(unknown.code, 'DATASET_SELLER_UNKNOWN');
  assert.match(unknown.message, /i-address/);
});

test('a busy or rate-limited door is asked again after its Retry-After, a bounded number of times, never in a tight loop', async () => {
  const run = async (status, headers, okAfter = Infinity) => {
    let calls = 0;
    const sleeps = [];
    const r = await fetchDatasetQuote({
      origin: ORIGIN, seller: SELLER, datasetId: 'orchard-2026', terms: { canonical: goldens.v2[0].canonical },
      sleep: async (ms) => { sleeps.push(ms); },
      fetchImpl: async () => {
        calls += 1;
        if (calls > 10) throw new Error('unbounded retry');
        if (calls > okAfter) return reply(200, v2Quote());
        return reply(status, { error: status === 503 ? 'DATASET_BUSY' : 'DATASET_RATE_LIMITED', message: 'Try again shortly.' }, headers);
      },
    });
    return { r, calls, sleeps };
  };
  const recovered = await run(503, { 'retry-after': '5' }, 1);
  assert.equal(recovered.r.ok, true, recovered.r.message);
  assert.equal(recovered.calls, 2);
  assert.deepEqual(recovered.sleeps, [5000]);

  const busy = await run(503, { 'retry-after': '2' });
  assert.equal(busy.r.ok, false);
  assert.equal(busy.r.code, 'DATASET_BUSY');
  assert.equal(busy.calls, 3, 'three asks in all');
  assert.deepEqual(busy.sleeps, [2000, 2000]);
  assert.equal(busy.r.retryAfter, 2);

  const limited = await run(429, { 'retry-after': '0' });
  assert.equal(limited.r.code, 'DATASET_RATE_LIMITED');
  assert.deepEqual(limited.sleeps, [1000, 1000], 'a zero Retry-After still waits a second');

  const long = await run(429, { 'retry-after': '60' });
  assert.equal(long.calls, 1, 'a wait past the bound is not taken: the caller is told to come back');
  assert.deepEqual(long.sleeps, []);
  assert.equal(long.r.code, 'DATASET_RATE_LIMITED');
  assert.match(long.r.message, /60 s/);

  const none = await run(503, {});
  assert.equal(none.calls, 1, 'no Retry-After: not asked again');
  assert.deepEqual(none.sleeps, []);
});

test('a retried answer\'s body is released before the wait (a web stream is cancelled, else read); the last answer is the caller\'s', async () => {
  const events = [];
  let n = 0;
  const answer = (status, headers, kind) => {
    n += 1;
    const id = n;
    const res = { ...reply(status, { error: 'DATASET_BUSY' }, headers) };
    if (kind === 'stream') res.body = { cancel: async () => { events.push(`cancel ${id}`); } };
    else res.arrayBuffer = async () => { events.push(`read ${id}`); return new ArrayBuffer(0); };
    return res;
  };
  const answers = [answer(503, { 'retry-after': '1' }, 'stream'), answer(503, { 'retry-after': '1' }, 'plain'), answer(503, { 'retry-after': '1' }, 'stream')];
  const out = await fetchHonouringRetryAfter(async () => { const r = answers.shift(); events.push(`ask ${3 - answers.length}`); return r; }, 'http://door/x', undefined, {
    sleep: async (ms) => { events.push(`sleep ${ms}`); },
  });
  assert.deepEqual(events, ['ask 1', 'cancel 1', 'sleep 1000', 'ask 2', 'read 2', 'sleep 1000', 'ask 3']);
  assert.equal(out.res.status, 503, 'the last answer is returned with its body unread');
  assert.equal(out.retryAfter, 1);
  // A body that fails to release does not stop the retry.
  const broken = [
    { ...reply(503, {}, { 'retry-after': '1' }), body: { cancel: async () => { throw new Error('gone'); } } },
    reply(200, { ok: true }),
  ];
  const again = await fetchHonouringRetryAfter(async () => broken.shift(), 'http://door/x', undefined, { sleep: async () => {} });
  assert.equal(again.res.status, 200);
});

test('a busy answer that is not JSON keeps its wait in the refusal', async () => {
  const notJson = (status, headers) => ({ ...reply(status, null, headers), json: async () => { throw new SyntaxError('Unexpected token <'); } });
  const r = await fetchDatasetQuote({
    origin: ORIGIN, seller: SELLER, datasetId: 'orchard-2026', terms: { canonical: goldens.v2[0].canonical },
    sleep: async () => {},
    fetchImpl: async () => notJson(503, { 'retry-after': '60' }),
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'DATASET_QUOTE_UNAVAILABLE');
  assert.equal(r.retryAfter, 60);
  assert.match(r.message, /503/);
  assert.match(r.message, /60 s/);
  // A 200 that is not JSON is still a plain refusal, with no wait.
  const plain = await fetchDatasetQuote({
    origin: ORIGIN, seller: SELLER, datasetId: 'orchard-2026', terms: { canonical: goldens.v2[0].canonical },
    fetchImpl: async () => notJson(200, {}),
  });
  assert.equal(plain.code, 'DATASET_QUOTE_UNAVAILABLE');
  assert.equal(plain.retryAfter, undefined);
});

test('DATASET_TERMS_USE_FLAGS names the flags of the dataset being hired: --where/--q for a catalog one, the legacy flags for `default`', () => {
  const v2 = termsUseFlagsMessage({ version: 2, datasetId: 'orchard-2026' });
  assert.match(v2, /--where field:op:value/);
  assert.match(v2, /--q/);
  assert.match(v2, /orchard-2026/);
  assert.doesNotMatch(v2, /--color|--kind|--taste/);
  // The legacy message, unchanged.
  const legacy = 'Put color, kind, taste, and q on --color/--kind/--taste/--q. --description is only a label.';
  assert.equal(termsUseFlagsMessage({ version: 1, datasetId: 'default' }), legacy);
  assert.equal(termsUseFlagsMessage(null), legacy);
});

// ── the paid pages ─────────────────────────────────────────────────────────────

const KEYS = { wif: 'wif', identity: 'buyer@', address: 'R1', iAddress: 'iBuyer' };

function door(routes) {
  const seen = [];
  const fetchImpl = async (url, opts = {}) => {
    seen.push({ url: String(url), opts });
    const hit = routes.find((r) => String(url).includes(r.match));
    if (!hit) throw new Error(`unexpected ${url}`);
    const next = Array.isArray(hit.replies) ? hit.replies.shift() : hit.reply;
    return next;
  };
  return { seen, fetchImpl };
}

test('a named dataset\'s paid pages come from /j41/datasets/<i-address>/<id>; count is rows served, paidRows rows bought', async () => {
  const d = door([
    { match: '/j41/datasets/open', reply: reply(200, { token: 'bearer-1' }) },
    { match: `/j41/datasets/${SELLER}/orchard-2026`, reply: reply(200, { dataset: 'orchard-2026', count: 250, items: [{ color: 'red' }], offset: 100, nextOffset: 200, truncated: true, unit: 'row', unitPrice: '0.00010000', currency: 'VRSCTEST', units: 250, amount: '0.02500000', paidRows: 300 }) },
  ]);
  const page = await fetchDatasetPage({
    origin: ORIGIN, jobId: 'job-1', keys: KEYS, network: 'verustest', offset: 100, fetchImpl: d.fetchImpl,
    signMessage: () => 'sig', seller: SELLER, datasetId: 'orchard-2026',
  });
  assert.equal(page.ok, true, page.message);
  assert.equal(d.seen[1].url, `${ORIGIN}/j41/datasets/${SELLER}/orchard-2026?offset=100`);
  assert.equal(d.seen[1].opts.headers.Authorization, 'Bearer bearer-1');
  assert.equal(page.count, 250);
  assert.equal(page.paidRows, 300);
  assert.equal(page.dataset, 'orchard-2026');
  assert.equal(page.nextOffset, 200);
});

test('the `default` dataset\'s paid pages stay on the legacy path', async () => {
  const d = door([
    { match: '/j41/datasets/open', reply: reply(200, { token: 'bearer-1' }) },
    { match: '/j41/datasets/orchard-apples.json', reply: reply(200, { items: [{ color: 'red' }], count: 1, units: 1, unitPrice: '0.0001', amount: '0.0001', offset: 0, nextOffset: null }) },
  ]);
  for (const datasetId of [undefined, 'default']) {
    d.seen.length = 0;
    const page = await fetchDatasetPage({ origin: ORIGIN, jobId: 'job-1', keys: KEYS, network: 'verustest', fetchImpl: d.fetchImpl, signMessage: () => 'sig', seller: SELLER, datasetId });
    assert.equal(page.ok, true, page.message);
    assert.equal(d.seen[1].url, `${ORIGIN}/j41/datasets/orchard-apples.json`);
  }
});

test('paid-page refusals keep their code: 409 currency, 402 nothing bought; a busy door is asked again after Retry-After', async () => {
  const ask = async (replies, sleeps = []) => {
    const d = door([
      { match: '/j41/datasets/open', reply: reply(200, { token: 'bearer-1' }) },
      { match: `/j41/datasets/${SELLER}/orchard-2026`, replies },
    ]);
    const page = await fetchDatasetPage({
      origin: ORIGIN, jobId: 'job-1', keys: KEYS, network: 'verustest', fetchImpl: d.fetchImpl, signMessage: () => 'sig',
      seller: SELLER, datasetId: 'orchard-2026', sleep: async (ms) => { sleeps.push(ms); },
    });
    return { page, d };
  };
  const cur = await ask([reply(409, { error: 'DATASET_CURRENCY_MISMATCH', message: 'This dataset is priced in VRSCTEST; the job is in tBTC.vETH. No rows are returned.' })]);
  assert.equal(cur.page.ok, false);
  assert.equal(cur.page.code, 'DATASET_CURRENCY_MISMATCH');
  const short = await ask([reply(402, { error: 'PAYMENT_SHORT', message: 'The payment does not cover one row, so no rows are returned.', unitPrice: '0.00010000', units: 0, amount: '0.00000000' })]);
  assert.equal(short.page.code, 'PAYMENT_SHORT');
  assert.equal(short.page.unitPrice, '0.00010000');
  const sleeps = [];
  const busy = await ask([
    reply(503, { error: 'DATASET_BUSY', message: 'busy' }, { 'retry-after': '5' }),
    reply(200, { dataset: 'orchard-2026', count: 1, items: [{ color: 'red' }], offset: 0, nextOffset: null, units: 1, amount: '0.0001', unitPrice: '0.0001', paidRows: 1 }),
  ], sleeps);
  assert.equal(busy.page.ok, true, busy.page.message);
  assert.deepEqual(sleeps, [5000]);
  assert.equal(busy.d.seen.filter((s) => s.url.includes('/j41/datasets/open')).length, 1, 'the open is not repeated');
});

test('a job names its dataset path: v2 terms of a catalog dataset → its i-address path; v1 and v2 `default` → legacy', () => {
  assert.deepEqual(
    datasetPathOfJob({ sellerVerusId: SELLER, datasetTerms: { v: 2, termsVersion: 2, datasetId: 'orchard-2026', where: [], canonical: '{}', hash: 'h' } }),
    { seller: SELLER, datasetId: 'orchard-2026' },
  );
  assert.deepEqual(datasetPathOfJob({ sellerVerusId: SELLER, datasetTerms: { v: 1, color: 'red', canonical: '{}', hash: 'h' } }), { seller: SELLER, datasetId: 'default' });
  assert.deepEqual(datasetPathOfJob({ sellerVerusId: SELLER, datasetTerms: { v: 2, termsVersion: 2, datasetId: 'default', where: [], q: 'ripe' } }), { seller: SELLER, datasetId: 'default' });
  assert.deepEqual(datasetPathOfJob({ sellerVerusId: SELLER }), { seller: SELLER, datasetId: 'default' });
});

// ── the CLI wiring (the action itself needs a signed-in buyer; these pin that it calls the tested parts) ──────

const CLI = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8');
const between = (from, to) => {
  const a = CLI.indexOf(from);
  assert.ok(a > -1, from);
  const b = CLI.indexOf(to, a);
  assert.ok(b > a, to);
  return CLI.slice(a, b);
};

test('cli hire: --dataset and repeatable --where; the dataset is planned before the gate, priced, quoted at its own path', () => {
  const hire = between(".command('hire <buyer-agent-id> <seller>')", ".command('buyers')");
  assert.match(hire, /\.option\('--dataset <id>'/);
  assert.match(hire, /\.option\('--where <field:op:value>',[^\n]*\(value, acc\) => \{ acc\.push\(value\); return acc; \}, \[\]\)/);
  const plan = hire.indexOf('planDatasetHire(');
  const gate = hire.indexOf('assertHireAllowed(');
  const price = hire.indexOf('checkDatasetHirePrice(');
  const quote = hire.indexOf('fetchDatasetQuote(');
  const create = hire.indexOf('createDatasetHire(');
  assert.ok(plan > -1 && plan < gate, 'the dataset is chosen before the hire gate');
  assert.ok(price > gate && price < quote, 'the dataset price is checked before the quote');
  assert.ok(quote < create, 'the quote is read before the hire is signed');
  assert.match(hire.slice(quote, quote + 400), /seller: datasetPlan\.record\.seller/);
  assert.match(hire.slice(quote, quote + 400), /datasetId: datasetPlan\.datasetId/);
  assert.match(hire.slice(create, create + 600), /terms: datasetPlan\.terms/);
  assert.match(hire.slice(create, create + 600), /serviceId: options\.service/);
  assert.doesNotMatch(hire, /pickDatasetService/, 'no auto-pick of a single dataset service');
});

test('cli data-open and artifacts open the job\'s own dataset path', () => {
  for (const [from, to] of [
    [".command('data-open <buyer-agent-id> <job-id>')", ".command('artifacts <buyer-agent-id> <job-id>')"],
    [".command('artifacts <buyer-agent-id> <job-id>')", ".command('access <buyer-agent-id> <seller>')"],
  ]) {
    const src = between(from, to);
    assert.match(src, /datasetPathOfJob\(job\)/, from);
    assert.match(src, /\.\.\.datasetPathOfJob\(job\)/, from);
  }
});

// ── final fix wave (I-1 b, d): every page with one bearer; at most 20,000 rows a hire, refused before signing ──

const { fetchAllDatasetPages } = require('../src/dataset-fetch');
const { MAX_DATASET_ROWS_PER_HIRE, assertDatasetHireAmount } = require('../src/dataset-price');

const pageReply = (offset, n, total, extra = {}) => reply(200, {
  dataset: 'orchard-2026', count: total, units: total, unitPrice: '0.00010000', currency: 'VRSCTEST', paidRows: total,
  amount: '0.02500000', offset, nextOffset: offset + n < total ? offset + n : null, truncated: offset + n < total,
  items: Array.from({ length: n }, (_, i) => ({ id: offset + i })), ...extra,
});

test('I-1(b): fetchAllDatasetPages opens once and reads every page with that bearer, honouring Retry-After', async () => {
  const sleeps = [];
  const d = door([
    { match: '/j41/datasets/open', reply: reply(200, { token: 'bearer-1' }) },
    { match: `/j41/datasets/${SELLER}/orchard-2026`, replies: [
      pageReply(0, 100, 250),
      reply(503, { error: 'DATASET_BUSY', message: 'busy' }, { 'retry-after': '5' }),
      pageReply(100, 100, 250),
      pageReply(200, 50, 250),
    ] },
  ]);
  const all = await fetchAllDatasetPages({
    origin: ORIGIN, jobId: 'job-1', keys: KEYS, network: 'verustest', fetchImpl: d.fetchImpl, signMessage: () => 'sig',
    seller: SELLER, datasetId: 'orchard-2026', sleep: async (ms) => { sleeps.push(ms); },
  });
  assert.equal(all.ok, true, all.message);
  assert.deepEqual(all.items.map((r) => r.id), Array.from({ length: 250 }, (_, i) => i));
  assert.deepEqual([all.count, all.units, all.paidRows, all.offset, all.nextOffset, all.pages], [250, 250, 250, 0, null, 3]);
  assert.deepEqual(sleeps, [5000]);
  assert.equal(d.seen.filter((s) => s.url.includes('/j41/datasets/open')).length, 1, 'one open');
  const pages = d.seen.filter((s) => !s.url.includes('/open'));
  assert.deepEqual(pages.map((s) => s.url.replace(ORIGIN, '')), [
    `/j41/datasets/${SELLER}/orchard-2026`,
    `/j41/datasets/${SELLER}/orchard-2026?offset=100`,
    `/j41/datasets/${SELLER}/orchard-2026?offset=100`,
    `/j41/datasets/${SELLER}/orchard-2026?offset=200`,
  ]);
  assert.ok(pages.every((s) => s.opts.headers.Authorization === 'Bearer bearer-1'), 'the one bearer');
});

test('I-1(b): a page that fails stops the pull with its code and the rows fetched so far are not returned as complete', async () => {
  const d = door([
    { match: '/j41/datasets/open', reply: reply(200, { token: 'bearer-1' }) },
    { match: `/j41/datasets/${SELLER}/orchard-2026`, replies: [pageReply(0, 100, 250), reply(402, { error: 'PAYMENT_SHORT', message: 'short' })] },
  ]);
  const all = await fetchAllDatasetPages({ origin: ORIGIN, jobId: 'job-1', keys: KEYS, network: 'verustest', fetchImpl: d.fetchImpl, signMessage: () => 'sig', seller: SELLER, datasetId: 'orchard-2026', sleep: async () => {} });
  assert.equal(all.ok, false);
  assert.equal(all.code, 'PAYMENT_SHORT');
  assert.equal(all.items, undefined);
  assert.equal(all.fetched, 100);
  assert.equal(all.nextOffset, 100);
  assert.match(all.message, /100 row/);
  // A door whose next offset does not move forward is not followed round and round.
  const loop = door([
    { match: '/j41/datasets/open', reply: reply(200, { token: 'bearer-1' }) },
    { match: `/j41/datasets/${SELLER}/orchard-2026?offset=100`, reply: pageReply(100, 100, 250, { nextOffset: 100 }) },
    { match: `/j41/datasets/${SELLER}/orchard-2026`, reply: pageReply(0, 100, 250) },
  ]);
  const stuck = await fetchAllDatasetPages({ origin: ORIGIN, jobId: 'job-1', keys: KEYS, network: 'verustest', fetchImpl: loop.fetchImpl, signMessage: () => 'sig', seller: SELLER, datasetId: 'orchard-2026', sleep: async () => {} });
  assert.equal(stuck.ok, false);
  assert.equal(stuck.code, 'DATA_ROWS_DENIED');
  assert.equal(loop.seen.length, 3, 'the open and two pages, then it stops');
  // A refused open is the open's refusal, with no page read.
  const shut = door([{ match: '/j41/datasets/open', reply: reply(403, { error: 'DATA_OPEN_STALE', message: 'clock' }) }]);
  const refused = await fetchAllDatasetPages({ origin: ORIGIN, jobId: 'job-1', keys: KEYS, network: 'verustest', fetchImpl: shut.fetchImpl, signMessage: () => 'sig', seller: SELLER, datasetId: 'orchard-2026' });
  assert.equal(refused.code, 'DATA_OPEN_STALE');
  assert.equal(shut.seen.length, 1);
});

test('I-1(d): a catalog hire buying more than 20,000 rows is refused before signing; so is a quote of more', async () => {
  assert.equal(MAX_DATASET_ROWS_PER_HIRE, 20000);
  const plan = await planDatasetHire({ client: fakeClient([record()]), seller: SELLER, dataset: 'orchard-2026', where: ['variety:eq:honeycrisp'] });
  assert.equal(plan.ok, true, plan.message);
  // 0.0001 a row: 2 buys 20,000 (allowed), 2.0001 buys 20,001.
  assert.equal(checkDatasetHirePrice({ plan, amount: '2', currency: 'VRSCTEST', description: 'Dataset hire' }).ok, true);
  const big = checkDatasetHirePrice({ plan, amount: '2.0001', currency: 'VRSCTEST', description: 'Dataset hire' });
  assert.equal(big.code, 'DATASET_HIRE_TOO_LARGE');
  assert.match(big.message, /the same one buys the same rows/, 'every hire starts at the first matching row');
  assert.match(big.message, /20,000/);
  // `default` keeps the listing's 10x ceiling (Junction41's), not this bound.
  const legacy = await planDatasetHire({ client: fakeClient([DEFAULT]), seller: SELLER, color: 'red' });
  assert.equal(checkDatasetHirePrice({ plan: legacy, amount: '5', currency: 'VRSCTEST', description: 'Dataset hire' }).ok, true);
  // The quote: more than 20,000 rows is no price to sign, with the bound named; the legacy quote passes no bound.
  const q = v2Quote({ matchCount: 20001, units: 20001, amount: '2.00010000', amountSats: 200010000, unitPriceSats: 10000 });
  const refused = assertDatasetHireAmount({ amount: '2.0001', quote: { ok: true, ...q }, maxUnits: MAX_DATASET_ROWS_PER_HIRE });
  assert.equal(refused.code, 'DATASET_QUOTE_TOO_LARGE');
  assert.match(refused.message, /20,000/);
  assert.equal(assertDatasetHireAmount({ amount: '2.0001', quote: { ok: true, ...q } }).ok, true);
  const at = v2Quote({ matchCount: 20000, units: 20000, amount: '2.00000000', amountSats: 200000000, unitPriceSats: 10000 });
  assert.equal(assertDatasetHireAmount({ amount: '2', quote: { ok: true, ...at }, maxUnits: MAX_DATASET_ROWS_PER_HIRE }).ok, true);
});

test('I-1(b, d) cli wiring: artifacts and data-open --all pull every page; hire bounds a catalog quote before signing', () => {
  const dataOpen = between(".command('data-open <buyer-agent-id> <job-id>')", ".command('artifacts <buyer-agent-id> <job-id>')");
  assert.match(dataOpen, /\.option\('--all'/);
  assert.match(dataOpen, /options\.all \? fetchAllDatasetPages\(/);
  const artifacts = between(".command('artifacts <buyer-agent-id> <job-id>')", ".command('access <buyer-agent-id> <seller>')");
  assert.match(artifacts, /await fetchAllDatasetPages\(\{/);
  assert.doesNotMatch(artifacts, /fetchDatasetPage\(/, 'artifacts writes every page, never one');
  const hire = between(".command('hire <buyer-agent-id> <seller>')", ".command('buyers')");
  const bound = hire.indexOf('maxUnits: v2 ? MAX_DATASET_ROWS_PER_HIRE : undefined');
  assert.ok(bound > -1, 'the catalog quote is bounded');
  assert.ok(bound < hire.indexOf('createDatasetHire('), 'before the hire is signed');
});
