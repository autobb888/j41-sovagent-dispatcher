'use strict';
// Stage 2B Task 3: the seller answers sealed queries on a data contract (design 2026-12-15 §3.4, plan 2B Global
// constraints "A query, exact", "Units", "resultHash", "Repeats"; Review focus 3, 4 and 5).
//
// The sealed request is POST /data/query with {"where":[…], "q": text, "offset": n}; the dataset is the contract's.
// The answer is {"rows":[…], "total": n, "nextOffset": n | null}: at most 100 rows and 1 MB. An answered query (status
// below 400) is one unit: unitsIn 1, unitsOut 0, one unitPrice; anything else is not charged. Every data receipt
// carries resultHash, the sha256 of the exact answer bytes, last, after prev.
// cli.js resolves the dispatcher's folder from the home directory when it loads: sandbox it first.
const TEST_HOME = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'j41-data-serve-'));
process.env.HOME = TEST_HOME;
require('node:os').homedir = () => TEST_HOME;
const test = require('node:test');
const assert = require('node:assert/strict');
require('./helpers/all-contract-modes'); // these contracts are metered
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { keyOf } = require('./helpers/key-of');
const { createServeEngine } = require('../src/access-contract-serve');
const { createDataHandler, agentDatasets, sellsDataByContract, unservableReason, MAX_QUERY_ROWS, MAX_ANSWER_BYTES, QUERY_BODY_MAX } = require('../src/contract-data-handler');
const { createScanGate } = require('../src/dataset-door');
const { buildEdition } = require('../src/dataset-editions');
const { sealFrame, openFrame, ReplayWindow, deriveDirectionKeys } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/index.js');
const { encodeFrame, decodeFrame } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/wire.js');
const { keyConfirm } = require('@junction41/sovagent-sdk/dist/contracts/keys.js');
const { world, SELLER, DATASET } = require('./helpers/seller-world');

const TX = 'cc'.repeat(32);
const hex = (b) => Buffer.from(b).toString('hex');
const sha256hex = (b) => crypto.createHash('sha256').update(Buffer.from(b)).digest('hex');
const FIELDS = [{ name: 'id', type: 'number' }, { name: 'color', type: 'string' }, { name: 'name', type: 'string' }];
const row = (i) => ({ id: i, color: 'red', name: `apple ${i}` });
const RED = { where: [{ field: 'color', op: 'eq', value: 'red' }], q: '', offset: 0 };
const MODEL_RECEIPT_KEYS = ['unitsIn', 'unitsOut', 'price', 'cumUnits', 'cumPrice', 'balance', 'calls', 'prev'];
const DATA_RECEIPT_KEYS = [...MODEL_RECEIPT_KEYS, 'resultHash'];

function fakeRes() {
  const r = { status: null, headers: null, text: '', headersSent: false, writableEnded: false, destroyed: false };
  r.writeHead = (s, h) => { r.status = s; r.headers = h; r.headersSent = true; return r; };
  r.write = (c) => { r.text += String(c); return true; };
  r.end = (c) => { if (c) r.text += String(c); r.writableEnded = true; };
  return r;
}

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'data-serve-')); }

/** Rows as a copy of an edition has them, one a line. A row that is a text is written as it is. */
const lines = (rows) => rows.map((r) => `${typeof r === 'string' ? r : JSON.stringify(r)}\n`).join('');
function writeRows(rows) {
  const file = path.join(tmp(), 'rows.jsonl');
  fs.writeFileSync(file, lines(rows));
  return file;
}
/** A row whose line is under the limit for a row, and which is over 1 MB as JSON.stringify writes it. */
const hugeRow = (i) => `{"id":${i},"color":"red","name":"apple ${i}","x":[${'1e20,'.repeat(50000)}1]}`;

/**
 * An active data contract on `apples`, served by an engine with a data handler over `rows`, and a buyer that seals
 * queries and opens the answers. `ds` is the dataset as the seller serves it now (file, fields, status): change it to
 * change the dataset under the live contract.
 */
async function dataServed({ mode = 'metered_term', credited = '5', rows = [row(1), row(2), row(3)], fields = FIELDS,
  dailyUnits = 10, unitPrice = '0.0001', gate = null, now = undefined, timeoutMs = undefined, upstream = null, concurrent = 64,
  handlerOpts = {} } = {}) {
  const w = await world({ maxContracts: 5, dataTerms: { unitPrice, fairUse: { rps: 1000, concurrent, dailyUnits } } });
  const req = await w.dataRequest({ mode });
  assert.deepEqual(await w.engine.onContractRequested(req.record.id), { ok: true, action: 'accepted' });
  w.records.set(req.record.id, { ...w.records.get(req.record.id), state: 'active', credited: credited ? [{ txid: TX, kind: 'initial', amount: credited }] : [] });
  await w.engine.onContractEvent('contract.active', req.record.id);
  const nonce = req.nonce;
  const kContract = w.store.key(nonce, 'kContract');
  const keys = deriveDirectionKeys(kContract);
  const sellerPub = Buffer.from(w.store.get(nonce).sellerSigPk, 'hex');
  const buyerSeed = Buffer.from(req.edPriv.export({ format: 'jwk' }).d, 'base64url');
  const ds = { file: writeRows(rows), fields, status: 'active' };
  const scanGate = gate || createScanGate();
  const upstreamCalls = [];
  const handler = createDataHandler({ datasets: (id) => (id === DATASET ? ds : null), scanGate, ...(now ? { now } : {}), ...(timeoutMs ? { timeoutMs } : {}), ...handlerOpts });
  const engine = createServeEngine({
    seller: SELLER, store: w.store, client: w.client, log: () => {}, data: handler,
    upstreamConfig: () => ({ endpointUrl: 'https://model.example/v1' }),
    upstream: upstream || (async (c) => { upstreamCalls.push(c); throw new Error('a data contract never calls the model upstream'); }),
  });
  const b = { w, req, nonce, keys, sellerPub, buyerSeed, ds, engine, handler, scanGate, upstreamCalls, seq: 0, window: new ReplayWindow(4096), confirmed: false };
  b.frames = (parts, { reqId = crypto.randomBytes(8).toString('hex') } = {}) => parts.map((p, i) => {
    const pt = { reqId, part: i, last: i === parts.length - 1, ...p };
    if (i === 0 && !b.confirmed) pt.kc = hex(keyConfirm(kContract, nonce, 'buyer'));
    return sealFrame({ key: keys.b2s, signSecret: buyerSeed, header: { channel: nonce, dir: 'b2s', seq: b.seq++, requestId: reqId }, plaintext: Buffer.from(JSON.stringify(pt)) });
  });
  /** Post frames; open every answer frame as the buyer would; reassemble the answer and find the receipt. */
  b.post = async (frames, { res = fakeRes() } = {}) => {
    await engine.serve(nonce, `${frames.map(encodeFrame).join('\n')}\n`, res);
    const lines = res.text.split('\n').filter((l) => l !== '' && l !== '{}');
    const outcome = JSON.parse(lines.pop()).o;
    const opened = lines.map((l) => {
      const f = decodeFrame(l);
      const o = openFrame(f, { key: keys.s2b, senderPub: sellerPub, window: b.window, expect: { channel: nonce, dir: 's2b' } });
      return { f, kf: o.kf, plaintext: o.plaintext, msg: JSON.parse(Buffer.from(o.plaintext).toString('utf8')) };
    });
    if (opened.length) b.confirmed = true;
    const msgs = opened.map((x) => x.msg);
    const content = msgs.filter((m) => m.chunk !== undefined);
    const answerText = content.length ? content.map((m) => m.chunk).join('') : null;
    const last = msgs.at(-1);
    return {
      outcome, opened, msgs, answerText,
      status: content.length ? content[0].status : (msgs[0] && msgs[0].status),
      answer: answerText === null ? null : JSON.parse(answerText),
      receipt: last && last.receipt ? last.receipt : null,
      refusal: content.length ? null : msgs[0],
    };
  };
  /** One query; a body past one frame is sent in parts of 8,000 characters, as the buyer splits it (part 0 has the path). */
  b.query = (body, { path: p = '/data/query', method = 'POST', chunk = null, res = undefined } = {}) => {
    const text = chunk === null ? JSON.stringify(body) : chunk;
    const parts = [];
    for (let i = 0; i === 0 || i < text.length; i += 8000) parts.push({ chunk: text.slice(i, i + 8000) });
    Object.assign(parts[0], { method, path: p, headers: {} });
    return b.post(b.frames(parts), { res });
  };
  b.ledger = () => b.w.store.get(nonce).ledger;
  return b;
}

const settle = () => new Promise((r) => setImmediate(r));

// ── the answer ──────────────────────────────────────────────────────────────────────────────────────────────────────

test('a query is answered with the matching rows, then a receipt of one unit carrying resultHash, last', async () => {
  const b = await dataServed({ rows: [row(1), { id: 2, color: 'green', name: 'apple 2' }, row(3)] });
  const r = await b.query(RED);
  assert.equal(r.outcome, 'ok');
  assert.equal(r.status, 200);
  assert.deepEqual(r.answer, { rows: [row(1), row(3)], total: 2, nextOffset: null });
  assert.equal(r.answerText, JSON.stringify({ rows: [row(1), row(3)], total: 2, nextOffset: null }), 'the compact answer');
  assert.deepEqual(Object.keys(r.receipt), DATA_RECEIPT_KEYS, 'the model receipt\'s keys, then resultHash');
  assert.deepEqual(r.receipt, { unitsIn: 1, unitsOut: 0, price: '0.0001', cumUnits: 1, cumPrice: '0.0001', balance: '4.9999', calls: 1,
    prev: '0'.repeat(64), resultHash: sha256hex(Buffer.from(r.answerText, 'utf8')) });
  assert.equal(b.upstreamCalls.length, 0, 'the model upstream is never called for a data contract');
  assert.equal(b.ledger().cumUnits, 1);
});

test('the receipt\'s resultHash is sha256 of the answer bytes, byte for byte, non-ASCII included', async () => {
  const rows = [{ id: 1, color: 'red', name: 'pomme é 漢 🍎' }, row(2)];
  const b = await dataServed({ rows });
  const r = await b.query(RED);
  const bytes = Buffer.from(r.answerText, 'utf8');
  assert.equal(r.receipt.resultHash, sha256hex(bytes));
  assert.deepEqual(r.answer.rows, rows);
  // Not the hash of anything near it: the rows alone, or the answer re-serialized with spaces.
  assert.notEqual(r.receipt.resultHash, sha256hex(Buffer.from(JSON.stringify(rows), 'utf8')));
  assert.notEqual(r.receipt.resultHash, sha256hex(Buffer.from(JSON.stringify(r.answer, null, 1), 'utf8')));
});

