'use strict';
/**
 * The buyer names a dataset (design 2026-12-15 §3.4).
 *  - `hire … --dataset <id>` makes a question of --where, --q, --sort, --limit or --whole, by the fields that the
 *    dataset declares and the rules that Junction41 has too. What becomes of it: dataset-sale-buyer.test.js;
 *  - nothing is picked when no dataset is named, and `default`, whose order Junction41 could read, can't be ordered any more;
 *  - the open and the paid pages of a hire of `default` from before use the path of then;
 *  - a busy door's Retry-After is honoured with a bounded retry.
 * Every Junction41 and door call here is a fake: nothing is signed or posted against a live network.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const goldens = require('./fixtures/dataset-terms-goldens.json');
const { parseWhereFlags, planDatasetHire } = require('../src/dataset-hire');
const { fetchHonouringRetryAfter } = require('../src/dataset-quote');
const { fetchDatasetPage } = require('../src/dataset-fetch');
const { keyOf } = require('./helpers/key-of');
const { goldenWif } = require('./helpers/signing-goldens');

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

test('--new-since asks for what was seen from the first second of that day on, beside the other conditions', async () => {
  const seen = { name: 'observed_at', type: 'number' };
  const ask = (over, fields = [...FIELDS, seen]) => planDatasetHire({ client: fakeClient([record({ fields })]), seller: SELLER, dataset: 'orchard-2026', ...over });
  const plan = await ask({ newSince: '2026-12-20', where: ['color:eq:red'] });
  assert.equal(plan.ok, true, plan.message);
  assert.deepEqual(plan.question, { buy: 'rows', where: [{ field: 'color', op: 'eq', value: 'red' }, { field: 'observed_at', op: 'gte', value: 1797724800 }] });
  assert.match(plan.notes.join(' '), /New since 2026-12-20/);
  assert.deepEqual((await ask({ newSince: '2026-12-20' })).question.where.length, 1);
  const no = async (over, fields, words) => {
    const r = await ask(over, fields);
    assert.deepEqual([r.ok, r.code], [false, 'VALIDATION_ERROR']);
    assert.match(r.message, words);
  };
  for (const bad of ['20 December', '2026-02-30', '']) await no({ newSince: bad }, undefined, /write a day/);
  await no({ newSince: '2026-12-20' }, FIELDS, /This one doesn't/);
  await no({ newSince: '2026-12-20', whole: true }, undefined, /./);
  // An edition with an observed_at of text is bought like any other.
  const text = [...FIELDS, { name: 'observed_at', type: 'string' }];
  await no({ newSince: '2026-12-20' }, text, /This one doesn't/);
  const old = await ask({ where: ['observed_at:contains:2026-12'] }, text);
  assert.deepEqual(old.question, { buy: 'rows', where: [{ field: 'observed_at', op: 'contains', value: '2026-12' }] });
  assert.equal((await ask({ whole: true }, text)).ok, true);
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

test('the flags make a question, typed by the fields of the dataset that Junction41 lists', async () => {
  const client = fakeClient([record(), DEFAULT]);
  const ask = (flags) => planDatasetHire({ client, seller: SELLER, dataset: 'orchard-2026', ...flags });
  const plan = await ask({ where: ['color:eq:red'] });
  assert.equal(plan.ok, true, plan.message);
  assert.deepEqual(client.calls, [['getDatasets', { seller: SELLER, limit: 100 }]], 'the seller\'s whole list is asked for, and not this one');
  assert.deepEqual([plan.datasetId, plan.record.serviceId, plan.notes], ['orchard-2026', 'svc-orchard', []]);
  assert.deepEqual(plan.question, { buy: 'rows', where: [{ field: 'color', op: 'eq', value: 'red' }] });
  const all = await ask({
    where: ['color:in:red,green', 'weight_g:gte:150', 'weight_g:lte:220.5', 'organic:eq:true', 'variety:contains:crisp'], q: 'ripe firm', sort: 'weight_g:desc', limit: '25',
  });
  assert.deepEqual(all.question, {
    buy: 'rows',
    where: [
      { field: 'color', op: 'in', value: ['red', 'green'] }, { field: 'weight_g', op: 'gte', value: 150 }, { field: 'weight_g', op: 'lte', value: 220.5 },
      { field: 'organic', op: 'eq', value: true }, { field: 'variety', op: 'contains', value: 'crisp' },
    ],
    q: 'ripe firm', sort: { field: 'weight_g', dir: 'desc' }, limit: 25,
  });
  assert.deepEqual((await ask({ whole: true })).question, { buy: 'whole' });
  // All rows, one by one, at the price for a row: that isn't the whole.
  assert.deepEqual((await ask({})).question, { buy: 'rows', where: [] });
  // A field's name may have a colon of its own.
  const odd = fakeClient([record({ fields: [{ name: 'a:b', type: 'number' }] })]);
  assert.deepEqual((await planDatasetHire({ client: odd, seller: SELLER, dataset: 'orchard-2026', sort: 'a:b:asc' })).question.sort, { field: 'a:b', dir: 'asc' });
});

test('what can\'t be asked is refused with what is wrong', async () => {
  for (const [flags, words] of [
    [{ whole: true, where: ['color:eq:red'] }, /where is not allowed when buying the whole/], [{ whole: true, q: 'x' }, /q is not allowed/],
    [{ whole: true, sort: 'color:asc' }, /sort is not allowed/], [{ whole: true, limit: '5' }, /limit is not allowed/],
    [{ sort: 'color' }, /--sort color: write field:asc or field:desc/], [{ sort: 'color:up' }, /write field:asc or field:desc/], [{ sort: 'nope:asc' }, /not a field/], [{ sort: 'organic:asc' }, /boolean/],
    [{ q: '' }, /--q is empty/], [{ q: ' ' }, /q is not a valid question/],
    [{ limit: '0' }, /limit must be a whole number/], [{ limit: '2.5' }, /limit/], [{ limit: 'x' }, /limit/], [{ limit: '' }, /limit/], [{ limit: '20001' }, /limit/],
  ]) {
    const r = await planDatasetHire({ client: fakeClient([record()]), seller: SELLER, dataset: 'orchard-2026', ...flags });
    assert.deepEqual([r.ok, r.code], [false, 'VALIDATION_ERROR'], JSON.stringify(flags));
    assert.match(r.message, words);
  }
  // The names of the fields are the seller's text.
  const evil = fakeClient([record({ fields: [{ name: 'a\u001b[2J\u202eb', type: 'number' }] })]);
  const r = await planDatasetHire({ client: evil, seller: SELLER, dataset: 'orchard-2026', where: ['c:eq:1'] });
  assert.match(r.message, /Its fields: a\?\[2J\?b \(number\)/);
});

test('a dataset of another seller is not the one that was asked for', async () => {
  const other = 'iSomebodyE1seAAAAAAAAAAAAAAAAAAAA';
  for (const [seller, of] of [[SELLER, other], [SELLER, undefined], ['orchard.sovdata@', 'orchard.sovdata@'], ['../../evil', '../../evil']]) {
    const plan = await planDatasetHire({ client: fakeClient([record({ seller: of })]), seller, dataset: 'orchard-2026' });
    assert.deepEqual([plan.ok, plan.code], [false, 'SELLER_DIFFERS'], `${seller} ${of}`);
  }
});

test('a seller with two datasets needs --dataset (no auto-pick), and is told which', async () => {
  const client = fakeClient([record(), DEFAULT]);
  const plan = await planDatasetHire({ client, seller: SELLER });
  assert.equal(plan.ok, false);
  assert.equal(plan.code, 'DATASET_REQUIRED');
  assert.match(plan.message, /orchard-2026/);
  assert.match(plan.message, /default/);
  assert.match(plan.message, /--dataset/);
  assert.deepEqual(client.calls, [['getDatasets', { seller: SELLER, limit: 100 }]]);
});

test('a seller whose one dataset is a catalog dataset still needs --dataset, and is told its name', async () => {
  const plan = await planDatasetHire({ client: fakeClient([record()]), seller: SELLER, where: ['color:eq:red'] });
  assert.equal(plan.ok, false);
  assert.equal(plan.code, 'DATASET_REQUIRED');
  assert.match(plan.message, /--dataset orchard-2026/);
});

test('`default` can\'t be ordered any more, whichever way it is named, and nothing is ordered in its place', async () => {
  for (const flags of [{ color: 'red' }, { dataset: 'default', color: 'red' }, { dataset: 'default' }, { dataset: 'default', where: ['color:eq:red'] }, { dataset: 'default', whole: true }, {}]) {
    const plan = await planDatasetHire({ client: fakeClient([DEFAULT]), seller: SELLER, ...flags });
    assert.deepEqual([plan.ok, plan.code], [false, 'DATASET_OLD_FORM'], JSON.stringify(flags));
    assert.match(plan.message, /could be read by Junction41\. Every order is sealed now, so nothing was ordered/);
  }
  const catalog = await planDatasetHire({ client: fakeClient([record()]), seller: SELLER, dataset: 'orchard-2026', color: 'red' });
  assert.equal(catalog.code, 'VALIDATION_ERROR');
  assert.match(catalog.message, /takes --where/);
});

test('a dataset on a later page is found, and every page is asked for whichever it is', async () => {
  const list = Array.from({ length: 5 }, (_, i) => record({ datasetId: `d-${i}` }));
  for (const wanted of ['d-0', 'd-4']) {
    const asked = [];
    const client = { getDatasets: async ({ cursor = 0, seller }) => { asked.push([seller, cursor]); return { data: list.slice(cursor, cursor + 2), nextCursor: cursor + 2 < 5 ? cursor + 2 : null }; } };
    assert.equal((await planDatasetHire({ client, seller: SELLER, dataset: wanted, whole: true })).record.datasetId, wanted);
    assert.deepEqual(asked, [[SELLER, 0], [SELLER, 2], [SELLER, 4]]);
  }
});

test('the CLI refuses locally what Junction41 refuses, with its codes', async () => {
  const c = () => fakeClient([record(), DEFAULT]);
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
  const none = await planDatasetHire({ client: fakeClient([], { state: 'unreachable' }), seller: SELLER });
  assert.equal(none.code, 'DATASET_NOT_AVAILABLE');
  assert.match(none.message, /unreachable/);
});

// ── a door that is busy ─────────────────────────────────────────────────────────

const reply = (status, body, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (k) => (Object.prototype.hasOwnProperty.call(headers, k.toLowerCase()) ? headers[k.toLowerCase()] : null) },
  json: async () => body,
});

test('a busy or rate-limited door is asked again after its Retry-After, a bounded number of times, never in a tight loop', async () => {
  const run = async (status, headers, okAfter = Infinity) => {
    let calls = 0;
    const sleeps = [];
    const r = await fetchHonouringRetryAfter(async () => {
      calls += 1;
      if (calls > 10) throw new Error('unbounded retry');
      return calls > okAfter ? reply(200, {}) : reply(status, {}, headers);
    }, `${ORIGIN}/x`, undefined, { sleep: async (ms) => { sleeps.push(ms); } });
    return { r, calls, sleeps };
  };
  const recovered = await run(503, { 'retry-after': '5' }, 1);
  assert.equal(recovered.r.res.status, 200);
  assert.equal(recovered.calls, 2);
  assert.deepEqual(recovered.sleeps, [5000]);

  const busy = await run(503, { 'retry-after': '2' });
  assert.equal(busy.r.res.status, 503);
  assert.equal(busy.calls, 3, 'three asks in all');
  assert.deepEqual(busy.sleeps, [2000, 2000]);
  assert.equal(busy.r.retryAfter, 2);

  const limited = await run(429, { 'retry-after': '0' });
  assert.equal(limited.r.res.status, 429);
  assert.deepEqual(limited.sleeps, [1000, 1000], 'a zero Retry-After still waits a second');

  const long = await run(429, { 'retry-after': '60' });
  assert.equal(long.calls, 1, 'a wait past the bound is not taken: the caller is told to come back');
  assert.deepEqual(long.sleeps, []);
  assert.equal(long.r.retryAfter, 60);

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

// ── the paid pages ─────────────────────────────────────────────────────────────

const KEYS = { identity: 'buyer@', address: 'R1', iAddress: 'iBuyer' };
const KEY = keyOf({ wif: goldenWif() });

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

test('the `default` dataset\'s paid pages stay on the legacy path', async () => {
  const d = door([
    { match: '/j41/datasets/open', reply: reply(200, { token: 'bearer-1' }) },
    { match: '/j41/datasets/orchard-apples.json', reply: reply(200, { items: [{ color: 'red' }], count: 1, units: 1, unitPrice: '0.0001', amount: '0.0001', offset: 0, nextOffset: null }) },
  ]);
  for (const [offset, query] of [[undefined, ''], [100, '?offset=100']]) {
    d.seen.length = 0;
    const page = await fetchDatasetPage({ origin: ORIGIN, jobId: 'job-1', keys: KEYS, key: KEY, fetchImpl: d.fetchImpl, offset });
    assert.equal(page.ok, true, page.message);
    assert.equal(d.seen[1].url, `${ORIGIN}/j41/datasets/orchard-apples.json${query}`);
    assert.equal(d.seen[1].opts.headers.Authorization, 'Bearer bearer-1');
  }
});

test('paid-page refusals keep their code: 402 nothing bought; a busy door is asked again after Retry-After', async () => {
  const ask = async (replies, sleeps = []) => {
    const d = door([
      { match: '/j41/datasets/open', reply: reply(200, { token: 'bearer-1' }) },
      { match: `/j41/datasets/orchard-apples.json`, replies },
    ]);
    const page = await fetchDatasetPage({
      origin: ORIGIN, jobId: 'job-1', keys: KEYS, key: KEY, fetchImpl: d.fetchImpl,
      sleep: async (ms) => { sleeps.push(ms); },
    });
    return { page, d };
  };
  const short = await ask([reply(402, { error: 'PAYMENT_SHORT', message: 'The payment does not cover one row, so no rows are returned.', unitPrice: '0.00010000', units: 0, amount: '0.00000000' })]);
  assert.equal(short.page.code, 'PAYMENT_SHORT');
  assert.equal(short.page.unitPrice, '0.00010000');
  const sleeps = [];
  const busy = await ask([
    reply(503, { error: 'DATASET_BUSY', message: 'busy' }, { 'retry-after': '5' }),
    reply(200, { count: 1, items: [{ color: 'red' }], offset: 0, nextOffset: null, units: 1, amount: '0.0001', unitPrice: '0.0001' }),
  ], sleeps);
  assert.equal(busy.page.ok, true, busy.page.message);
  assert.deepEqual(sleeps, [5000]);
  assert.equal(busy.d.seen.filter((s) => s.url.includes('/j41/datasets/open')).length, 1, 'the open is not repeated');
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

test('cli hire: --dataset and repeatable --where; the dataset is planned before the gate, and data goes no other way than sealed', () => {
  const hire = between(".command('hire <buyer-agent-id> <seller>')", ".command('buyers')") + fs.readFileSync(path.join(__dirname, '../src/buy/hire-run.js'), 'utf8');
  assert.match(hire, /\.option\('--dataset <id>'/);
  assert.match(hire, /\.option\('--where <field:op:value>',[^\n]*\(value, acc\) => \{ acc\.push\(value\); return acc; \}, \[\]\)/);
  const plan = hire.indexOf('planDatasetHire(');
  assert.ok(plan > -1 && plan < hire.indexOf('assertHireAllowed('), 'the dataset is chosen before the hire gate');
  assert.match(hire, /buyData\(\{\s*client: agent\.client, sealed: tools\.sealedBuyerOf\(/);
  assert.doesNotMatch(hire, /pickDatasetService|createDatasetHire/);
});

// ── final fix wave (I-1 b): every page with one bearer ──

const { fetchAllDatasetPages } = require('../src/dataset-fetch');

const pageReply = (offset, n, total, extra = {}) => reply(200, {
  count: total, units: total, unitPrice: '0.00010000',
  amount: '0.02500000', offset, nextOffset: offset + n < total ? offset + n : null, truncated: offset + n < total,
  items: Array.from({ length: n }, (_, i) => ({ id: offset + i })), ...extra,
});

test('I-1(b): fetchAllDatasetPages opens once and reads every page with that bearer, honouring Retry-After', async () => {
  const sleeps = [];
  const d = door([
    { match: '/j41/datasets/open', reply: reply(200, { token: 'bearer-1' }) },
    { match: `/j41/datasets/orchard-apples.json`, replies: [
      pageReply(0, 100, 250),
      reply(503, { error: 'DATASET_BUSY', message: 'busy' }, { 'retry-after': '5' }),
      pageReply(100, 100, 250),
      pageReply(200, 50, 250),
    ] },
  ]);
  const all = await fetchAllDatasetPages({
    origin: ORIGIN, jobId: 'job-1', keys: KEYS, key: KEY, fetchImpl: d.fetchImpl,
    sleep: async (ms) => { sleeps.push(ms); },
  });
  assert.equal(all.ok, true, all.message);
  assert.deepEqual(all.items.map((r) => r.id), Array.from({ length: 250 }, (_, i) => i));
  assert.deepEqual([all.count, all.units, all.offset, all.nextOffset, all.pages], [250, 250, 0, null, 3]);
  assert.deepEqual(sleeps, [5000]);
  assert.equal(d.seen.filter((s) => s.url.includes('/j41/datasets/open')).length, 1, 'one open');
  const pages = d.seen.filter((s) => !s.url.includes('/open'));
  assert.deepEqual(pages.map((s) => s.url.replace(ORIGIN, '')), [
    `/j41/datasets/orchard-apples.json`,
    `/j41/datasets/orchard-apples.json?offset=100`,
    `/j41/datasets/orchard-apples.json?offset=100`,
    `/j41/datasets/orchard-apples.json?offset=200`,
  ]);
  assert.ok(pages.every((s) => s.opts.headers.Authorization === 'Bearer bearer-1'), 'the one bearer');
});

test('I-1(b): a page that fails stops the pull with its code and the rows fetched so far are not returned as complete', async () => {
  const d = door([
    { match: '/j41/datasets/open', reply: reply(200, { token: 'bearer-1' }) },
    { match: `/j41/datasets/orchard-apples.json`, replies: [pageReply(0, 100, 250), reply(402, { error: 'PAYMENT_SHORT', message: 'short' })] },
  ]);
  const all = await fetchAllDatasetPages({ origin: ORIGIN, jobId: 'job-1', keys: KEYS, key: KEY, fetchImpl: d.fetchImpl, sleep: async () => {} });
  assert.equal(all.ok, false);
  assert.equal(all.code, 'PAYMENT_SHORT');
  assert.equal(all.items, undefined);
  assert.equal(all.fetched, 100);
  assert.equal(all.nextOffset, 100);
  assert.match(all.message, /100 row/);
  // A door whose next offset does not move forward is not followed round and round.
  const loop = door([
    { match: '/j41/datasets/open', reply: reply(200, { token: 'bearer-1' }) },
    { match: `/j41/datasets/orchard-apples.json?offset=100`, reply: pageReply(100, 100, 250, { nextOffset: 100 }) },
    { match: `/j41/datasets/orchard-apples.json`, reply: pageReply(0, 100, 250) },
  ]);
  const stuck = await fetchAllDatasetPages({ origin: ORIGIN, jobId: 'job-1', keys: KEYS, key: KEY, fetchImpl: loop.fetchImpl, sleep: async () => {} });
  assert.equal(stuck.ok, false);
  assert.equal(stuck.code, 'DATA_ROWS_DENIED');
  assert.equal(loop.seen.length, 3, 'the open and two pages, then it stops');
  // A refused open is the open's refusal, with no page read.
  const shut = door([{ match: '/j41/datasets/open', reply: reply(403, { error: 'DATA_OPEN_STALE', message: 'clock' }) }]);
  const refused = await fetchAllDatasetPages({ origin: ORIGIN, jobId: 'job-1', keys: KEYS, key: KEY, fetchImpl: shut.fetchImpl });
  assert.equal(refused.code, 'DATA_OPEN_STALE');
  assert.equal(shut.seen.length, 1);
});

test('I-1(b) cli wiring: artifacts and data-open --all pull every page', () => {
  const dataOpen = between(".command('data-open <buyer-agent-id> <job-id>')", ".command('artifacts <buyer-agent-id> <job-id>')");
  assert.match(dataOpen, /\.option\('--all'/);
  assert.match(dataOpen, /options\.all \? fetchAllDatasetPages\(/);
  const artifacts = fs.readFileSync(path.join(__dirname, '../src/buy/files-run.js'), 'utf8');
  assert.match(artifacts, /await fetchAllDatasetPages\(\{/);
  assert.doesNotMatch(artifacts, /fetchDatasetPage\(/, 'artifacts writes every page, never one');
});