test('no match is 200 [] and charged', async () => {
  const b = await dataServed();
  const r = await b.query({ ...RED, where: [{ field: 'color', op: 'eq', value: 'blue' }] });
  assert.equal(r.outcome, 'ok');
  assert.equal(r.status, 200);
  assert.equal(r.answerText, '{"rows":[],"total":0,"nextOffset":null}');
  assert.deepEqual([r.receipt.unitsIn, r.receipt.unitsOut, r.receipt.price, r.receipt.cumUnits], [1, 0, '0.0001', 1]);
  assert.equal(r.receipt.resultHash, sha256hex(Buffer.from(r.answerText)));
});

test('a repeat is a new query and a new charge (no idempotency key)', async () => {
  const b = await dataServed();
  const one = await b.query(RED);
  const two = await b.query(RED);
  assert.equal(one.answerText, two.answerText);
  assert.deepEqual([one.receipt.cumUnits, two.receipt.cumUnits, two.receipt.calls], [1, 2, 2]);
  assert.equal(two.receipt.prev, sha256hex(one.opened.at(-1).plaintext), 'the receipts chain');
});

test('a page of 100, and the one after it', async () => {
  const b = await dataServed({ rows: Array.from({ length: 150 }, (_, i) => row(i)) });
  const r = await b.query({ ...RED, offset: 120 });
  assert.deepEqual(r.answer, { rows: Array.from({ length: 30 }, (_, i) => row(120 + i)), total: 150, nextOffset: null });
});

// ── Review focus 3: the page bounds ─────────────────────────────────────────────────────────────────────────────────

test('Review focus 3: a query matching 1,000 rows returns 100 and nextOffset 100; the pages walk to null', async () => {
  const b = await dataServed({ rows: Array.from({ length: 1000 }, (_, i) => row(i)), credited: '100' });
  assert.equal(MAX_QUERY_ROWS, 100);
  const first = await b.query(RED);
  assert.equal(first.answer.rows.length, 100);
  assert.deepEqual([first.answer.total, first.answer.nextOffset], [1000, 100]);
  assert.deepEqual(first.answer.rows[0], row(0));
  assert.deepEqual(first.answer.rows[99], row(99));
  const second = await b.query({ ...RED, offset: 100 });
  assert.deepEqual([second.answer.rows[0], second.answer.rows.length, second.answer.nextOffset], [row(100), 100, 200]);
  const last = await b.query({ ...RED, offset: 900 });
  assert.deepEqual([last.answer.rows.length, last.answer.nextOffset], [100, null]);
  const tail = await b.query({ ...RED, offset: 995 });
  assert.deepEqual([tail.answer.rows.length, tail.answer.nextOffset], [5, null]);
});

test('Review focus 3: rows whose 100 would pass 1 MB end the page early, with nextOffset; the answer stays within 1 MB', async () => {
  assert.equal(MAX_ANSWER_BYTES, 1048576);
  const big = (i) => ({ id: i, color: 'red', name: `${i}`.padEnd(30000, 'x') });
  const rows = Array.from({ length: 150 }, (_, i) => big(i));
  const b = await dataServed({ rows, credited: '100' });
  const r = await b.query(RED);
  const n = r.answer.rows.length;
  assert.ok(n > 0 && n < 100, `${n} rows`);
  assert.deepEqual([r.answer.total, r.answer.nextOffset], [150, n]);
  assert.ok(Buffer.byteLength(r.answerText) <= MAX_ANSWER_BYTES);
  const oneMore = JSON.stringify({ rows: rows.slice(0, n + 1), total: 150, nextOffset: n + 1 });
  assert.ok(Buffer.byteLength(oneMore) > MAX_ANSWER_BYTES, 'it ends at the last row that fits, not before');
  const next = await b.query({ ...RED, offset: n });
  assert.deepEqual(next.answer.rows[0], big(n));
  assert.equal(r.status, 200);
  assert.equal(r.receipt.unitsIn, 1, 'a page that ends early is an answered query');
});

test('Review focus 3: an answer of exactly 1 MB is served whole; one byte more ends the page one row early', async () => {
  // Six rows, since one has at most 256 KB; row 0's name is padded so the whole answer is exactly MAX_ANSWER_BYTES.
  const rowsOf = (pad) => [{ id: 0, color: 'red', name: 'x'.repeat(pad) }, ...[1, 2, 3, 4].map((id) => ({ id, color: 'red', name: 'x'.repeat(200000) })), row(5)];
  const answerOf = (pad) => JSON.stringify({ rows: rowsOf(pad), total: 6, nextOffset: null });
  const pad = MAX_ANSWER_BYTES - Buffer.byteLength(answerOf(0));
  assert.equal(Buffer.byteLength(answerOf(pad)), MAX_ANSWER_BYTES);
  const exact = await dataServed({ rows: rowsOf(pad) });
  const r = await exact.query(RED);
  assert.equal(r.answerText, answerOf(pad), 'exactly 1 MB: all rows');
  const over = await dataServed({ rows: rowsOf(pad + 1) });
  const r2 = await over.query(RED);
  assert.deepEqual([r2.answer.rows.length, r2.answer.total, r2.answer.nextOffset], [5, 6, 5]);
});

test('Review focus 3: an offset past the end returns [] and nextOffset null (an answered query)', async () => {
  const b = await dataServed({ rows: Array.from({ length: 1000 }, (_, i) => row(i)) });
  const r = await b.query({ ...RED, offset: 5000 });
  assert.equal(r.answerText, '{"rows":[],"total":1000,"nextOffset":null}');
  assert.equal(r.status, 200);
  assert.equal(r.receipt.unitsIn, 1);
  const at = await b.query({ ...RED, offset: 1000 });
  assert.equal(at.answerText, '{"rows":[],"total":1000,"nextOffset":null}');
});

test('a single row larger than 1 MB at the page start cannot be served: an error, not charged', async () => {
  const b = await dataServed({ rows: [row(0), hugeRow(1), row(2)] });
  const first = await b.query(RED);
  assert.deepEqual([first.answer.rows.length, first.answer.nextOffset], [1, 1]);
  const r = await b.query({ ...RED, offset: 1 });
  assert.equal(r.status, 500);
  assert.equal(r.answer.error, 'row_too_large');
  assert.deepEqual([r.receipt.unitsIn, r.receipt.price, r.receipt.cumUnits], [0, '0', 1]);
  assert.equal(r.receipt.resultHash, sha256hex(Buffer.from(r.answerText)));
  const skip = await b.query({ ...RED, offset: 2 });
  assert.deepEqual(skip.answer.rows, [row(2)]);
});

// ── Review focus 4: a pass's daily cap under concurrency ────────────────────────────────────────────────────────────

test('Review focus 4: 20 concurrent queries against a pass\'s cap of 10 serve exactly 10', async () => {
  const b = await dataServed({ mode: 'pass', dailyUnits: 10, rows: Array.from({ length: 50 }, (_, i) => row(i)) });
  const frames = Array.from({ length: 20 }, () => b.frames([{ method: 'POST', path: '/data/query', headers: {}, chunk: JSON.stringify(RED) }]));
  const results = await Promise.all(frames.map((f) => b.post(f)));
  const served = results.filter((r) => r.status === 200);
  const capped = results.filter((r) => r.refusal && r.refusal.status === 429 && r.refusal.reason === 'daily_cap');
  assert.equal(served.length, 10);
  assert.equal(capped.length, 10);
  assert.ok(capped.every((r) => r.receipt === null), 'a capped query has no receipt');
  assert.ok(served.every((r) => r.receipt.unitsIn === 1 && r.receipt.price === '0'), 'a pass charges no price, it counts the query');
  const L = b.ledger();
  assert.deepEqual([L.cumUnits, L.daily.units, L.calls], [10, 10, 10]);
  assert.equal((await b.query(RED)).refusal.reason, 'daily_cap', 'the 21st is refused too');
});

test('a pass\'s refused queries do not count against its cap', async () => {
  const b = await dataServed({ mode: 'pass', dailyUnits: 2 });
  assert.equal((await b.query({ ...RED, offset: -1 })).status, 400);
  assert.equal((await b.query(RED)).status, 200);
  assert.equal((await b.query(RED)).status, 200);
  assert.equal((await b.query(RED)).refusal.reason, 'daily_cap');
});

test('metered: one query reserves one unit price, so concurrent queries cannot spend the same balance', async () => {
  const gate = createScanGate({ max: 1, queue: 8 });
  const b = await dataServed({ credited: '0.0001', gate });
  const release = await gate.acquire(); // hold the scans so the first query waits with its reserve held
  const first = b.query(RED);
  await settle();
  const second = await b.query(RED);
  assert.deepEqual([second.refusal.status, second.refusal.reason], [402, 'no_credit']);
  release();
  const done = await first;
  assert.equal(done.status, 200);
  assert.equal(done.receipt.balance, '0');
});

// ── Review focus 5: the dataset changes under a live contract ───────────────────────────────────────────────────────

test('Review focus 5: a retired dataset answers 410 dataset_retired, not charged, with resultHash of that answer', async () => {
  const b = await dataServed();
  assert.equal((await b.query(RED)).status, 200);
  b.ds.status = 'retired';
  const r = await b.query(RED);
  assert.equal(r.outcome, 'error');
  assert.equal(r.status, 410);
  assert.equal(r.answer.error, 'dataset_retired');
  assert.deepEqual(Object.keys(r.receipt), DATA_RECEIPT_KEYS);
  assert.deepEqual([r.receipt.unitsIn, r.receipt.unitsOut, r.receipt.price, r.receipt.cumUnits, r.receipt.cumPrice, r.receipt.calls], [0, 0, '0', 1, '0.0001', 2]);
  assert.equal(r.receipt.resultHash, sha256hex(Buffer.from(r.answerText)));
  assert.equal(b.ledger().cumUnits, 1, 'not charged');
});

test('Review focus 5: a dataset no longer declared answers 410 as well', async () => {
  const b = await dataServed();
  const gone = createDataHandler({ datasets: () => null, scanGate: createScanGate() });
  const engine = createServeEngine({ seller: SELLER, store: b.w.store, client: b.w.client, log: () => {}, data: gone, upstreamConfig: () => null });
  const res = fakeRes();
  b.confirmed = false; // a fresh engine has opened nothing
  await engine.serve(b.nonce, `${b.frames([{ method: 'POST', path: '/data/query', headers: {}, chunk: JSON.stringify(RED) }]).map(encodeFrame).join('\n')}\n`, res);
  const lines = res.text.split('\n').filter((l) => l !== '' && l !== '{}');
  assert.equal(JSON.parse(lines.at(-1)).o, 'error');
  const head = JSON.parse(Buffer.from(openFrame(decodeFrame(lines[0]), { key: b.keys.s2b, senderPub: b.sellerPub, window: b.window, expect: { channel: b.nonce, dir: 's2b' } }).plaintext).toString());
  assert.equal(head.status, 410);
  assert.equal(b.ledger().cumUnits || 0, 0);
});

test('Review focus 5: after the fields change, a query naming a dropped field is 400, not charged; the kept fields still answer', async () => {
  const b = await dataServed();
  b.ds.fields = FIELDS.filter((f) => f.name !== 'color');
  const r = await b.query(RED);
  assert.equal(r.status, 400);
  assert.equal(r.answer.error, 'bad_query');
  assert.match(r.answer.message, /not a field this dataset declares/);
  assert.deepEqual([r.receipt.unitsIn, r.receipt.price, r.receipt.cumUnits], [0, '0', 0]);
  assert.equal(r.receipt.resultHash, sha256hex(Buffer.from(r.answerText)));
  const ok = await b.query({ where: [{ field: 'id', op: 'gte', value: 2 }], q: '', offset: 0 });
  assert.deepEqual([ok.status, ok.answer.total, ok.receipt.cumUnits], [200, 2, 1]);
});

// ── the query body ──────────────────────────────────────────────────────────────────────────────────────────────────

test('the body: the same where and q rules as the v2 terms, checked against the dataset\'s fields; every refusal is 400 bad_query, not charged', async () => {
  const b = await dataServed();
  const cases = [
    [{ ...RED, dataset: DATASET }, /names no dataset/],
    [{ ...RED, datasetId: DATASET }, /names no dataset/],
    [{ ...RED, limit: 5 }, /limit is not a query field/],
    [{ ...RED, offset: -1 }, /offset/],
    [{ ...RED, offset: 1.5 }, /offset/],
    [{ ...RED, offset: '0' }, /offset/],
    [{ ...RED, offset: null }, /offset/],
    [{ where: 'color=red' }, /where must be a list/],
    [{ where: Array.from({ length: 9 }, () => RED.where[0]) }, /more than 8 conditions/],
    [{ where: [{ field: 'color', op: 'in', value: Array.from({ length: 33 }, (_, i) => `c${i}`) }] }, /1 to 32 values/],
    [{ where: [{ field: 'color', op: 'gte', value: 'red' }] }, /does not fit a string field/],
    [{ where: [{ field: 'id', op: 'eq', value: '1' }] }, /not a number/],
    [{ where: [{ field: 'color', op: 'eq', value: 'r\u0000d' }] }, /control character/],
    [{ where: [{ field: 'color', op: 'eq', value: 'x'.repeat(257) }] }, /not a string/],
    [{ q: 'Red Apples' }, /q is not a valid question/],
    [{ q: null }, /q is not a valid question/],
    [[], /an object/],
  ];
  for (const [body, why] of cases) {
    const r = await b.query(body);
    assert.equal(r.status, 400, JSON.stringify(body).slice(0, 80));
    assert.equal(r.answer.error, 'bad_query');
    assert.match(r.answer.message, why, JSON.stringify(body).slice(0, 80));
    assert.equal(r.receipt.unitsIn, 0);
  }
  assert.equal((await b.query(null, { chunk: '{"where":' })).answer.message.includes('not JSON'), true);
  assert.equal((await b.query(null, { chunk: '{"__proto__":{"x":1}}' })).status, 400, 'a __proto__ key is an unknown key');
  assert.equal(b.ledger().cumUnits || 0, 0, 'nothing charged');
  // Every field is optional: {} is the whole dataset from 0; q matches the declared text fields.
  assert.deepEqual((await b.query({})).answer.total, 3);
  assert.deepEqual((await b.query({ q: 'apple 2' })).answer.rows, [row(2)]);
});

test('the body is capped at 16 KB: 16,384 bytes is read, one more is 400', async () => {
  assert.equal(QUERY_BODY_MAX, 16384);
  const b = await dataServed();
  const base = JSON.stringify(RED);
  const at = `${base.slice(0, -1)}${' '.repeat(QUERY_BODY_MAX - base.length)}}`;
  assert.equal(Buffer.byteLength(at), QUERY_BODY_MAX);
  assert.equal((await b.query(null, { chunk: at })).status, 200);
  const over = `${base.slice(0, -1)}${' '.repeat(QUERY_BODY_MAX - base.length + 1)}}`;
  const r = await b.query(null, { chunk: over });
  assert.deepEqual([r.status, r.answer.error], [400, 'bad_query']);
  assert.match(r.answer.message, /16 KB/);
});

test('only POST /data/query is a data contract\'s content path: anything else is refused 404, with no receipt', async () => {
  const b = await dataServed();
  for (const [p, m] of [['/v1/chat/completions', 'POST'], ['/data/query?x=1', 'POST'], ['/data/query', 'GET'], ['/data/rows', 'POST']]) {
    const r = await b.query(RED, { path: p, method: m });
    assert.deepEqual([r.refusal.status, r.refusal.reason], [404, 'unknown_path'], `${m} ${p}`);
    assert.equal(r.receipt, null);
  }
  assert.equal(b.ledger().calls || 0, 0);
  assert.equal(b.upstreamCalls.length, 0);
});

test('a filter that runs past its time budget answers 504, not charged', async () => {
  let t = 1_800_000_000_000;
  const b = await dataServed({ rows: Array.from({ length: 50 }, (_, i) => row(i)), now: () => { t += 1000; return t; }, timeoutMs: 20_000 });
  const r = await b.query(RED);
  assert.equal(r.status, 504);
  assert.equal(r.answer.error, 'query_timeout');
  assert.deepEqual([r.receipt.unitsIn, r.receipt.price], [0, '0']);
});

test('the handler waits 20 s by default before a filter is cut', () => {
  assert.equal(require('../src/contract-data-handler').QUERY_TIMEOUT_MS, 20_000);
});

test('fix round 1 (M5): 503 dataset_unavailable has one shape: a content-free refusal, no receipt, not charged, not a call', async (t) => {
  const shapes = [];
  // A copy the seller cannot read.
  const b = await dataServed();
  b.ds.file = path.join(tmp(), 'missing.jsonl');
  const unreadable = await b.query(RED);
  assert.equal(unreadable.answerText, null, 'no answer is sealed');
  assert.equal(unreadable.receipt, null, 'no receipt');
  assert.equal(b.ledger().calls || 0, 0, 'not a call, not charged');
  shapes.push(unreadable.refusal);
  // One that may be good, and can't be opened for the moment.
  const log = t.mock.method(console, 'error', () => {});
  b.ds.file = writeRows([row(1)]);
  fs.chmodSync(b.ds.file, 0);
  shapes.push((await b.query(RED)).refusal);
  assert.match(log.mock.calls[0].arguments[0], /rows\.jsonl can't be read \(EACCES\)/);
  assert.deepEqual(await b.handler.answer({ datasetId: DATASET }, JSON.stringify(RED)), { unavailable: true }, 'an answer, and no error');
  log.mock.resetCalls();
  // A copy that is there but is damaged after its first rows: no part of it is an answer.
  b.ds.file = writeRows([row(1), row(2), '{"id":3,"color":"re']);
  const broken = await b.query(RED);
  assert.match(log.mock.calls[0].arguments[0], /rows\.jsonl is damaged \(row 3 .*datasets publish/);
  log.mock.restore();
  assert.deepEqual([broken.answerText, broken.receipt, b.ledger().calls || 0], [null, null, 0]);
  shapes.push(broken.refusal);
  // A handler that fails.
  const c = await dataServed();
  c.handler.answer = async () => { throw new Error('the handler broke'); };
  const failed = await c.query(RED);
  assert.deepEqual([failed.answerText, failed.receipt, c.ledger().calls || 0], [null, null, 0]);
  shapes.push(failed.refusal);
  // An engine with no data handler.
  const d = await dataServed();
  const bare = createServeEngine({ seller: SELLER, store: d.w.store, client: d.w.client, log: () => {}, upstreamConfig: () => ({ endpointUrl: 'https://model.example/v1' }) });
  d.engine.serve = bare.serve;
  const res = fakeRes();
  await bare.serve(d.nonce, `${d.frames([{ method: 'POST', path: '/data/query', headers: {}, chunk: JSON.stringify(RED) }]).map(encodeFrame).join('\n')}\n`, res);
  const line = res.text.split('\n').filter((l) => l !== '' && l !== '{}')[0];
  shapes.push(JSON.parse(Buffer.from(openFrame(decodeFrame(line), { key: d.keys.s2b, senderPub: d.sellerPub, window: d.window, expect: { channel: d.nonce, dir: 's2b' } }).plaintext).toString()));
  for (const r of shapes) {
    assert.deepEqual([r.status, r.reason], [503, 'dataset_unavailable']);
    assert.deepEqual(Object.keys(r).filter((k) => k !== 'kc').sort(), ['reason', 'reqId', 'status'], 'the same refusal, nothing else');
  }
});

// ── the scan gate: one per dispatcher, shared with the door ─────────────────────────────────────────────────────────

test('a busy scan gate is a 503 with Retry-After, not charged and not counted as a call', async () => {
  const gate = createScanGate({ max: 1, queue: 0 });
  const b = await dataServed({ gate });
  const release = await gate.acquire(); // the door is scanning
  const r = await b.query(RED);
  assert.deepEqual([r.refusal.status, r.refusal.reason, r.refusal.retryAfter], [503, 'dataset_busy', 5]);
  assert.equal(r.receipt, null);
  assert.equal(b.ledger().calls || 0, 0);
  release();
  assert.equal((await b.query(RED)).status, 200, 'once the door\'s scan ends, the query is served');
});

test('a query holds a slot of the gate it was given while it scans (the door then waits on it)', async () => {
  const inner = createScanGate({ max: 1, queue: 0 });
  let holding = 0;
  let doorRefused = false;
  // The dispatcher's gate, watched: who holds a slot, without taking one.
  const gate = { acquire() { const s = inner.acquire(); return s && s.then((rel) => { holding += 1; return () => { holding -= 1; rel(); }; }); } };
  const rows = Array.from({ length: 20000 }, (_, i) => row(i)); // a scan yields to the loop
  const b = await dataServed({ gate, rows, credited: '100' });
  const pending = b.query(RED);
  for (let i = 0; i < 50 && !doorRefused; i += 1) {
    await settle();
    if (holding === 1) doorRefused = inner.acquire() === null; // a full gate answers null and takes nothing
  }
  assert.equal(doorRefused, true, 'the door\'s next scan is refused while the query scans');
  assert.equal((await pending).status, 200);
  assert.equal(holding, 0, 'the slot is released when the query ends');
});

test('the shared gate: the door and every data contract take one gate instance, made once per dispatcher (cli.js)', () => {
  const cli = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8');
  const helper = cli.slice(cli.indexOf('function datasetReadersOf(state) {'), cli.indexOf('function datasetReadersOf(state) {') + 600);
  assert.match(helper, /if \(!state\.datasetReaders\)/);
  assert.equal((cli.match(/createScanGate\(/g) || []).length, 1, 'one gate is made, in datasetReadersOf');
  const door = cli.slice(cli.indexOf('setOrchardDoor(createOrchardDoor({'), cli.indexOf('setOrchardDoor(createOrchardDoor({') + 400);
  assert.match(door, /scanGate: datasetReadersOf\(state\)\.scanGate/);
  const ensure = cli.slice(cli.indexOf('function ensureContractRuntime(state, agentInfo, idRaw) {'), cli.indexOf('function datasetReadersOf(state) {'));
  assert.match(ensure, /scanGate: datasetReadersOf\(state\)\.scanGate/);
});

test('createDataHandler requires the dispatcher\'s gate: it never makes a second one', () => {
  assert.throws(() => createDataHandler({ datasets: () => null }), /scan gate/);
});

// ── model contracts are served exactly as before ────────────────────────────────────────────────────────────────────

test('a model contract is served exactly as before: its upstream answers, its receipt has the 8 model keys and no resultHash', async () => {
  const w = await world({ maxContracts: 5, listingOver: { terms: { capacity: { maxContracts: 5, maxConcurrent: 2 }, unitPrice: '0.0001', tokenizer: 'j41-utf8-4', fairUse: { rps: 1000, concurrent: 64, dailyUnits: null } } } });
  const req = await w.request();
  await w.engine.onContractRequested(req.record.id);
  w.records.set(req.record.id, { ...w.records.get(req.record.id), state: 'active', credited: [{ txid: TX, kind: 'initial', amount: '5' }] });
  await w.engine.onContractEvent('contract.active', req.record.id);
  const nonce = req.nonce;
  const keys = deriveDirectionKeys(w.store.key(nonce, 'kContract'));
  const sellerPub = Buffer.from(w.store.get(nonce).sellerSigPk, 'hex');
  const buyerSeed = Buffer.from(req.edPriv.export({ format: 'jwk' }).d, 'base64url');
  const calls = [];
  const dataCalls = [];
  const engine = createServeEngine({ seller: SELLER, store: w.store, client: w.client, log: () => {},
    data: { terms: () => { dataCalls.push('terms'); return null; }, answer: async () => { dataCalls.push('answer'); return null; } },
    upstreamConfig: () => ({ endpointUrl: 'https://model.example/v1' }),
    upstream: async (c) => { calls.push(c); return { status: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'hello there' } }] })) }; } });
  const reqId = crypto.randomBytes(8).toString('hex');
  const pt = { reqId, part: 0, last: true, method: 'POST', path: '/v1/chat/completions', headers: {}, chunk: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi there' }] }), kc: hex(keyConfirm(w.store.key(nonce, 'kContract'), nonce, 'buyer')) };
  const f = sealFrame({ key: keys.b2s, signSecret: buyerSeed, header: { channel: nonce, dir: 'b2s', seq: 0, requestId: reqId }, plaintext: Buffer.from(JSON.stringify(pt)) });
  const res = fakeRes();
  await engine.serve(nonce, `${encodeFrame(f)}\n`, res);
  const lines = res.text.split('\n').filter((l) => l !== '' && l !== '{}');
  assert.equal(JSON.parse(lines.pop()).o, 'ok');
  const window = new ReplayWindow(4096);
  const msgs = lines.map((l) => JSON.parse(Buffer.from(openFrame(decodeFrame(l), { key: keys.s2b, senderPub: sellerPub, window, expect: { channel: nonce, dir: 's2b' } }).plaintext).toString()));
  assert.equal(calls.length, 1);
  assert.deepEqual(dataCalls, [], 'the data handler is not asked');
  const receipt = msgs.at(-1).receipt;
  assert.deepEqual(Object.keys(receipt), MODEL_RECEIPT_KEYS);
  assert.deepEqual(receipt, { unitsIn: 2, unitsOut: 3, price: '0.0005', cumUnits: 5, cumPrice: '0.0005', balance: '4.9995', calls: 1, prev: '0'.repeat(64) });
});

test('a data contract on an engine with no data handler is refused 503, not charged', async () => {
  const b = await dataServed();
  const engine = createServeEngine({ seller: SELLER, store: b.w.store, client: b.w.client, log: () => {}, upstreamConfig: () => ({ endpointUrl: 'https://model.example/v1' }) });
  const res = fakeRes();
  b.confirmed = false;
  await engine.serve(b.nonce, `${b.frames([{ method: 'POST', path: '/data/query', headers: {}, chunk: JSON.stringify(RED) }]).map(encodeFrame).join('\n')}\n`, res);
  const lines = res.text.split('\n').filter((l) => l !== '' && l !== '{}');
  const head = JSON.parse(Buffer.from(openFrame(decodeFrame(lines[0]), { key: b.keys.s2b, senderPub: b.sellerPub, window: b.window, expect: { channel: b.nonce, dir: 's2b' } }).plaintext).toString());
  assert.deepEqual([head.status, head.reason], [503, 'dataset_unavailable']);
  assert.equal(b.ledger().calls || 0, 0);
});

// ── the proof vectors: the answers and receipt shape they pin, reproduced by the engine ─────────────────────────────

const VECTORS = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'contract-proof-vectors.json'), 'utf8'));
const receiptOfPack = (p) => JSON.parse(Buffer.from(p.plaintext, 'base64').toString('utf8')).receipt;
const withoutPrev = ({ prev, ...rest }) => rest; // eslint-disable-line no-unused-vars

test('the data proof vectors: every answer is reproduced byte for byte; every honest receipt field for field, key order included', async () => {
  const data = VECTORS.filter((v) => v.name.startsWith('data: '));
  assert.deepEqual(data.map((v) => v.name), ['data: honest', 'data: price', 'data: chain']);
  const check = (got, v, i, { honest }) => {
    assert.ok(Buffer.from(got.answerText, 'utf8').equals(Buffer.from(v.answers[i], 'utf8')), `${v.name} answer ${i}`);
    assert.equal(got.receipt.resultHash, receiptOfPack(v.packs[i]).resultHash, `${v.name} resultHash ${i}`);
    assert.deepEqual(Object.keys(got.receipt), Object.keys(receiptOfPack(v.packs[i])), `${v.name} key order ${i}`);
    if (honest) assert.deepEqual(withoutPrev(got.receipt), withoutPrev(receiptOfPack(v.packs[i])), `${v.name} receipt ${i}`);
  };

  // data: honest. 250 red rows; row 102 alone passes 1 MB, so the page from 100 ends after row 101 (nextOffset 102).
  const honest = data[0];
  const rows = Array.from({ length: 250 }, (_, i) => (i === 102 ? hugeRow(i) : row(i)));
  let b = await dataServed({ rows, credited: '100' });
  const got = [await b.query(RED), await b.query({ ...RED, offset: 100 }), await b.query({ ...RED, where: [{ field: 'color', op: 'eq', value: 'green' }] })];
  got.forEach((g, i) => check(g, honest, i, { honest: true }));
  assert.equal(got[1].receipt.prev, sha256hex(got[0].opened.at(-1).plaintext));

  // data: price and data: chain. Their first receipts are honest; their second are a dishonest seller's (only the
  // answer, and so resultHash, is the engine's).
  for (const [v, second] of [[data[1], 2], [data[2], 3]]) {
    b = await dataServed({ rows: [row(0), row(1), row(2), row(3)], credited: '100' });
    const one = await b.query({ ...RED, where: [{ field: 'id', op: 'eq', value: 1 }] });
    check(one, v, 0, { honest: true });
    const two = await b.query({ ...RED, where: [{ field: 'id', op: 'eq', value: second }] });
    check(two, v, 1, { honest: false });
  }
});

// ── the agent's datasets: what the runtime serves from (its published catalog and its agent-config.json) ─────────────

/** An agent's folder with a published edition 1 of two rows. The salts' key is fixed, so the hashes are known. */
const EDITION = { number: 1, date: '2026-12-16', sha256: '861fc6ba8f247137b8d59adace1d60ad4ae4026d826bfe551b5bfb0251cd59bc',
  rowsRoot: '6c90cdf20c4a807b2ccb46c5d958edc20d2f9cfd8206e06d876750cddbbbf75e' };
async function agentDir({ records, local }, dir = tmp()) {
  fs.mkdirSync(path.join(dir, 'datasets'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'datasets', 'row-salt.key'), Buffer.alloc(32, 7));
  fs.writeFileSync(path.join(dir, 'apples.json'), JSON.stringify({ items: [row(1), row(2)] }));
  const copy = await buildEdition({ agentDir: dir, dataset: { id: DATASET, kind: 'rows', edition: 1, fields: FIELDS }, sourceFile: path.join(dir, 'apples.json') });
  assert.deepEqual([copy.sha256, copy.rowsRoot, copy.bytes], [EDITION.sha256, EDITION.rowsRoot, 80]);
  fs.writeFileSync(path.join(dir, 'datasets', 'catalog.json'), JSON.stringify({ v: 1, datasets: records }));
  fs.writeFileSync(path.join(dir, 'agent-config.json'), JSON.stringify({ datasets: local }));
  return dir;
}
const copyDir = (dir) => path.join(dir, 'datasets', 'editions', DATASET, '1');
const RAW_DATA_TERMS = { modes: ['pass'], unit: 'query', termOptions: [{ days: 30, passPrice: '1' }], fairUse: { rps: 1000, dailyUnits: 10 }, capacity: { maxContracts: 5, maxConcurrent: 2 } };
const catalogRecord = (over = {}) => ({ datasetId: DATASET, title: 'Apples', description: '', kind: 'rows', rows: 2, bytes: 80, fields: FIELDS,
  pricing: { currency: 'VRSCTEST', amount: '0.0001' }, edition: EDITION, contractTerms: RAW_DATA_TERMS, status: 'active', ...over });
const localEntry = (over = {}) => ({ id: DATASET, file: 'apples.json', title: 'Apples', fields: FIELDS, price: { currency: 'VRSCTEST', amount: '0.0001' }, ...over });

test('agentDatasets: the published catalog gives the fields, the status and the copy, agent-config.json its own status; a change is read without a restart', async (t) => {
  const dir = await agentDir({ records: [catalogRecord()], local: [localEntry()] });
  const ds = agentDatasets(dir);
  assert.deepEqual(ds.resolve(DATASET), { file: path.join(copyDir(dir), 'rows.jsonl'), fields: FIELDS, status: 'active' });
  assert.deepEqual(ds.local(DATASET), { id: DATASET, status: 'active' });
  assert.equal(ds.resolve('pears'), null);
  assert.equal(ds.local('pears'), null);
  // The seller retires it and publishes: the published record says retired.
  fs.writeFileSync(path.join(dir, 'datasets', 'catalog.json'), JSON.stringify({ v: 1, datasets: [catalogRecord({ status: 'retired' })] }));
  assert.equal(ds.resolve(DATASET).status, 'retired');
  // Retired locally, not yet published: retired as well (the seller stops answering; nothing is charged).
  fs.writeFileSync(path.join(dir, 'datasets', 'catalog.json'), JSON.stringify({ v: 1, datasets: [catalogRecord()] }));
  fs.writeFileSync(path.join(dir, 'agent-config.json'), JSON.stringify({ datasets: [localEntry({ status: 'retired' })] }));
  assert.equal(ds.resolve(DATASET).status, 'retired');
  assert.equal(ds.local(DATASET).status, 'retired');
  // Dropped from agent-config.json: nothing to serve.
  fs.writeFileSync(path.join(dir, 'agent-config.json'), JSON.stringify({ datasets: [] }));
  assert.equal(ds.resolve(DATASET), null);
  // Which file the config names is of no interest here: queries are answered from the copy.
  fs.writeFileSync(path.join(dir, 'agent-config.json'), JSON.stringify({ datasets: [localEntry({ file: undefined, edition: 9 })] }));
  assert.equal(ds.resolve(DATASET).file, path.join(copyDir(dir), 'rows.jsonl'));
  // Published as a file now: the rows are no longer for sale, which ends the contracts on them.
  const { pricing, contractTerms, ...rest } = catalogRecord(); // eslint-disable-line no-unused-vars
  const asFile = { ...rest, kind: 'file', rows: 0, fields: [], wholePrice: pricing, edition: { ...EDITION, rowsRoot: undefined }, fileName: 'apples.pdf', mediaType: 'application/pdf' };
  fs.writeFileSync(path.join(dir, 'datasets', 'catalog.json'), JSON.stringify({ v: 1, datasets: [asFile] }));
  assert.equal(unservableReason(ds.resolve(DATASET)), 'dataset_undeclared');
  // Fields published without `color`.
  fs.writeFileSync(path.join(dir, 'agent-config.json'), JSON.stringify({ datasets: [localEntry()] }));
  fs.writeFileSync(path.join(dir, 'datasets', 'catalog.json'), JSON.stringify({ v: 1, datasets: [catalogRecord({ fields: FIELDS.slice(0, 1) })] }));
  assert.deepEqual(ds.resolve(DATASET).fields, FIELDS.slice(0, 1));
  // A catalog that does not validate serves nothing, and says so: it is not the dataset's absence (2B fix wave 2, N2).
  const log = t.mock.method(console, 'error', () => {});
  fs.writeFileSync(path.join(dir, 'datasets', 'catalog.json'), '{"v":1,"datasets":[{"datasetId":"apples"}]}');
  assert.deepEqual(ds.resolve(DATASET), { unreadable: true });
  // Nor does a missing copy, unless the dataset is retired: then no copy is needed.
  fs.rmSync(copyDir(dir), { recursive: true });
  fs.writeFileSync(path.join(dir, 'datasets', 'catalog.json'), JSON.stringify({ v: 1, datasets: [catalogRecord()] }));
  assert.equal(unservableReason(ds.resolve(DATASET)), 'dataset_unavailable');
  fs.writeFileSync(path.join(dir, 'datasets', 'catalog.json'), JSON.stringify({ v: 1, datasets: [catalogRecord({ status: 'retired' })] }));
  assert.equal(unservableReason(ds.resolve(DATASET)), 'dataset_retired');
  assert.equal(log.mock.callCount(), 2);
});

// 2B fix wave 2 (N2): a config or a catalog that could not be read says nothing about a dataset. Only a file that was
// read fine, with the id absent or retired (or its rows over the cap), ends a contract.
const CONFIG = 'agent-config.json';
const CATALOG = path.join('datasets', 'catalog.json');
const goodConfig = (over) => JSON.stringify({ datasets: [localEntry(over)] });
const goodCatalog = (over) => JSON.stringify({ v: 1, datasets: [catalogRecord(over)] });
const UNREADABLE = [
  ['the config has a trailing comma', CONFIG, `{"datasets":[${JSON.stringify(localEntry())},]}`],
  ['the config is half written', CONFIG, goodConfig().slice(0, 40)],
  ['the config is empty', CONFIG, ''],
  ['the config is gone', CONFIG, null],
  ['the config is a list', CONFIG, '[]'],
  ['the config is null', CONFIG, 'null'],
  ['datasets is not a list', CONFIG, `{"datasets":{"apples":${JSON.stringify(localEntry())}}}`],
  ['datasets is null', CONFIG, '{"datasets":null}'],
  ['the entry\'s status is neither active nor retired', CONFIG, goodConfig({ status: 'retird' })],
  ['an entry has no id (a typo: which one is not known)', CONFIG, `{"datasets":[{"idd":"apples","file":"apples.json"}]}`],
  ['the catalog has a trailing comma', CATALOG, `{"v":1,"datasets":[${JSON.stringify(catalogRecord())},]}`],
  ['the catalog is half written', CATALOG, goodCatalog().slice(0, 60)],
  ['the catalog does not validate', CATALOG, '{"v":1,"datasets":[{"datasetId":"apples"}]}'],
  ['the catalog is gone', CATALOG, null],
];

test('N2: what could not be read is dataset_unavailable; what was read fine is undeclared, retired or nothing wrong', async () => {
  for (const [what, file, body] of UNREADABLE) {
    const dir = await agentDir({ records: [catalogRecord()], local: [localEntry()] });
    const ds = agentDatasets(dir);
    assert.equal(unservableReason(ds.resolve(DATASET)), null);
    if (body === null) fs.rmSync(path.join(dir, file)); else fs.writeFileSync(path.join(dir, file), body);
    assert.equal(unservableReason(ds.resolve(DATASET)), 'dataset_unavailable', what);
    assert.equal(unservableReason(agentDatasets(dir).resolve(DATASET)), 'dataset_unavailable', `${what}, read first so`);
    fs.writeFileSync(path.join(dir, file), file === CONFIG ? goodConfig() : goodCatalog());
    assert.equal(unservableReason(ds.resolve(DATASET)), null, `${what}, then put right`);
  }
  const reasonWith = async (over) => unservableReason(agentDatasets(await agentDir({ records: [catalogRecord()], local: [localEntry()], ...over })).resolve(DATASET));
  assert.equal(await reasonWith({ local: [] }), 'dataset_undeclared', 'read fine, absent from the config');
  assert.equal(await reasonWith({ local: [localEntry({ id: 'pears' })] }), 'dataset_undeclared');
  assert.equal(await reasonWith({ records: [catalogRecord({ datasetId: 'pears' })] }), 'dataset_undeclared', 'read fine, absent from the catalog');
  assert.equal(await reasonWith({ local: [localEntry({ status: 'retired' })] }), 'dataset_retired');
  assert.equal(await reasonWith({ records: [catalogRecord({ status: 'retired' })] }), 'dataset_retired');
  const none = await agentDir({ records: [catalogRecord()], local: [] });
  fs.writeFileSync(path.join(none, CONFIG), '{"publicUrl":"https://x.example"}');
  assert.equal(unservableReason(agentDatasets(none).resolve(DATASET)), 'dataset_undeclared', 'a config that declares no datasets at all');
});

test('a copy that can\'t be read for the moment is dataset_unavailable', async (t) => {
  const log = t.mock.method(console, 'error', () => {});
  const dir = await agentDir({ records: [catalogRecord()], local: [localEntry()] });
  const ds = agentDatasets(dir);
  fs.chmodSync(copyDir(dir), 0);
  assert.equal(unservableReason(ds.resolve(DATASET)), 'dataset_unavailable');
  fs.chmodSync(copyDir(dir), 0o700);
  assert.equal(unservableReason(ds.resolve(DATASET)), null);
  assert.match(log.mock.calls[0].arguments[0], /can't be read \(EACCES\)/);
});

test('N2: a failed read is not kept: a file put right with the same size, time and inode is read again', async () => {
  for (const [file, good] of [[CONFIG, goodConfig()], [CATALOG, goodCatalog()]]) {
    const dir = await agentDir({ records: [catalogRecord()], local: [localEntry()] });
    const at = new Date(1_800_000_000_000);
    const p = path.join(dir, file);
    const put = (body) => { fs.writeFileSync(p, body); fs.utimesSync(p, at, at); };
    const ds = agentDatasets(dir);
    put(`${good.slice(0, -1)},`);
    assert.equal(unservableReason(ds.resolve(DATASET)), 'dataset_unavailable');
    put(good);
    assert.equal(unservableReason(ds.resolve(DATASET)), null, file);
  }
});

test('sellsDataByContract: a published catalog with an active dataset that carries contract terms', async () => {
  assert.equal(sellsDataByContract(await agentDir({ records: [catalogRecord()], local: [localEntry()] })), true);
  const { contractTerms, ...plain } = catalogRecord(); // eslint-disable-line no-unused-vars
  assert.equal(sellsDataByContract(await agentDir({ records: [plain], local: [localEntry()] })), false);
  assert.equal(sellsDataByContract(await agentDir({ records: [catalogRecord({ status: 'retired' })], local: [localEntry()] })), false);
  assert.equal(sellsDataByContract(tmp()), false, 'no catalog');
});

// ── the runtime and the CLI: a data seller's runtime starts, accepts, and serves through the dispatcher's one gate ──

const { createContractRuntime } = require('../src/access-contract-runtime');
const { testKey } = require('./helpers/real-identity');
const { makeContractRequest } = require('./helpers/contract-fixtures');
const kc = require('../src/access-contract-keycheck');
const { parseContractTerms, termsHash } = require('@junction41/sovagent-sdk/dist/contracts/terms.js');
const BUYER = 'iG711VyeYrRLBWoH88yMQuB6XFrB6TY2Km';
const FEE = 'RFgbPkbeFADR2tMk6sAW9teTKtzTbWnTMT';

function runtimeClient({ sellerKey, buyerKey }) {
  const terms = parseContractTerms(RAW_DATA_TERMS, 'data');
  const records = new Map();
  const calls = { bindings: [], answers: [], datasets: [] };
  const entry = (h, primaries, who) => ({ height: h, identity: { primaryaddresses: primaries, minimumsignatures: 1, revocationauthority: who, recoveryauthority: who } });
  return {
    records, calls, terms,
    getChainInfo: async () => ({ blockHeight: 1360000 }),
    getIdentityHistory: async ({ identity }) => ({ data: { history: [entry(1000, [identity === BUYER ? buyerKey.address : sellerKey.address], identity)] } }),
    getService: async () => null,
    getIdentityRaw: async () => null,
    putKeyBinding: async (b) => { calls.bindings.push(b); return { ok: true }; },
    // 2B final fix wave (I2): the seller's end, as Junction41 takes it (active, paused or suspended → ended).
    endContract: async (id, body) => {
      (calls.ends = calls.ends || []).push({ id, body });
      records.set(id, { ...records.get(id), state: 'ended', endReason: 'seller_revoked' });
      return records.get(id);
    },
    listContracts: async () => [],
    getContract: async (id) => records.get(id),
    acceptContract: async (id, body) => { calls.answers.push({ id, body }); return { id }; },
    getDataset: async (seller, id) => {
      calls.datasets.push([seller, id]);
      return { seller: SELLER, datasetId: id, fields: FIELDS, pricing: { currency: 'VRSCTEST', amount: '0.0001' }, contractTerms: terms, contractTermsHash: termsHash(terms) };
    },
  };
}

test('the runtime: a data seller accepts on its own datasets config and Junction41\'s record, and serves through the gate it was given', async () => {
  const sellerKey = testKey();
  const buyerKey = testKey();
  const client = runtimeClient({ sellerKey, buyerKey });
  const dir = await agentDir({ records: [catalogRecord()], local: [localEntry()] });
  const gate = createScanGate({ max: 1, queue: 0 });
  const NOW = Math.floor(Date.now() / 1000);
  const rt = createContractRuntime({
    iAddress: SELLER, address: sellerKey.address, key: keyOf(sellerKey), agentDir: dir,
    keystore: { isUnlocked: () => false }, client, chainvue: kc.j41Source(client), now: () => NOW, scanGate: gate,
    setIntervalFn: () => ({ unref() {} }), clearIntervalFn: () => {},
  });
  await rt.first;
  const intake = await require('../src/access-contract-intake').currentIntake({ store: rt.intakeStore, seller: SELLER, now: NOW });
  const req = await makeContractRequest({ buyer: BUYER, buyerKey, seller: SELLER, sellerIntakePub: intake.keypair.pub, listing: 'svc-data-1',
    kind: 'data', dataset: DATASET, mode: 'pass', price: '1', termsHash: termsHash(client.terms), pay: sellerKey.address, feePay: FEE, ts: NOW });
  client.records.set(req.record.id, req.record);
  assert.deepEqual(await rt.onContractEvent('contract.requested', req.record.id), { ok: true, action: 'accepted' });
  assert.deepEqual(client.calls.datasets, [[SELLER, DATASET]]);
  client.records.set(req.record.id, { ...req.record, state: 'active', credited: [] });
  await rt.onContractEvent('contract.active', req.record.id);
  // A sealed query, as the buyer sends it.
  const nonce = req.nonce;
  const kContract = rt.store.key(nonce, 'kContract');
  const keys = deriveDirectionKeys(kContract);
  const buyerSeed = Buffer.from(req.edPriv.export({ format: 'jwk' }).d, 'base64url');
  const sellerPub = Buffer.from(rt.store.get(nonce).sellerSigPk, 'hex');
  const window = new ReplayWindow(4096);
  let seq = 0;
  const ask = async () => {
    const reqId = crypto.randomBytes(8).toString('hex');
    const pt = { reqId, part: 0, last: true, method: 'POST', path: '/data/query', headers: {}, chunk: JSON.stringify(RED), kc: hex(keyConfirm(kContract, nonce, 'buyer')) };
    const f = sealFrame({ key: keys.b2s, signSecret: buyerSeed, header: { channel: nonce, dir: 'b2s', seq: seq++, requestId: reqId }, plaintext: Buffer.from(JSON.stringify(pt)) });
    const res = fakeRes();
    await rt.serve(nonce, `${encodeFrame(f)}\n`, res);
    return res.text.split('\n').filter((l) => l !== '' && l !== '{}').slice(0, -1)
      .map((l) => JSON.parse(Buffer.from(openFrame(decodeFrame(l), { key: keys.s2b, senderPub: sellerPub, window, expect: { channel: nonce, dir: 's2b' } }).plaintext).toString()));
  };
  const release = await gate.acquire(); // the door holds the dispatcher's one gate
  const busy = await ask();
  assert.deepEqual([busy[0].status, busy[0].reason], [503, 'dataset_busy']);
  release();
  const ok = await ask();
  assert.equal(ok[0].status, 200);
  assert.deepEqual(JSON.parse(ok.filter((m) => m.chunk !== undefined).map((m) => m.chunk).join('')), { rows: [row(1), row(2)], total: 2, nextOffset: null });
  assert.equal(ok.at(-1).receipt.unitsIn, 1);
  rt.stop();
});

test('the CLI starts a contract runtime for a data seller whose published catalog carries contract terms, with the dispatcher\'s one gate', async () => {
  process.env.NODE_ENV = 'test';
  const cli = require('../src/cli.js');
  const sellerKey = testKey();
  const client = runtimeClient({ sellerKey, buyerKey: testKey() });
  const agentInfo = { id: `data-rt-${process.pid}`, key: keyOf(sellerKey), iAddress: SELLER, address: sellerKey.address };
  const state = { agents: [agentInfo], _testAgentSession: { client }, emitEvent: () => {} };
  const dir = path.join(TEST_HOME, '.j41', 'dispatcher', 'agents', agentInfo.id);
  fs.mkdirSync(path.join(dir, 'datasets'), { recursive: true });
  const noTerms = { identity: { name: 'seller', identityaddress: SELLER, contentmultimap: {} } };
  assert.equal(cli.ensureContractRuntime(state, agentInfo, noTerms), false, 'no terms on chain and no catalog: no runtime');
  await agentDir({ records: [catalogRecord()], local: [localEntry()] }, dir);
  assert.equal(cli.ensureContractRuntime(state, agentInfo, noTerms), true, 'its catalog sells a dataset by contract');
  const readers = state.datasetReaders;
  assert.ok(readers && readers.scanGate && readers.countCache, 'the dispatcher\'s readers were made once, on the state');
  const rt = state.contractRuntimes.get(agentInfo.id);
  await rt.first;
  rt.stop();
});

// ── fix round 1 ─────────────────────────────────────────────────────────────────────────────────────────────────────

const strictUtf8 = (text) => {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(text, 'utf8')) === text; } catch { return false; }
};
/** A promise, or 'hung' when it has not settled within ms. */
const within = (p, ms) => Promise.race([p, new Promise((r) => { setTimeout(() => r('hung'), ms).unref(); })]);

test('fix round 1 (I1): a throw after the answer (sealing it or settling it) releases the query\'s hold: with concurrent 1 the next query is served', async () => {
  for (const where of ['seal', 'settle']) {
    const b = await dataServed({ concurrent: 1 });
    const store = b.w.store;
    const reserve = store.reserve.bind(store);
    const update = store.update.bind(store);
    let armed = where;
    store.reserve = (...a) => {
      if (a[2] === 's2b' && armed === 'seal') { armed = null; throw new Error('the disk is full'); }
      if (a[2] === 's2b' && armed === 'settle') armed = 'settle-next'; // the answer is sealed: the next write is the settle
      return reserve(...a);
    };
    store.update = (...a) => {
      if (armed === 'settle-next') { armed = null; throw new Error('the disk is full'); }
      return update(...a);
    };
    const first = await b.query(RED);
    assert.deepEqual([first.outcome, first.receipt, b.ledger().calls || 0], ['error', null, 0], `${where}: the query that threw ends, unsettled`);
    const next = await within(b.query(RED), 5000);
    assert.notEqual(next, 'hung');
    assert.equal(next.status, 200, `${where}: the next query is served, not refused 429 concurrency`);
    assert.equal(next.receipt.calls, 1);
  }
});

test('fix round 1 (I2): a query waits for the gate at most the pool\'s 30 s; past it, 503 dataset_busy, not charged, and the late slot goes straight back', async () => {
  const { GATE_WAIT_MS } = require('../src/contract-data-handler');
  assert.equal(GATE_WAIT_MS, require('../src/access-contract-admission').QUEUE_WAIT_MS);
  assert.equal(GATE_WAIT_MS, 30_000);
  const gate = createScanGate({ max: 1, queue: 8 });
  const b = await dataServed({ gate, handlerOpts: { gateWaitMs: 40 } });
  const release = await gate.acquire(); // the door holds the one slot past the wait
  const r = await within(b.query(RED), 3000);
  release();
  assert.notEqual(r, 'hung', 'the wait is bounded');
  assert.deepEqual([r.refusal.status, r.refusal.reason, r.refusal.retryAfter], [503, 'dataset_busy', 5]);
  assert.deepEqual([r.receipt, b.ledger().calls || 0], [null, 0]);
  await settle();
  // The slot passed to the query that gave up, which handed it back: one slot, free again.
  const again = await within(b.query(RED), 3000);
  assert.equal(again.status, 200, 'the next query is served within its wait');
});

test('fix round 1 (I2): a buyer gone while the query waits for the gate: no scan, nothing sealed, no charge, the chain head unchanged; the next query settles in order', async () => {
  const gate = createScanGate({ max: 1, queue: 8 });
  const b = await dataServed({ gate });
  assert.equal((await b.query(RED)).status, 200);
  const head = b.ledger().lastReceiptHash;
  const release = await gate.acquire();
  const res = fakeRes();
  const pending = b.query(RED, { res });
  await settle();
  res.destroyed = true; // the relay drops the seller's connection: the buyer has gone
  const read = b.handler.stats.rowsRead;
  release();
  const gone = await pending;
  assert.deepEqual(gone.msgs, [], 'nothing is sealed for a buyer who has gone');
  assert.equal(b.handler.stats.rowsRead, read, 'the file is not scanned');
  const L = b.ledger();
  assert.deepEqual([L.calls, L.cumUnits, L.cumPriceSats, L.lastReceiptHash], [1, 1, '10000', head]);
  const next = await b.query(RED);
  assert.deepEqual([next.status, next.receipt.calls, next.receipt.cumUnits, next.receipt.prev], [200, 2, 2, head]);
});

test('fix round 1 (I2): a buyer gone just before settle: no receipt, no charge, the chain head unchanged; the next query settles in order', async () => {
  for (const mode of ['metered_term', 'pass']) {
    const b = await dataServed({ mode, dailyUnits: 2 });
    assert.equal((await b.query(RED)).status, 200);
    const head = b.ledger().lastReceiptHash;
    const res = fakeRes();
    const write = res.write;
    res.write = (c) => { const ok = write(c); res.destroyed = true; return ok; }; // the connection drops as the answer goes out
    const gone = await b.query(RED, { res });
    assert.equal(gone.status, 200, 'the answer went out before the buyer did');
    assert.equal(gone.receipt, null, 'no receipt');
    const L = b.ledger();
    assert.deepEqual([L.calls, L.cumUnits, L.daily.units, L.lastReceiptHash], [1, 1, 1, head], `${mode}: not charged, the chain where it was`);
    const next = await b.query(RED);
    assert.deepEqual([next.status, next.receipt.calls, next.receipt.cumUnits, next.receipt.prev], [200, 2, 2, head], `${mode}: the pass's cap was not spent either`);
  }
});

test('fix round 1 (M2): pieces() never cuts between the two halves of a character', () => {
  const { pieces } = require('../src/access-contract-serve');
  for (const text of ['\u{1F600}'.repeat(20000), `a${'\u{1F600}'.repeat(20000)}`, `ab${'\u{10348}'.repeat(30000)}`]) {
    const pcs = pieces(text);
    assert.ok(pcs.length >= 3);
    assert.equal(pcs.join(''), text);
    for (const p of pcs) assert.ok(strictUtf8(p), 'each piece is valid UTF-8 alone');
  }
});

test('fix round 1 (M2): an answer over 32 KB of non-BMP characters: each chunk is valid UTF-8 alone, and the chunks\' bytes hash to resultHash', async () => {
  for (const pad of ['', 'x', 'xy', 'xyz']) {
    const rows = Array.from({ length: 12 }, (_, i) => ({ id: i, color: 'red', name: `${pad}${'\u{1F600}'.repeat(900)}` }));
    const b = await dataServed({ rows });
    const r = await b.query(RED);
    const chunks = r.msgs.filter((m) => m.chunk !== undefined).map((m) => m.chunk);
    assert.ok(Buffer.byteLength(r.answerText, 'utf8') > 32 * 1024);
    assert.ok(chunks.length >= 3);
    for (const c of chunks) assert.ok(strictUtf8(c), `pad ${pad.length}: a chunk round-trips as UTF-8 on its own`);
    assert.equal(sha256hex(Buffer.concat(chunks.map((c) => Buffer.from(c, 'utf8')))), r.receipt.resultHash, 'the chunks\' bytes are the hashed bytes');
  }
});

test('fix round 1 (M1): the count is kept per file version, published fields and filter: page 2 and a repeat read only to the page\'s end; a change counts again', async () => {
  const b = await dataServed({ rows: Array.from({ length: 1000 }, (_, i) => row(i)), credited: '100' });
  const read = () => b.handler.stats.rowsRead;
  let at = read();
  const p1 = await b.query(RED);
  assert.equal(read() - at, 1000, 'the first page counts the whole file');
  at = read();
  const p2 = await b.query({ ...RED, offset: 100 });
  assert.deepEqual([p2.answer.rows.length, p2.answer.rows[0], p2.answer.total, p2.answer.nextOffset], [100, row(100), 1000, 200]);
  assert.equal(read() - at, 200, 'page 2 reads to its own end');
  at = read();
  const again = await b.query(RED);
  assert.equal(again.answerText, p1.answerText, 'the same answer, byte for byte');
  assert.equal(read() - at, 100, 'a repeat reads to its page\'s end');
  at = read();
  const past = await b.query({ ...RED, offset: 1000 });
  assert.deepEqual([past.answer.rows, past.answer.total, past.answer.nextOffset], [[], 1000, null]);
  assert.equal(read() - at, 0, 'a page past the known total reads nothing');
  at = read();
  await b.query({ where: [{ field: 'id', op: 'gte', value: 500 }] });
  assert.equal(read() - at, 1000, 'another filter is another count');
  fs.writeFileSync(b.ds.file, lines(Array.from({ length: 1001 }, (_, i) => row(i))));
  at = read();
  const changed = await b.query({ ...RED, offset: 100 });
  assert.deepEqual([changed.answer.total, changed.answer.nextOffset, read() - at], [1001, 200, 1001], 'a new file version is counted again');
  b.ds.fields = [...FIELDS, { name: 'extra', type: 'string' }];
  at = read();
  assert.equal((await b.query({ ...RED, offset: 100 })).answer.total, 1001);
  assert.equal(read() - at, 1001, 'new published fields are counted again');
});

test('fix round 1 (M1): the handler keeps its counts in the count cache it is given, under contract-query keys', async () => {
  const kept = new Map();
  const b = await dataServed({ handlerOpts: { countCache: { get: (k) => kept.get(k), set: (k, v) => { kept.set(k, v); } } } });
  assert.equal((await b.query(RED)).answer.total, 3);
  assert.deepEqual([...kept.values()], [3]);
  assert.ok([...kept.keys()][0].startsWith('contract-query|'), 'never a door key');
});

test('fix round 1 (M1): the dispatcher makes one count cache with its gate, and gives it to the door and to every data contract (cli.js)', () => {
  const cli = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8');
  const helper = cli.slice(cli.indexOf('function datasetReadersOf(state) {'), cli.indexOf('function datasetReadersOf(state) {') + 600);
  assert.match(helper, /countCache: createCountCache\(\)/);
  const door = cli.slice(cli.indexOf('setOrchardDoor(createOrchardDoor({'), cli.indexOf('setOrchardDoor(createOrchardDoor({') + 400);
  assert.match(door, /countCache: datasetReadersOf\(state\)\.countCache/);
  const ensure = cli.slice(cli.indexOf('function ensureContractRuntime(state, agentInfo, idRaw) {'), cli.indexOf('function datasetReadersOf(state) {'));
  assert.match(ensure, /countCache: datasetReadersOf\(state\)\.countCache/);
  const rt = fs.readFileSync(path.join(__dirname, '..', 'src', 'access-contract-runtime.js'), 'utf8');
  assert.match(rt, /createDataHandler\(\{[^}]*countCache[^}]*\}\)/);
});

test('fix round 1 (M3): a metered query is admitted only when the balance less what is held covers one unit price; short of it, 402 no_credit, not charged', async () => {
  // 1.5 unit prices: the first query holds one while it waits, which leaves half a unit price for the second.
  const gate = createScanGate({ max: 1, queue: 8 });
  const b = await dataServed({ credited: '0.00015', gate });
  const release = await gate.acquire();
  const first = b.query(RED);
  await settle();
  const second = b.query(RED);
  await settle();
  release();
  const [a, short] = await Promise.all([first, second]);
  assert.deepEqual([a.status, a.receipt.balance], [200, '0.00005']);
  assert.deepEqual(short.refusal && [short.refusal.status, short.refusal.reason], [402, 'no_credit']);
  assert.equal(short.receipt, null);
  const L = b.ledger();
  assert.deepEqual([L.calls, L.cumPriceSats], [1, '10000'], 'the balance is never overdrawn');
});

// 2B final fix wave (M4): the file's version is read again once the scan gate is held. A file replaced while a query
// waits for the gate is answered with its own total and nextOffset, never the new rows under the old file's count, and
// its count is kept under the new version.
test('M4: a query waiting for the gate while the file is replaced is answered with the new file\'s total and nextOffset', async () => {
  const gate = createScanGate({ max: 1, queue: 8 });
  const kept = new Map();
  const b = await dataServed({ gate, credited: '100', handlerOpts: { countCache: { get: (k) => kept.get(k), set: (k, v) => { kept.set(k, v); } } } });
  assert.equal((await b.query(RED)).answer.total, 3, 'the old version\'s count is kept');
  const hold = await gate.acquire();
  const pending = b.query(RED);
  for (let i = 0; i < 5; i += 1) await settle();
  fs.writeFileSync(`${b.ds.file}.new`, lines(Array.from({ length: 150 }, (_, i) => row(i))));
  fs.renameSync(`${b.ds.file}.new`, b.ds.file);
  hold();
  const a = (await pending).answer;
  assert.deepEqual([a.rows.length, a.total, a.nextOffset], [100, 150, 100]);
  assert.deepEqual([...kept.values()].sort((x, y) => x - y), [3, 150], 'the new count is kept under the new version, the old one untouched');
});

// ── 2B final fix wave (I1, I2): a dataset over the cap, retired or dropped answers 410 and ends its contract ──────────

const { MAX_DATASET_BYTES } = require('../src/dataset-door');

test('I1: a dataset file over 32 MB answers 410 dataset_too_large, not charged and not read; the runtime is told to end the contract', async () => {
  const told = [];
  const b = await dataServed({ handlerOpts: { onUnservable: (rec, why) => told.push([rec.nonce, why]) } });
  assert.equal((await b.query(RED)).status, 200);
  const read = b.handler.stats.rowsRead;
  fs.truncateSync(b.ds.file, MAX_DATASET_BYTES + 1); // sparse: nothing is written, the size alone refuses it
  const r = await b.query(RED);
  assert.deepEqual([r.outcome, r.status, r.answer.error], ['error', 410, 'dataset_too_large']);
  assert.match(r.answer.message, /32 MB/);
  assert.deepEqual([r.receipt.unitsIn, r.receipt.price], [0, '0'], 'not charged');
  assert.equal(b.handler.stats.rowsRead, read, 'the file was not read');
  assert.deepEqual(told, [[b.nonce, 'dataset_too_large']]);
  // At the cap it is still served (the cap is inclusive, as the door's).
  fs.truncateSync(b.ds.file, MAX_DATASET_BYTES);
  assert.notEqual((await b.query(RED)).status, 410);
});

test('I1: a file replaced by one over the cap while the query waits for the gate is refused under the gate, unread', async () => {
  const gate = createScanGate({ max: 1, queue: 4 });
  const told = [];
  const b = await dataServed({ gate, handlerOpts: { onUnservable: (rec, why) => told.push(why) } });
  const release = await gate.acquire();
  const pending = b.query(RED);
  await settle();
  fs.truncateSync(b.ds.file, MAX_DATASET_BYTES + 1);
  release();
  const r = await pending;
  assert.deepEqual([r.status, r.answer.error], [410, 'dataset_too_large']);
  assert.equal(b.handler.stats.rowsRead, 0);
  assert.deepEqual(told, ['dataset_too_large']);
});

test('I2: a retired or dropped dataset answers 410 dataset_retired and tells the runtime why', async () => {
  const told = [];
  const b = await dataServed({ handlerOpts: { onUnservable: (rec, why) => told.push(why) } });
  b.ds.status = 'retired';
  const r = await b.query(RED);
  assert.deepEqual([r.status, r.answer.error], [410, 'dataset_retired']);
  assert.match(r.answer.message, /the seller ends the contract/);
  assert.deepEqual(told, ['dataset_retired']);
  assert.equal(unservableReason(null), 'dataset_undeclared');
  assert.equal(unservableReason({ ...b.ds, status: 'retired' }), 'dataset_retired');
  assert.equal(unservableReason({ ...b.ds, status: 'active' }), null);
  assert.equal(unservableReason({ ...b.ds, status: 'active', file: path.join(tmp(), 'missing.jsonl') }), 'dataset_unavailable', 'a file missing now is a 503, not an end');
  // A handler whose onUnservable throws still answers.
  const bad = createDataHandler({ datasets: () => null, scanGate: createScanGate(), onUnservable: () => { throw new Error('boom'); } });
  assert.equal((await bad.answer({ nonce: b.nonce, kind: 'data', datasetId: DATASET }, JSON.stringify(RED))).status, 410);
});

test('I1: the 504 no longer tells the buyer to narrow the filter (the time is the file\'s to read)', async () => {
  let t = 1_800_000_000_000;
  const b = await dataServed({ rows: Array.from({ length: 50 }, (_, i) => row(i)), now: () => { t += 1000; return t; }, timeoutMs: 20_000 });
  const r = await b.query(RED);
  assert.equal(r.answer.error, 'query_timeout');
  assert.doesNotMatch(r.answer.message, /narrow/i);
  assert.match(r.answer.message, /20 s/);
});

/** A data seller's runtime over a fake Junction41, its agent directory, and contracts opened and queried on it. */
async function runtimeWorld() {
  const sellerKey = testKey();
  const buyerKey = testKey();
  const client = runtimeClient({ sellerKey, buyerKey });
  const dir = await agentDir({ records: [catalogRecord()], local: [localEntry()] });
  const NOW = Math.floor(Date.now() / 1000);
  const rt = createContractRuntime({
    iAddress: SELLER, address: sellerKey.address, key: keyOf(sellerKey), agentDir: dir,
    keystore: { isUnlocked: () => false }, client, chainvue: kc.j41Source(client), now: () => NOW, scanGate: createScanGate(),
    setIntervalFn: () => ({ unref() {} }), clearIntervalFn: () => {},
  });
  await rt.first;
  const intake = await require('../src/access-contract-intake').currentIntake({ store: rt.intakeStore, seller: SELLER, now: NOW });
  const request = async () => {
    const req = await makeContractRequest({ buyer: BUYER, buyerKey, seller: SELLER, sellerIntakePub: intake.keypair.pub, listing: 'svc-data-1',
      kind: 'data', dataset: DATASET, mode: 'pass', price: '1', termsHash: termsHash(client.terms), pay: sellerKey.address, feePay: FEE, ts: NOW });
    client.records.set(req.record.id, req.record);
    return req;
  };
  const open = async () => {
    const req = await request();
    assert.deepEqual(await rt.onContractEvent('contract.requested', req.record.id), { ok: true, action: 'accepted' });
    client.records.set(req.record.id, { ...req.record, state: 'active', credited: [] });
    await rt.onContractEvent('contract.active', req.record.id);
    return req;
  };
  let seq = 0;
  const ask = async (req) => {
    const kContract = rt.store.key(req.nonce, 'kContract');
    const keys = deriveDirectionKeys(kContract);
    const buyerSeed = Buffer.from(req.edPriv.export({ format: 'jwk' }).d, 'base64url');
    const reqId = crypto.randomBytes(8).toString('hex');
    const pt = { reqId, part: 0, last: true, method: 'POST', path: '/data/query', headers: {}, chunk: JSON.stringify(RED), kc: hex(keyConfirm(kContract, req.nonce, 'buyer')) };
    const f = sealFrame({ key: keys.b2s, signSecret: buyerSeed, header: { channel: req.nonce, dir: 'b2s', seq: seq++, requestId: reqId }, plaintext: Buffer.from(JSON.stringify(pt)) });
    const res = fakeRes();
    await rt.serve(req.nonce, `${encodeFrame(f)}\n`, res);
    const sellerPub = Buffer.from(rt.store.get(req.nonce).sellerSigPk, 'hex');
    const window = new ReplayWindow(4096);
    return res.text.split('\n').filter((l) => l !== '' && l !== '{}').slice(0, -1)
      .map((l) => JSON.parse(Buffer.from(openFrame(decodeFrame(l), { key: keys.s2b, senderPub: sellerPub, window, expect: { channel: req.nonce, dir: 's2b' } }).plaintext).toString()));
  };
  return { rt, client, dir, NOW, request, open, ask, ends: () => (client.calls.ends || []).length };
}

test('N2 wiring: a trailing comma in agent-config.json and a query, and an unreadable catalog at a sweep: no contract ends', async () => {
  const { rt, client, dir, request, open, ask, ends } = await runtimeWorld();
  const a = await open();
  const b = await open();
  const ledger = () => JSON.stringify([rt.store.get(a.nonce).ledger, rt.store.get(b.nonce).ledger]);
  const before = ledger();
  for (const [what, file, body] of UNREADABLE) {
    const p = path.join(dir, file);
    const good = fs.readFileSync(p);
    if (body === null) fs.rmSync(p); else fs.writeFileSync(p, body);
    const r = await ask(a);
    assert.deepEqual([r[0].status, r[0].reason], [503, 'dataset_unavailable'], what);
    assert.ok(r.every((m) => !m.receipt), `${what}: no receipt, nothing charged`);
    assert.equal(ledger(), before, what);
    await settle();
    const n = await rt.reconcile();
    assert.equal(ends(), 0, `${what}: no end`);
    for (const x of [a, b]) assert.deepEqual([rt.store.get(x.nonce).state, rt.store.get(x.nonce).sellerEnd], ['active', undefined], what);
    assert.ok(n === undefined || n.ended === 0);
    fs.writeFileSync(p, good);
  }
  // A request that comes while it cannot be read is not refused for good: it is answered once it can.
  const p = path.join(dir, CONFIG);
  const good = fs.readFileSync(p);
  for (const [file, body] of [[p, '{"datasets":[,]}'], [path.join(dir, CATALOG), '{']]) {
    const was = fs.readFileSync(file);
    fs.writeFileSync(file, body);
    const req = await request();
    assert.deepEqual(await rt.onContractEvent('contract.requested', req.record.id), { ok: false, reason: 'dataset_unavailable' });
    assert.equal(rt.store.has(req.nonce), false, 'nothing is kept');
    fs.writeFileSync(file, was);
    assert.deepEqual(await rt.onContractEvent('contract.requested', req.record.id), { ok: true, action: 'accepted' });
  }
  fs.writeFileSync(p, good);
  assert.equal((await ask(a))[0].status, 200, 'and the contract serves again');
  // The published copy missing: the same, and no new contract is sold on it meanwhile. The seller's file is not needed.
  fs.rmSync(path.join(dir, 'apples.json'));
  assert.equal((await ask(b))[0].status, 200);
  fs.renameSync(copyDir(dir), `${copyDir(dir)}0`);
  assert.deepEqual((await ask(b))[0].reason, 'dataset_unavailable');
  await rt.reconcile();
  const held = await request();
  assert.equal((await rt.onContractEvent('contract.requested', held.record.id)).reason, 'dataset_unavailable');
  assert.equal(ends(), 0);
  rt.stop();
});

test('I2 wiring: in the runtime, a query on a retired dataset ends the contract (one seller end), and a dropped one is ended by the reconcile sweep', async () => {
  const { rt, client, dir, NOW, request, open, ask } = await runtimeWorld();
  const a = await open();
  // Retired in agent-config.json (no restart): the next query is 410 and ends the contract at once.
  fs.writeFileSync(path.join(dir, 'agent-config.json'), JSON.stringify({ datasets: [localEntry({ status: 'retired' })] }));
  const r = await ask(a);
  assert.equal(r[0].status, 410);
  for (let i = 0; i < 200 && !(client.calls.ends || []).length; i += 1) await settle();
  assert.equal(client.calls.ends.length, 1);
  assert.equal(client.calls.ends[0].body.text, `J41-CONTRACT-END|v:1|Nonce:${a.nonce}|By:seller|Reason:seller_revoked|Ts:${NOW}`);
  await rt.reconcile();
  assert.equal(client.calls.ends.length, 1, 'once');
  assert.equal(rt.store.get(a.nonce).state, 'ended');
  // Served again, another contract; then an edition is published that is over the cap, without contract terms: the sweep
  // ends it, no query needed, and a new request on it is refused at accept.
  fs.writeFileSync(path.join(dir, 'agent-config.json'), JSON.stringify({ datasets: [localEntry()] }));
  const c = await open();
  const catalog = path.join(dir, 'datasets', 'catalog.json');
  const meta = path.join(copyDir(dir), 'meta.json');
  const rows = path.join(copyDir(dir), 'rows.jsonl');
  const before = new Map([catalog, meta, rows].map((f) => [f, fs.readFileSync(f)]));
  fs.truncateSync(rows, MAX_DATASET_BYTES + 1);
  fs.writeFileSync(meta, JSON.stringify({ ...JSON.parse(before.get(meta)), bytes: MAX_DATASET_BYTES + 1 }));
  const { contractTerms, ...large } = catalogRecord({ bytes: MAX_DATASET_BYTES + 1 }); // eslint-disable-line no-unused-vars
  fs.writeFileSync(catalog, JSON.stringify({ v: 1, datasets: [large] }));
  await rt.reconcile();
  assert.equal(rt.store.get(c.nonce).sellerEnd.why, 'dataset_too_large');
  const refused = await request();
  assert.equal((await rt.onContractEvent('contract.requested', refused.record.id)).reason, 'dataset_too_large');
  client.records.delete(refused.record.id);
  for (const [f, bytes] of before) fs.writeFileSync(f, bytes);
  // Back in agent-config.json, another contract; then dropped from it (a config load): the sweep ends it too.
  fs.writeFileSync(path.join(dir, 'agent-config.json'), JSON.stringify({ datasets: [localEntry()] }));
  const b = await open();
  fs.writeFileSync(path.join(dir, 'agent-config.json'), JSON.stringify({ datasets: [] }));
  await rt.reconcile();
  assert.equal(client.calls.ends.length, 3);
  assert.equal(client.calls.ends[2].id, b.record.id);
  assert.equal(rt.store.get(b.nonce).sellerEnd.why, 'dataset_undeclared');
  rt.stop();
});
