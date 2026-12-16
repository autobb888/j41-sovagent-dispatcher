'use strict';
// Stage 1C Task 8: the seller serves sealed contract calls on POST /j41/contract/:nonce (map §3.3, §3.4): the relay's
// HMAC before anything else, the contract's state, frames opened and reassembled, replays answered with a resync
// floor, the ledger and checkpoint bound, the upstream call, response frames, a content-free receipt and the outcome.
const test = require('node:test');
const assert = require('node:assert/strict');
require('./helpers/all-contract-modes'); // these contracts are metered
const crypto = require('node:crypto');

const { createServeEngine, handleContractPost, OUTCOME_OF } = require('../src/access-contract-serve');
const { sealFrame, openFrame, verifyFrank, ReplayWindow, deriveDirectionKeys, MAX_FRAME_PLAINTEXT } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/index.js');
const { encodeFrame, decodeFrame } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/wire.js');
const { keyConfirm } = require('@junction41/sovagent-sdk/dist/contracts/keys.js');
const { world, SELLER } = require('./helpers/seller-world');

const TX = 'cc'.repeat(32);
const hex = (b) => Buffer.from(b).toString('hex');
const UPSTREAM_TEXT = 'hello there';
const okUpstream = (calls) => async (c) => {
  calls.push(c);
  return { status: 200, headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({ choices: [{ message: { role: 'assistant', content: UPSTREAM_TEXT } }] })) };
};

/** A fake http.ServerResponse that keeps what was written. */
function fakeRes() {
  const r = { status: null, headers: null, text: '', headersSent: false, writableEnded: false };
  r.writeHead = (s, h) => { r.status = s; r.headers = h; r.headersSent = true; return r; };
  r.write = (c) => { r.text += String(c); return true; };
  r.end = (c) => { if (c) r.text += String(c); r.writableEnded = true; };
  return r;
}

/** An active contract on the seller, and a buyer that seals requests to it and opens the answers. */
async function served({ mode = 'metered_term', credited = '5', unitPrice = '0.0001', upstream = null, state = 'active', now, dailyUnits = null, txCheck = null, opts = {} } = {}) {
  const w = await world({ txCheck, maxContracts: 5, listingOver: { terms: { capacity: { maxContracts: 5, maxConcurrent: 2 }, unitPrice, tokenizer: 'j41-utf8-4',
    fairUse: { rps: 1000, concurrent: 64, dailyUnits } } } });
  const req = await w.request({ mode });
  await w.engine.onContractRequested(req.record.id);
  w.records.set(req.record.id, { ...w.records.get(req.record.id), state, credited: credited ? [{ txid: TX, kind: 'initial', amount: credited }] : [] });
  await w.engine.onContractEvent('contract.active', req.record.id);
  const nonce = req.nonce;
  const kContract = w.store.key(nonce, 'kContract');
  const keys = deriveDirectionKeys(kContract);
  const sellerPub = Buffer.from(w.store.get(nonce).sellerSigPk, 'hex');
  const buyerSeed = Buffer.from(req.edPriv.export({ format: 'jwk' }).d, 'base64url');
  const calls = [];
  const engine = createServeEngine({
    seller: SELLER, store: w.store, client: w.client, log: () => {}, now,
    upstreamConfig: () => ({ endpointUrl: 'https://model.example/v1' }),
    upstream: upstream || okUpstream(calls), crediting: (n) => w.engine.crediting(n), ...opts,
  });
  const b = { w, req, nonce, kContract, keys, sellerPub, buyerSeed, calls, engine, seq: 0, window: new ReplayWindow(4096), confirmed: false };
  /** Seal one request's parts (part 0 carries method, path and headers). */
  b.frames = (parts, { reqId = crypto.randomBytes(8).toString('hex'), channel = nonce, kc = !b.confirmed, seqs = null } = {}) => parts.map((p, i) => {
    const pt = { reqId, part: i, last: i === parts.length - 1, ...p };
    if (i === 0 && kc) pt.kc = hex(keyConfirm(kContract, nonce, 'buyer'));
    const seq = seqs ? seqs[i] : b.seq++;
    return sealFrame({ key: keys.b2s, signSecret: buyerSeed, header: { channel, dir: 'b2s', seq, requestId: reqId }, plaintext: Buffer.from(JSON.stringify(pt)) });
  });
  b.chat = (content = 'hi there', more = {}) => [{ method: 'POST', path: '/v1/chat/completions', headers: {}, chunk: JSON.stringify({ model: 'm', messages: [{ role: 'user', content }] }), ...more }];
  /** Post frames; open every answer frame as the buyer would. */
  b.post = async (frames) => {
    const res = fakeRes();
    await engine.serve(nonce, `${frames.map(encodeFrame).join('\n')}\n`, res);
    const lines = res.text.split('\n').filter((l) => l !== '' && l !== '{}');
    const outcome = JSON.parse(lines.pop()).o;
    const opened = lines.map((l) => {
      const f = decodeFrame(l);
      const o = openFrame(f, { key: keys.s2b, senderPub: sellerPub, window: b.window, expect: { channel: nonce, dir: 's2b' } });
      return { f, kf: o.kf, plaintext: o.plaintext, msg: JSON.parse(Buffer.from(o.plaintext).toString('utf8')) };
    });
    if (opened.length) b.confirmed = true;
    return { res, outcome, opened, msgs: opened.map((x) => x.msg) };
  };
  b.call = (content, more) => b.post(b.frames(b.chat(content, more)));
  return b;
}

test('the route: an unknown nonce is 404 and a bad HMAC is 401, both before any crypto runs', async () => {
  const served_ = [];
  const lookup = (nonce) => (nonce === 'bb'.repeat(32) ? null : { secret: 'shh', serve: async () => { served_.push(1); } });
  const verify = (body, headers, secret) => secret === 'shh' && headers['x-good'] === '1';
  const unknown = fakeRes();
  await handleContractPost({ nonce: 'bb'.repeat(32), body: 'x\n', headers: { 'x-good': '1' }, res: unknown, lookup, verify });
  assert.equal(unknown.status, 404);
  const bad = fakeRes();
  await handleContractPost({ nonce: 'aa'.repeat(32), body: 'x\n', headers: {}, res: bad, lookup, verify });
  assert.equal(bad.status, 401);
  const notHex = fakeRes();
  await handleContractPost({ nonce: '../etc', body: 'x\n', headers: { 'x-good': '1' }, res: notHex, lookup, verify });
  assert.equal(notHex.status, 404);
  assert.deepEqual(served_, [], 'nothing was decoded or served');
  const good = fakeRes();
  await handleContractPost({ nonce: 'aa'.repeat(32), body: 'x\n', headers: { 'x-good': '1' }, res: good, lookup, verify });
  assert.deepEqual(served_, [1]);
});

test('a call is served: response frames bind the request commit, then a content-free receipt, then the outcome', async () => {
  const b = await served();
  const frames = b.frames(b.chat('hi there'));
  const r = await b.post(frames);
  assert.equal(r.outcome, 'ok');
  assert.equal(r.res.status, 200);
  assert.equal(b.calls.length, 1);
  assert.equal(JSON.parse(b.calls[0].body.toString()).messages[0].content, 'hi there');
  const [head, ...rest] = r.msgs;
  assert.equal(head.status, 200);
  assert.equal(head.reqCommit, frames[0].header.commit);
  assert.equal(head.part, 0);
  const content = r.msgs.filter((m) => m.chunk !== undefined).map((m) => m.chunk).join('');
  assert.equal(JSON.parse(content).choices[0].message.content, UPSTREAM_TEXT);
  const receipt = rest.at(-1);
  assert.deepEqual(Object.keys(receipt).sort(), ['receipt', 'reqCommit', 'reqId']);
  // 'hi there' is 8 UTF-8 bytes → 2 units in; 'hello there' 11 bytes → 3 units out (j41-utf8-4).
  assert.deepEqual(receipt.receipt, { unitsIn: 2, unitsOut: 3, price: '0.0005', cumUnits: 5, cumPrice: '0.0005', balance: '4.9995', calls: 1, prev: '0'.repeat(64) });
  // A third party verifies the receipt alone, without the answer or the direction key.
  const last = r.opened.at(-1);
  verifyFrank(last.f, b.sellerPub, last.kf, last.plaintext);
  assert.ok(r.opened.every((o) => o.f.header.requestId === frames[0].header.requestId));
});

test('the receipt totals rise by exactly each call\'s units', async () => {
  const b = await served();
  const one = (await b.call('abcd')).msgs.at(-1).receipt; // 1 unit in, 3 out
  const two = (await b.call('abcdefgh')).msgs.at(-1).receipt; // 2 in, 3 out
  assert.equal(one.cumUnits, 4);
  assert.equal(two.cumUnits, 4 + 5);
  assert.equal(two.cumPrice, '0.0009');
  assert.equal(b.w.store.get(b.nonce).ledger.cumUnits, 9);
});

test('a 3-frame request is reassembled; a missing middle part is refused', async () => {
  const b = await served();
  const body = JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'abcdefghijkl' }] });
  const parts = [{ method: 'POST', path: '/v1/chat/completions', headers: {}, chunk: body.slice(0, 10) }, { chunk: body.slice(10, 30) }, { chunk: body.slice(30) }];
  const ok = await b.post(b.frames(parts));
  assert.equal(ok.outcome, 'ok');
  assert.equal(b.calls[0].body.toString(), body);
  const frames = b.frames(parts);
  const gap = await b.post([frames[0], frames[2]]);
  assert.equal(gap.outcome, 'error');
  assert.deepEqual(gap.msgs.map((m) => [m.status, m.reason]), [[400, 'incomplete_request']]);
  assert.equal(b.calls.length, 1, 'nothing forwarded');
});

test('a replayed frame is refused with a resync floor; a cross-channel frame is refused', async () => {
  const b = await served();
  const frames = b.frames(b.chat());
  await b.post(frames);
  const again = await b.post(frames);
  assert.equal(again.outcome, 'error');
  assert.equal(again.msgs[0].reason, 'replay');
  assert.equal(again.msgs[0].resync.floor, b.seq, 'the next sequence the seller accepts');
  const other = await b.post(b.frames(b.chat(), { channel: 'ee'.repeat(32) }));
  assert.deepEqual(other.msgs.map((m) => m.reason), ['wrong_channel']);
  assert.equal(b.calls.length, 1);
});

test('key confirmation: the first frame must carry the buyer\'s keyConfirm; once a frame is opened it need not', async () => {
  const b = await served();
  const missing = await b.post(b.frames(b.chat(), { kc: false }));
  assert.deepEqual(missing.msgs.map((m) => m.reason), ['key_confirm']);
  assert.ok(missing.msgs[0].kc, 'the seller confirms its own key while it has opened nothing');
  assert.equal(missing.msgs[0].kc, hex(keyConfirm(b.kContract, b.nonce, 'seller')));
  const ok = await b.post(b.frames(b.chat(), { kc: true }));
  assert.equal(ok.outcome, 'ok');
  assert.equal((await b.post(b.frames(b.chat(), { kc: false }))).outcome, 'ok');
});

test('state: a paused, suspended or ended contract serves no content (an ended one takes control frames only)', async () => {
  for (const state of ['paused', 'suspended', 'accepted', 'ended']) {
    const b = await served();
    b.w.store.update(b.nonce, (r) => { r.state = state; });
    const r = await b.call();
    assert.equal(r.outcome, 'error', state);
    assert.deepEqual(r.msgs.map((m) => [m.status, m.reason]), [[409, `contract_${state}`]], state);
    assert.equal(b.calls.length, 0);
  }
});

test('no credit: a metered contract at zero balance answers a sealed 402, and no call is forwarded', async () => {
  const b = await served({ credited: '0.0005' });
  assert.equal((await b.call('hi there')).outcome, 'ok'); // 5 units = 0.0005: balance 0
  const r = await b.call('again');
  assert.equal(r.outcome, 'no_credit');
  assert.deepEqual(r.msgs.map((m) => [m.status, m.reason]), [[402, 'no_credit']]);
  assert.equal(b.calls.length, 1);
});

test('a model outage is a sealed 503 and charges nothing; the server does not crash', async () => {
  const b = await served({ upstream: async () => { throw new Error('connect ECONNREFUSED'); } });
  const r = await b.call();
  assert.equal(r.outcome, 'error');
  assert.deepEqual(r.msgs.map((m) => [m.status, m.reason]), [[503, 'upstream_unavailable']]);
  assert.equal(b.w.store.get(b.nonce).ledger.cumUnits || 0, 0);
});

test('the checkpoint bound: 200 calls without a checkpoint, then checkpoint_required', async () => {
  const b = await served({ credited: '100' });
  b.w.store.update(b.nonce, (r) => { r.ledger.uncheckpointed = { calls: 200, priceSats: '0', since: Date.now() }; });
  const r = await b.call();
  assert.equal(r.outcome, 'checkpoint_required');
  assert.deepEqual(r.msgs.map((m) => [m.status, m.reason]), [[409, 'checkpoint_required']]);
  b.w.store.update(b.nonce, (r2) => { r2.ledger.uncheckpointed = { calls: 199, priceSats: '0', since: Date.now() }; });
  assert.equal((await b.call()).outcome, 'ok');
});

test('the checkpoint bound: 20 minutes, or 10% of deposits, without a checkpoint', async () => {
  let t = 1_800_000_000_000;
  const b = await served({ credited: '1', now: () => t });
  b.w.store.update(b.nonce, (r) => { r.ledger.uncheckpointed = { calls: 1, priceSats: '0', since: t - 20 * 60_000 }; });
  assert.equal((await b.call()).outcome, 'checkpoint_required');
  b.w.store.update(b.nonce, (r) => { r.ledger.uncheckpointed = { calls: 1, priceSats: String(10_000_000), since: t }; });
  assert.equal((await b.call()).outcome, 'checkpoint_required', '0.1 of 1 deposited');
  b.w.store.update(b.nonce, (r) => { r.ledger.uncheckpointed = { calls: 1, priceSats: String(9_999_999), since: t - 20 * 60_000 + 1 }; });
  assert.equal((await b.call()).outcome, 'ok');
});

test('the outcome line matches the sealed status', () => {
  assert.deepEqual(Object.fromEntries([200, 429, 402, 'checkpoint_required', 503, 400, 409].map((s) => [s, OUTCOME_OF(s)])),
    { 200: 'ok', 429: 'busy', 402: 'no_credit', checkpoint_required: 'checkpoint_required', 503: 'error', 400: 'error', 409: 'error' });
});

test('frames of two requests in one body, or one frame twice, are refused', async () => {
  const b = await served();
  const a = b.frames(b.chat());
  const c = b.frames(b.chat());
  assert.deepEqual((await b.post([a[0], c[0]])).msgs.map((m) => m.reason), ['incomplete_request']);
  const d = b.frames(b.chat());
  const twice = await b.post([d[0], d[0]]);
  assert.deepEqual(twice.msgs.map((m) => m.reason), ['replay']);
  assert.equal(b.calls.length, 0);
});

test('a restart treats every reserved sequence as seen: an old frame is refused, with the ceiling as the floor', async () => {
  const b = await served();
  const old = b.frames(b.chat());
  await b.post(old);
  assert.equal(b.w.store.get(b.nonce).ceilings[b.nonce].b2s, 1024, 'the block is reserved before the frame counts');
  b.w.store.flush();
  const { createContractStore } = require('../src/access-contract-store');
  const store2 = createContractStore(b.w.dir, { keystore: { isUnlocked: () => false } });
  const engine2 = createServeEngine({ seller: SELLER, store: store2, client: b.w.client, log: () => {},
    upstreamConfig: () => ({ endpointUrl: 'https://model.example/v1' }), upstream: okUpstream(b.calls) });
  b.engine = engine2;
  b.post = ((post) => async (frames) => {
    const res = fakeRes();
    await engine2.serve(b.nonce, `${frames.map(encodeFrame).join('\n')}\n`, res);
    return res;
  })(b.post);
  const res = await b.post(old);
  const lines = res.text.split('\n').filter((l) => l !== '');
  assert.equal(JSON.parse(lines.at(-1)).o, 'error');
  const f = decodeFrame(lines[0]);
  const msg = JSON.parse(Buffer.from(openFrame(f, { key: b.keys.s2b, senderPub: b.sellerPub, window: b.window, expect: { channel: b.nonce, dir: 's2b' } }).plaintext).toString());
  assert.deepEqual([msg.reason, msg.resync.floor], ['replay', 1024]);
  b.seq = 1024;
  const res2 = await b.post(b.frames(b.chat(), { kc: false }));
  assert.equal(JSON.parse(res2.text.split('\n').filter((l) => l !== '').at(-1)).o, 'ok', 'the next call above the floor is served');
});

test('an upstream answer of 400 or more is forwarded but not charged', async () => {
  const b = await served({ upstream: async () => ({ status: 400, headers: {}, body: Buffer.from(JSON.stringify({ error: { message: 'bad model name' } })) }) });
  const r = await b.call('a long prompt that would cost something');
  assert.equal(r.outcome, 'error');
  assert.equal(r.msgs[0].status, 400);
  assert.deepEqual(r.msgs.at(-1).receipt, { unitsIn: 0, unitsOut: 0, price: '0', cumUnits: 0, cumPrice: '0', balance: '5', calls: 1, prev: '0'.repeat(64) });
});

test('a pass is not charged per unit', async () => {
  const b = await served({ mode: 'pass' });
  const r = await b.call('hi there');
  assert.equal(r.outcome, 'ok');
  assert.deepEqual(r.msgs.at(-1).receipt, { unitsIn: 2, unitsOut: 3, price: '0', cumUnits: 5, cumPrice: '0', balance: '5', calls: 1, prev: '0'.repeat(64) });
});

// ---- 8b: terms, reserve-then-settle, streams, keep-alive, the pass cap, the real upstream ----

const deferred = () => { let resolve; const promise = new Promise((r) => { resolve = r; }); return { promise, resolve }; };
const chatWith = (b, extra) => [{ method: 'POST', path: '/v1/chat/completions', headers: {}, chunk: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi there' }], ...extra }) }];

test('the agreed terms are the record\'s, kept at accept: a later listing change does not reprice the contract', async () => {
  const b = await served({ unitPrice: '0.0002' });
  assert.equal(b.w.store.get(b.nonce).terms.unitPrice, '0.0002');
  b.w.store.update(b.nonce, () => {}); // the live listing is never read on the call path
  const r = await b.call('hi there');
  assert.equal(r.msgs.at(-1).receipt.price, '0.001', '5 units at 0.0002');
});

test('reserve-then-settle: a call holds its worst case, so a concurrent call cannot spend the same balance', async () => {
  const gate = deferred();
  const calls = [];
  const b = await served({ credited: '0.01', upstream: async (c) => { calls.push(c); if (calls.length === 1) await gate.promise; return okUpstream([])(c); } });
  const first = b.post(b.frames(chatWith(b, { max_tokens: 98 }))); // 2 in + 98 out = 100 units = all 0.01
  await new Promise((r) => setImmediate(r));
  const second = await b.post(b.frames(chatWith(b, { max_tokens: 5 })));
  assert.deepEqual(second.msgs.map((m) => [m.status, m.reason]), [[402, 'no_credit']]);
  gate.resolve();
  assert.equal((await first).outcome, 'ok');
  const third = await b.post(b.frames(chatWith(b, { max_tokens: 5 })));
  assert.equal(third.outcome, 'ok', 'the first call settled at 5 units, releasing the rest');
  assert.equal(calls.length, 2);
});

test('reserve-then-settle: a small declared max_tokens holds little, so two calls run at once', async () => {
  const gate = deferred();
  const calls = [];
  const b = await served({ credited: '0.01', upstream: async (c) => { calls.push(c); if (calls.length === 1) await gate.promise; return okUpstream([])(c); } });
  const first = b.post(b.frames(chatWith(b, { max_tokens: 10 }))); // holds 12 of 100 units
  await new Promise((r) => setImmediate(r));
  const second = await b.post(b.frames(chatWith(b, { max_completion_tokens: 10 })));
  assert.equal(second.outcome, 'ok');
  gate.resolve();
  assert.equal((await first).outcome, 'ok');
});

test('review M2: a call with no max_tokens reserves the model\'s full output, so concurrent undeclared calls cannot overrun the balance', async () => {
  const gate = deferred();
  const calls = [];
  const b = await served({ credited: '0.05', upstream: async (c) => { calls.push(c); if (calls.length === 1) await gate.promise; return okUpstream([])(c); } });
  const first = b.post(b.frames(chatWith(b, {}))); // 500 units of credit; the model may answer far past 256 tokens
  await new Promise((r) => setImmediate(r));
  let second;
  try { second = await b.post(b.frames(chatWith(b, {}))); } finally { gate.resolve(); }
  assert.deepEqual(second.msgs.map((m) => [m.status, m.reason]), [[402, 'no_credit']], 'the first holds the model\'s whole output');
  assert.equal((await first).outcome, 'ok', 'and is never cut: nothing is sent upstream as max_tokens');
  assert.equal(calls.length, 1);
  assert.equal(JSON.parse(calls[0].body.toString()).max_tokens, undefined);
});

test('review M2: the operator\'s maxOutputTokens for the model is what an undeclared call reserves', async () => {
  const gate = deferred();
  const calls = [];
  const b = await served({ credited: '0.05', upstream: async (c) => { calls.push(c); if (calls.length === 1) await gate.promise; return okUpstream([])(c); },
    opts: { upstreamConfig: () => ({ endpointUrl: 'https://model.example/v1', maxOutputTokens: 100 }) } });
  const first = b.post(b.frames(chatWith(b, {}))); // holds 2 + 100 of 500 units
  await new Promise((r) => setImmediate(r));
  let second;
  try { second = await b.post(b.frames(chatWith(b, {}))); } finally { gate.resolve(); }
  assert.equal(second.outcome, 'ok');
  assert.equal((await first).outcome, 'ok');
});

test('a stream is sealed in batches: 4 KB flushes at once, a pause flushes after the batch time, the end is last', async () => {
  const big = 'x'.repeat(5000);
  const stream = async function* () { yield Buffer.from('a'); await new Promise((r) => setTimeout(r, 120)); yield Buffer.from(big); yield Buffer.from('tail'); };
  const b = await served({ upstream: async () => ({ status: 200, headers: { 'content-type': 'text/event-stream' }, body: stream() }), opts: { batchMs: 40 } });
  const r = await b.call();
  const content = r.msgs.filter((m) => m.chunk !== undefined);
  assert.deepEqual(content.map((m) => [m.part, m.last, m.chunk.length]), [[0, false, 1], [1, false, 5000], [2, true, 4]]);
  assert.equal(content[0].status, 200);
  assert.equal(content[0].headers['content-type'], 'text/event-stream');
  assert.equal(r.outcome, 'ok');
});

test('keep-alive: while the model is silent the seller writes {} lines, so the relay does not drop it', async () => {
  const b = await served({ upstream: async (c) => { await new Promise((r) => setTimeout(r, 90)); return okUpstream([])(c); }, opts: { keepAliveMs: 20 } });
  const res = fakeRes();
  await b.engine.serve(b.nonce, `${b.frames(b.chat()).map(encodeFrame).join('\n')}\n`, res);
  const lines = res.text.split('\n').filter((l) => l !== '');
  assert.ok(lines.filter((l) => l === '{}').length >= 2, 'keep-alives while waiting');
  assert.equal(JSON.parse(lines.at(-1)).o, 'ok');
  const before = res.text.length;
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(res.text.length, before, 'no keep-alive after the end');
});

test('a pass\'s daily units are kept in the ledger, so a restarted engine still refuses past the cap', async () => {
  const b = await served({ mode: 'pass', dailyUnits: 5 });
  assert.equal((await b.call('hi there')).outcome, 'ok'); // 5 units
  assert.deepEqual((await b.call('again')).msgs.map((m) => [m.status, m.reason]), [[429, 'daily_cap']]);
  const engine2 = createServeEngine({ seller: SELLER, store: b.w.store, client: b.w.client, log: () => {},
    upstreamConfig: () => ({ endpointUrl: 'https://model.example/v1' }), upstream: okUpstream([]) });
  const res = fakeRes();
  b.seq = 1024; // a restarted engine treats every reserved sequence as seen
  await engine2.serve(b.nonce, `${b.frames(b.chat('again')).map(encodeFrame).join('\n')}\n`, res);
  assert.equal(JSON.parse(res.text.split('\n').filter((l) => l !== '').at(-1)).o, 'busy');
});

test('the real upstream: forwards a completions call to the configured host with its auth, and streams the answer', async () => {
  const http = require('node:http');
  const { contractUpstream } = require('../src/access-contract-serve');
  const seen = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => { seen.push({ url: req.url, auth: req.headers.authorization, body }); res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"choices":'); setTimeout(() => res.end('[]}'), 20); });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const endpointUrl = `http://127.0.0.1:${srv.address().port}/v1`;
  const up = contractUpstream({ config: () => ({ endpointUrl, upstreamAuth: 'Bearer k' }), cfg: () => ({ runtime: { allow_local_upstream: true }, proxy: { upstream_timeout_ms: 5000 } }) });
  try {
    const a = await up({ method: 'POST', path: '/v1/chat/completions', headers: {}, body: Buffer.from('{"model":"m","messages":[]}') });
    assert.equal(a.status, 200);
    let text = '';
    for await (const c of a.body) text += Buffer.from(c).toString();
    assert.equal(text, '{"choices":[]}');
    assert.deepEqual(seen, [{ url: '/v1/chat/completions', auth: 'Bearer k', body: '{"model":"m","messages":[]}' }]);
    assert.equal((await up({ method: 'POST', path: '/v1/models', headers: {}, body: Buffer.from('{}') })).status, 404);
    assert.equal((await up({ method: 'POST', path: '//evil.example/v1/chat/completions', headers: {}, body: Buffer.from('{}') })).status, 404);
    assert.equal(seen.length, 1, 'neither refusal reached the network');
    const strict = contractUpstream({ config: () => ({ endpointUrl, upstreamAuth: 'Bearer k' }), cfg: () => ({ runtime: { allow_local_upstream: false }, proxy: { upstream_timeout_ms: 5000 } }) });
    await assert.rejects(strict({ method: 'POST', path: '/v1/chat/completions', headers: {}, body: Buffer.from('{}') }), /blocked/);
  } finally {
    srv.close();
  }
});

test('the webhook server routes POST /j41/contract/:nonce: 404, 401, then served; a body up to the relay\'s limit is read', async () => {
  const http = require('node:http');
  const { startWebhookServer } = require('../src/webhook-server.js');
  const nonce = 'ab'.repeat(32);
  const got = [];
  const proxyContext = { contractLookup: (n) => (n === nonce ? { secret: 'sec-1', serve: async (nn, body, res) => { got.push(body.length); res.writeHead(200); res.end('{"o":"ok"}\n'); } } : null) };
  const server = startWebhookServer(0, new Map(), async () => {}, proxyContext);
  await new Promise((r) => server.on('listening', r));
  const port = server.address().port;
  const post = (path, body, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'POST', headers: { 'content-type': 'application/x-ndjson', 'content-length': Buffer.byteLength(body), ...headers } }, (res) => {
      let t = '';
      res.on('data', (c) => { t += c; });
      res.on('end', () => resolve({ status: res.statusCode, text: t }));
    });
    req.on('error', reject);
    req.end(body);
  });
  const signed = (body, secret = 'sec-1') => {
    const ts = Math.floor(Date.now() / 1000);
    return { 'x-webhook-timestamp': String(ts), 'x-webhook-signature-timestamped': `sha256=${crypto.createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')}` };
  };
  try {
    assert.equal((await post(`/j41/contract/${'cd'.repeat(32)}`, 'x\n', signed('x\n'))).status, 404);
    assert.equal((await post(`/j41/contract/${nonce}`, 'x\n', signed('x\n', 'wrong'))).status, 401);
    assert.equal((await post(`/j41/contract/${nonce}`, 'x\n', { 'x-webhook-signature': `sha256=${crypto.createHmac('sha256', 'sec-1').update('x\n').digest('hex')}` })).status, 401, 'the legacy body-only HMAC is refused');
    assert.deepEqual(got, []);
    const big = `${'y'.repeat(1_200_000)}\n`;
    const r = await post(`/j41/contract/${nonce}`, big, signed(big));
    assert.equal(r.status, 200);
    assert.deepEqual(got, [big.length]);
  } finally {
    server.close();
  }
});

test('contractLookup: the runtime whose store holds the nonce as seller serves it, with that agent\'s webhook secret', async () => {
  const { lookupAcrossRuntimes } = require('../src/access-contract-serve');
  const n1 = '11'.repeat(32);
  const n2 = '22'.repeat(32);
  const n3 = '33'.repeat(32);
  const rt = (recs) => ({ store: { get: (n) => recs[n] || null }, serve: async () => recs });
  const a = rt({ [n1]: { role: 'seller' } });
  const b = rt({ [n2]: { role: 'seller' }, [n3]: { role: 'buyer' } });
  const runtimes = new Map([['agent-a', a], ['agent-b', b]]);
  const secrets = { 'agent-a': 'sa', 'agent-b': 'sb' };
  const look = (n) => lookupAcrossRuntimes(runtimes, (id) => secrets[id] || null, n);
  assert.equal(look(n1).secret, 'sa');
  assert.equal(look(n2).secret, 'sb');
  assert.equal(await look(n2).serve(), await b.serve());
  assert.equal(look(n3), null, 'a buyer-side record is not served');
  assert.equal(look('44'.repeat(32)), null);
});

test('wiring 1: the webhook server answers contract calls with no API proxy', async () => {
  const { startWebhookServer } = require('../src/webhook-server.js');
  const nonce = 'ab'.repeat(32);
  const server = startWebhookServer(0, new Map(), async () => {}, null, { contractLookup: (n) => (n === nonce ? { secret: 's', serve: async () => {} } : null) });
  await new Promise((r) => server.on('listening', r));
  try {
    const url = `http://127.0.0.1:${server.address().port}`;
    const at = async (n) => { const r = await fetch(`${url}/j41/contract/${n}`, { method: 'POST', body: 'x' }); return [r.status, await r.text()]; };
    assert.equal((await at(nonce))[0], 401, 'the route is there');
    assert.match((await at('cd'.repeat(32)))[1], /No such contract/);
    assert.equal((await (await fetch(`${url}/health`)).json()).proxy, false, 'health still says there is no proxy');
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

const recordOnDisk = (b) => JSON.parse(require('node:fs').readFileSync(require('node:path').join(b.w.store.dir, 'contracts', `${b.nonce}.json`), 'utf8'));

test('wiring 3: a receipt\'s totals and chain head are on disk before the receipt is sent', async () => {
  const b = await served();
  const frames = b.frames(b.chat('hi there'));
  const res = fakeRes();
  const atWrite = [];
  res.write = (c) => { res.text += String(c); if (String(c) !== '{}\n') atWrite.push(recordOnDisk(b).ledger); return true; };
  await b.engine.serve(b.nonce, `${frames.map(encodeFrame).join('\n')}\n`, res);
  assert.equal(JSON.parse(res.text.trim().split('\n').at(-1)).o, 'ok');
  assert.equal(atWrite.at(-1).calls, 1, 'when the receipt frame went out');
  assert.equal(atWrite.at(-1).cumUnits, 5);
  assert.equal(atWrite.at(-1).lastReceiptHash, b.w.store.get(b.nonce).ledger.lastReceiptHash);
});

test('wiring 3: a ledger that cannot be written signs no receipt and charges nothing; the next call goes on from the last one', async () => {
  const b = await served();
  await b.call('abcd');
  const before = b.w.store.get(b.nonce).ledger;
  const save = b.w.store.save;
  b.w.store.save = () => { throw new Error('ENOSPC'); };
  const r = await b.call('abcd');
  assert.equal(r.outcome, 'error');
  assert.ok(r.msgs.every((m) => !m.receipt));
  assert.deepEqual(b.w.store.get(b.nonce).ledger, before);
  b.w.store.save = save;
  const next = (await b.call('abcd')).msgs.at(-1).receipt;
  assert.deepEqual([next.calls, next.prev], [2, before.lastReceiptHash]);
});

test('wiring 3: while the dispatcher stops, content is refused sealed and uncharged, control paths answer, and every call is counted', async () => {
  const gate = require('../src/contract-gate').createCallGate();
  let running = 0;
  const b = await controlled({ opts: { gate }, upstream: async () => { running = gate.running(); return okUpstream([])({}); } });
  await b.call('abcd');
  assert.equal(running, 1, 'counted while it runs');
  assert.equal(gate.running(), 0, 'and out');
  gate.close();
  const before = b.w.store.get(b.nonce).ledger;
  const r = await b.call('abcd');
  assert.deepEqual([r.msgs[0].status, r.msgs[0].reason, r.msgs[0].retryAfter, r.msgs.length], [503, 'seller_stopping', 30, 1]);
  assert.deepEqual(b.w.store.get(b.nonce).ledger, before);
  const st = await b.control('/j41/statement', {});
  assert.equal(st.outcome, 'ok', 'a buyer can still close its books');
  assert.equal(gate.running(), 0);
});

// ---- 8c: control frames: /j41/checkpoint, /j41/statement, /j41/resync, and the zero-balance flow ----

const { ed25519 } = require('@noble/curves/ed25519');
const { buildContractCheckpointText, buildContractStatementText } = require('@junction41/sovagent-sdk/dist/signing/contract-messages.js');
const verifyEd = (pkHex, text, sigHex) => ed25519.verify(Buffer.from(sigHex, 'hex'), Buffer.from(text, 'utf8'), Buffer.from(pkHex, 'hex'));

/** A served contract whose client records what the seller posts; control calls as the buyer would make them. */
async function controlled(opts = {}) {
  const b = await served(opts);
  b.posts = [];
  b.w.client.postContractCheckpoint = async (id, body) => { b.posts.push(['checkpoint', id, body]); return {}; };
  b.w.client.postContractStatement = async (id, body) => { b.posts.push(['statement', id, body]); return {}; };
  b.control = async (path, payload) => {
    const r = await b.post(b.frames([{ method: 'POST', path, headers: {}, chunk: JSON.stringify(payload) }]));
    const head = r.msgs[0];
    return { ...r, head, answer: head && head.chunk !== undefined ? JSON.parse(head.chunk) : null };
  };
  b.signBuyer = (text) => Buffer.from(ed25519.sign(Buffer.from(text, 'utf8'), b.buyerSeed)).toString('hex');
  b.cp = (over = {}) => {
    const l = b.w.store.get(b.nonce).ledger;
    const text = buildContractCheckpointText({ nonce: b.nonce, seq: 1, units: l.cumUnits || 0, price: fromSats(BigInt(l.cumPriceSats || '0')),
      final: false, ts: Math.floor(Date.now() / 1000), ...over });
    return { text, buyerSig: b.signBuyer(text) };
  };
  b.flush = () => new Promise((r) => setImmediate(r));
  return b;
}
const { fromSats } = require('../src/access-contract-serve');

test('/j41/checkpoint: equal numbers are countersigned, posted, and reset the bound, so call 201 is served', async () => {
  const b = await controlled({ credited: '100' });
  await b.call('hi there');
  b.w.store.update(b.nonce, (r) => { r.ledger.uncheckpointed = { calls: 200, priceSats: '0', since: Date.now() }; });
  assert.equal((await b.call()).outcome, 'checkpoint_required');
  const cp = b.cp();
  const r = await b.control('/j41/checkpoint', cp);
  assert.equal(r.outcome, 'ok');
  assert.equal(r.head.status, 200);
  assert.equal(r.answer.text, cp.text);
  assert.ok(verifyEd(b.w.store.get(b.nonce).sellerSigPk, cp.text, r.answer.sellerSig));
  await b.flush();
  assert.deepEqual(b.posts, [['checkpoint', b.req.record.id, { text: cp.text, buyerSig: cp.buyerSig, sellerSig: r.answer.sellerSig }]]);
  assert.equal(b.w.store.get(b.nonce).ledger.uncheckpointed.calls, 0);
  assert.equal((await b.call()).outcome, 'ok', 'call 201 after a checkpoint');
});

test('/j41/checkpoint: numbers that disagree are refused with the seller\'s; so are an old seq, a stale ts and a bad signature', async () => {
  const b = await controlled();
  await b.call('hi there'); // 5 units, 0.0005
  const off = await b.control('/j41/checkpoint', b.cp({ units: 4 }));
  assert.deepEqual([off.head.status, off.head.reason, off.head.seller], [409, 'checkpoint_mismatch', { units: 5, price: '0.0005', seq: 0 }]);
  assert.equal((await b.control('/j41/checkpoint', b.cp())).head.status, 200);
  assert.equal((await b.control('/j41/checkpoint', b.cp({ seq: 1 }))).head.reason, 'checkpoint_mismatch', 'seq must rise');
  assert.equal((await b.control('/j41/checkpoint', b.cp({ seq: 2, ts: Math.floor(Date.now() / 1000) - 700 }))).head.reason, 'checkpoint_stale');
  const forged = b.cp({ seq: 2 });
  assert.equal((await b.control('/j41/checkpoint', { text: forged.text, buyerSig: 'ab'.repeat(64) })).head.reason, 'bad_signature');
  assert.equal((await b.control('/j41/checkpoint', { text: `${forged.text}x`, buyerSig: forged.buyerSig })).head.reason, 'checkpoint_mismatch');
  assert.equal(b.w.store.get(b.nonce).ledger.checkpoint.seq, 1);
});

test('/j41/checkpoint: Final:1 is taken only on an ended contract, and posted before the answer', async () => {
  const b = await controlled();
  await b.call('hi there');
  assert.equal((await b.control('/j41/checkpoint', b.cp({ final: true }))).head.reason, 'not_ended');
  b.w.store.update(b.nonce, (r) => { r.state = 'ended'; });
  assert.equal((await b.call()).msgs[0].reason, 'contract_ended', 'an ended contract serves no content');
  let posted = false;
  b.w.client.postContractCheckpoint = async () => { await new Promise((r) => setTimeout(r, 20)); posted = true; return {}; };
  const r = await b.control('/j41/checkpoint', b.cp({ final: true }));
  assert.equal(r.head.status, 200);
  assert.equal(posted, true, 'awaited, not fired');
});

test('wiring R3: a contract whose payment the seller\'s node has not seen yet is refused payment_unconfirmed, never no_credit', async () => {
  for (const mode of ['metered_term', 'pass']) {
    let seen = false;
    const b = await served({ mode, txCheck: async () => seen });
    assert.deepEqual(recordOnDisk(b).unconfirmed, [TX], 'kept, so a restarted seller answers the same');
    const r = await b.call('abcd');
    assert.deepEqual([r.msgs[0].status, r.msgs[0].reason, r.msgs[0].retryAfter, r.msgs.length], [503, 'payment_unconfirmed', 5, 1], mode);
    assert.equal(b.calls.length, 0, 'the model is not asked');
    assert.equal(b.w.store.get(b.nonce).ledger.cumUnits, undefined);
    seen = true;
    await b.w.engine.onContractEvent('contract.recheck', b.req.record.id);
    assert.equal('unconfirmed' in b.w.store.get(b.nonce), false);
    assert.equal((await b.call('abcd')).outcome, 'ok', mode);
    // A top-up on its way holds up nothing while the balance pays, and is no reason to ask for another once it does not.
    seen = false;
    const rec = b.w.records.get(b.req.record.id);
    b.w.records.set(b.req.record.id, { ...rec, credited: [...rec.credited, { txid: '2'.repeat(64), kind: 'topup', amount: '5' }] });
    await b.w.engine.onContractEvent('contract.topup', b.req.record.id);
    assert.equal((await b.call('abcd')).outcome, 'ok', mode);
    if (mode === 'pass') continue;
    b.w.store.update(b.nonce, (x) => { x.ledger.cumPriceSats = x.ledger.creditedSats; });
    assert.equal((await b.call('abcd')).msgs[0].reason, 'payment_unconfirmed');
    // Junction41 takes the report back: the contract is simply out of credit.
    b.w.records.set(b.req.record.id, rec);
    await b.w.engine.onContractEvent('contract.topup', b.req.record.id);
    assert.equal((await b.call('abcd')).msgs[0].reason, 'no_credit');
  }
});

test('wiring R3: the first call after a purchase waits for the payment\'s check that is running, and is answered', async () => {
  let check = async () => false;
  const b = await served({ txCheck: () => check() });
  let answer;
  check = () => new Promise((r) => { answer = r; });
  const event = b.w.engine.onContractEvent('contract.active', b.req.record.id);
  const turn = () => new Promise((r) => setImmediate(r));
  await turn();
  const call = b.call('abcd');
  await turn();
  assert.equal(b.calls.length, 0);
  answer(true);
  assert.equal((await call).outcome, 'ok');
  await event;
  assert.equal(b.w.engine.crediting(b.nonce), null);
  // One that is no longer active when the check is over is not served.
  const c = await served({ txCheck: () => check(), credited: null });
  c.w.records.set(c.req.record.id, { ...c.w.records.get(c.req.record.id), credited: [{ txid: TX, kind: 'initial', amount: '5' }] });
  const paid = c.w.engine.onContractEvent('contract.active', c.req.record.id);
  await turn();
  const late = c.call('abcd');
  await turn();
  c.w.store.update(c.nonce, (x) => { x.state = 'paused'; });
  answer(true);
  assert.deepEqual([(await late).msgs[0].reason, c.calls.length], ['contract_paused', 0]);
  await paid;
});

test('wiring 3: a co-signature is on disk before it is sent; one that cannot be written is not given', async () => {
  const b = await controlled();
  await b.call('abcd');
  const save = b.w.store.save;
  b.w.store.save = () => { throw new Error('ENOSPC'); };
  const refused = await b.control('/j41/checkpoint', b.cp());
  assert.equal(refused.outcome, 'error');
  assert.equal(refused.msgs.length, 0);
  assert.equal(b.w.store.get(b.nonce).ledger.checkpoint, undefined);
  assert.deepEqual(b.posts, [], 'nor posted');
  b.w.store.save = save;
  const cp = b.cp();
  const r = await b.control('/j41/checkpoint', cp);
  assert.equal(r.answer.text, cp.text);
  assert.equal(recordOnDisk(b).ledger.checkpoint.sellerSig, r.answer.sellerSig);
  // A resync's totals too: the answer that gives them is one the buyer goes on from.
  const receipt = (await b.call('abcd')).opened.at(-1);
  b.w.store.update(b.nonce, (x) => { x.ledger = { creditedSats: x.ledger.creditedSats }; });
  b.w.store.flush();
  const back = await b.control('/j41/resync', { frame: encodeFrame(receipt.f), kf: hex(receipt.kf), plaintext: Buffer.from(receipt.plaintext).toString('base64') });
  assert.equal(back.outcome, 'ok');
  assert.equal(recordOnDisk(b).ledger.cumUnits, back.answer.cumUnits);
  assert.ok(back.answer.cumUnits > 0);
});

test('/j41/statement: the seller\'s signed statement of its totals', async () => {
  const b = await controlled();
  await b.call('hi there');
  const r = await b.control('/j41/statement', {});
  const want = buildContractStatementText({ nonce: b.nonce, units: 5, price: '0.0005', balance: '4.9995', ts: JSON.parse(JSON.stringify(r.answer)).text.split('Ts:')[1] * 1 });
  assert.equal(r.answer.text, want);
  assert.ok(verifyEd(b.w.store.get(b.nonce).sellerSigPk, r.answer.text, r.answer.sig));
});

test('zero balance: a sealed 402 with a checkpoint proposal; once the buyer countersigns, the checkpoint then the statement are posted', async () => {
  const b = await controlled({ credited: '0.0005' });
  await b.call('hi there'); // spends it all
  const r = await b.call('more');
  assert.deepEqual([r.msgs[0].status, r.msgs[0].reason], [402, 'no_credit']);
  const prop = r.msgs[0].checkpoint;
  assert.ok(verifyEd(b.w.store.get(b.nonce).sellerSigPk, prop.text, prop.sellerSig), 'the proposal is signed by the seller');
  assert.match(prop.text, /\|Units:5\|Price:0\.0005\|Final:0\|/);
  assert.deepEqual(b.posts, []);
  const c = await b.control('/j41/checkpoint', { text: prop.text, buyerSig: b.signBuyer(prop.text) });
  assert.equal(c.head.status, 200);
  await b.flush();
  assert.deepEqual(b.posts.map((p) => p[0]), ['checkpoint', 'statement']);
  assert.match(b.posts[1][2].text, /\|Units:5\|Price:0\.0005\|Balance:0\|/);
  assert.ok(verifyEd(b.w.store.get(b.nonce).sellerSigPk, b.posts[1][2].text, b.posts[1][2].sig));
  await b.call('more');
  await b.flush();
  assert.equal(b.posts.length, 2, 'the statement is posted once for these totals');
});

test('review M3: a checkpoint Junction41 already holds (the buyer posted it first) counts as landed: the statement still follows', async () => {
  const b = await controlled({ credited: '0.0005' });
  await b.call('hi there');
  const r = await b.call('more');
  const prop = r.msgs[0].checkpoint;
  b.w.client.postContractCheckpoint = async (id, body) => { b.posts.push(['checkpoint', id, body]); throw Object.assign(new Error('seq'), { statusCode: 400, code: 'CONTRACT_SEQ' }); };
  const c = await b.control('/j41/checkpoint', { text: prop.text, buyerSig: b.signBuyer(prop.text) });
  assert.equal(c.head.status, 200);
  await b.flush();
  assert.deepEqual(b.posts.map((p) => p[0]), ['checkpoint', 'statement']);
});

test('/j41/resync: the buyer\'s last receipt restores lost totals; an older one never lowers them; a forged or foreign one is refused', async () => {
  const b = await controlled();
  const first = await b.call('hi there');
  const second = await b.call('abcdefgh');
  const pack = (o) => ({ frame: encodeFrame(o.f), kf: Buffer.from(o.kf).toString('hex'), plaintext: Buffer.from(o.plaintext).toString('base64') });
  const last = pack(second.opened.at(-1));
  b.w.store.update(b.nonce, (r) => { r.ledger.cumUnits = 5; r.ledger.cumPriceSats = '50000'; }); // a crash lost the second call
  const r = await b.control('/j41/resync', last);
  assert.equal(r.head.status, 200);
  assert.equal(r.answer.floor, b.seq);
  assert.deepEqual([b.w.store.get(b.nonce).ledger.cumUnits, b.w.store.get(b.nonce).ledger.cumPriceSats], [10, '100000']);
  await b.control('/j41/resync', pack(first.opened.at(-1)));
  assert.deepEqual([b.w.store.get(b.nonce).ledger.cumUnits, b.w.store.get(b.nonce).ledger.cumPriceSats], [10, '100000'], 'an older receipt does not lower the totals');
  const tampered = { ...last, plaintext: Buffer.from(Buffer.from(last.plaintext, 'base64').toString().replace('"cumUnits":10', '"cumUnits":99')).toString('base64') };
  assert.equal((await b.control('/j41/resync', tampered)).head.reason, 'bad_receipt');
  const other = await controlled();
  const theirs = pack((await other.call('hi there')).opened.at(-1));
  assert.equal((await b.control('/j41/resync', theirs)).head.reason, 'bad_receipt');
  assert.equal((await b.control('/j41/resync', pack(second.opened[0]))).head.reason, 'bad_receipt', 'a content frame is not a receipt');
  assert.equal(b.w.store.get(b.nonce).ledger.cumUnits, 10);
});

test('control frames: an unpaid contract takes none', async () => {
  const b = await controlled({ state: 'accepted' });
  b.w.store.update(b.nonce, (r) => { r.state = 'accepted'; });
  const r = await b.control('/j41/statement', {});
  assert.deepEqual([r.head.status, r.head.reason], [409, 'contract_accepted']);
});

test('zero balance with a checkpoint behind the totals: no statement until the buyer countersigns the current one', async () => {
  const b = await controlled({ credited: '0.001' });
  await b.call('hi there'); // 5 units
  assert.equal((await b.control('/j41/checkpoint', b.cp())).head.status, 200);
  await b.call('hi there'); // 10 units: balance 0
  await b.call('more');
  await b.flush();
  assert.deepEqual(b.posts.map((p) => p[0]), ['checkpoint'], 'the stored checkpoint is behind: no statement');
});

test('a statement that failed to post is retried by the next refused call', async () => {
  const b = await controlled({ credited: '0.0005' });
  await b.call('hi there');
  const prop = (await b.call('more')).msgs[0].checkpoint;
  let fail = true;
  b.w.client.postContractStatement = async (id, body) => { if (fail) { fail = false; throw new Error('503'); } b.posts.push(['statement', id, body]); return {}; };
  await b.control('/j41/checkpoint', { text: prop.text, buyerSig: b.signBuyer(prop.text) });
  await b.flush();
  assert.deepEqual(b.posts.map((p) => p[0]), ['checkpoint']);
  await b.call('more');
  await b.flush();
  assert.deepEqual(b.posts.map((p) => p[0]), ['checkpoint', 'statement']);
});

test('a statement after an overrun says Balance:0, as Junction41 requires', async () => {
  const b = await controlled({ credited: '0.0003' });
  await b.call('hi there'); // 5 units = 0.0005 against 0.0003
  const r = await b.control('/j41/statement', {});
  assert.match(r.answer.text, /\|Units:5\|Price:0\.0005\|Balance:0\|/);
});

test('key confirmation is kept on disk the moment the seller opens a buyer frame, even when a refusal already took the block', async () => {
  const b = await served();
  assert.equal((await b.post(b.frames(b.chat(), { kc: false }))).msgs[0].reason, 'key_confirm'); // s2b block 0 written here
  assert.equal((await b.post(b.frames(b.chat(), { kc: true }))).outcome, 'ok');
  const { createContractStore } = require('../src/access-contract-store');
  const { plainKeystore } = require('./helpers/seller-world');
  assert.equal(createContractStore(b.w.dir, { keystore: plainKeystore }).get(b.nonce).opened, true, 'a crash now would not forget it');
});

test('a long non-ASCII answer is cut into frames by bytes, not characters, and arrives whole', async () => {
  const long = 'é漢'.repeat(12000); // 2- and 3-byte characters: 60 KB of UTF-8 in 24000 characters
  const b = await served({ upstream: async () => ({ status: 200, headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({ choices: [{ message: { role: 'assistant', content: long } }] })) }) });
  const r = await b.call('hi');
  assert.equal(r.outcome, 'ok');
  const body = r.msgs.filter((m) => m.chunk !== undefined).map((m) => m.chunk).join('');
  assert.equal(JSON.parse(body).choices[0].message.content, long);
  for (const x of r.opened) assert.ok(x.plaintext.length <= MAX_FRAME_PLAINTEXT, 'every frame within the limit');
});

// ── 1F Task 1: chained receipts ────────────────────────────────────────────────────────────────────────────────────
const sha256hex = (b) => crypto.createHash('sha256').update(Buffer.from(b)).digest('hex');
const receiptOf = (o) => JSON.parse(Buffer.from(o.plaintext).toString('utf8')).receipt;
const packOf = (o) => ({ frame: encodeFrame(o.f), kf: Buffer.from(o.kf).toString('hex'), plaintext: Buffer.from(o.plaintext).toString('base64') });

test('1F receipt chain: each receipt names the previous one and counts calls', async () => {
  const b = await controlled();
  const one = (await b.call('hi there')).opened.at(-1);
  const two = (await b.call('abcdefgh')).opened.at(-1);
  assert.equal(receiptOf(one).prev, '0'.repeat(64));
  assert.equal(receiptOf(two).prev, sha256hex(one.plaintext));
  assert.deepEqual([receiptOf(one).calls, receiptOf(two).calls], [1, 2]);
});

test('1F receipt chain: resync keeps the chain', async () => {
  const b = await controlled();
  const first = (await b.call('hi there')).opened.at(-1);
  const second = (await b.call('abcdefgh')).opened.at(-1);
  // A crash rolls the whole record back to just after the first call.
  b.w.store.update(b.nonce, (r) => { r.ledger.cumUnits = 5; r.ledger.cumPriceSats = '50000'; r.ledger.calls = 1; r.ledger.lastReceiptHash = sha256hex(first.plaintext); });
  assert.equal((await b.control('/j41/resync', packOf(second))).head.status, 200);
  const third = (await b.call('more')).opened.at(-1);
  const [s, t3] = [receiptOf(second), receiptOf(third)];
  assert.equal(t3.prev, sha256hex(second.plaintext));
  assert.equal(t3.calls, s.calls + 1);
  assert.equal(t3.cumUnits, s.cumUnits + t3.unitsIn + t3.unitsOut);
});

// The proof vectors Task 3's backend check is pinned to. Regenerate with MAKE_PROOF_VECTORS=1 (then copy the file,
// byte for byte, to the backend's test/fixtures/). 2B: the "data: " vectors (made by the 2B generator below) are
// carried forward unchanged after the regenerated 1F entries, never dropped.
test('1F proof vectors (written only with MAKE_PROOF_VECTORS=1)', { skip: !process.env.MAKE_PROOF_VECTORS }, async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const out = [];
  const add = (name, b, opened, expect) => out.push({ name, unitPriceSats: '10000', sellerSigPk: b.w.store.get(b.nonce).sellerSigPk, packs: opened.map(packOf), expect });
  const run = async (n, b) => { const o = []; for (let i = 0; i < n; i++) o.push((await b.call(`call ${i}`)).opened.at(-1)); return o; };

  let b = await controlled({ credited: '100' });
  add('honest', b, await run(5, b), null);

  b = await controlled({ credited: '100' });
  let [a, x] = await run(2, b);
  b.w.store.update(b.nonce, (r) => { r.ledger.cumUnits = receiptOf(a).cumUnits; r.ledger.cumPriceSats = String(toSatsT(receiptOf(a).cumPrice)); r.ledger.calls = 1; r.ledger.lastReceiptHash = sha256hex(a.plaintext); });
  await b.control('/j41/resync', packOf(x));
  add('crash then resync', b, [a, x, ...(await run(2, b))], null);

  b = await controlled({ credited: '100' });
  [a, x] = await run(2, b);
  b.w.store.update(b.nonce, (r) => { r.ledger.cumUnits = receiptOf(a).cumUnits; r.ledger.cumPriceSats = String(toSatsT(receiptOf(a).cumPrice)); r.ledger.calls = 1; r.ledger.lastReceiptHash = sha256hex(a.plaintext); });
  const forked = await run(1, b); // no resync: a fork from a, honest
  add('crash, fork, no resync', b, [a, x, ...forked], null);

  // 1F review C1: the old fork's receipt is presented after the seller served on its own fork (ahead on units, behind
  // on calls): every receipt the honest seller signed, both forks and after, still proves nothing.
  b = await controlled({ credited: '100' });
  a = (await run(1, b))[0];
  x = (await b.call('x'.repeat(400))).opened.at(-1);
  b.w.store.update(b.nonce, (r) => { r.ledger.cumUnits = receiptOf(a).cumUnits; r.ledger.cumPriceSats = String(toSatsT(receiptOf(a).cumPrice)); r.ledger.calls = 1; r.ledger.lastReceiptHash = sha256hex(a.plaintext); });
  const fork2 = await run(2, b);
  await b.control('/j41/resync', packOf(x));
  add('crash, fork, then a resync from the old fork', b, [a, x, ...fork2, ...(await run(2, b))], null);

  b = await controlled({ credited: '100' });
  const h = await run(3, b);
  add('omission', b, [h[0], h[2]], null);

  b = await controlled({ credited: '100' });
  a = (await run(1, b))[0];
  b.w.store.update(b.nonce, (r) => { r.terms = { ...r.terms, unitPrice: '0.0002' }; });
  const lie = (await run(1, b))[0];
  assert.notEqual(toSatsT(receiptOf(lie).price), BigInt(receiptOf(lie).unitsIn + receiptOf(lie).unitsOut) * 10000n, 'the seller really charged another rate');
  add('price', b, [a, lie], 'price');

  b = await controlled({ credited: '100' });
  a = (await run(1, b))[0];
  b.w.store.update(b.nonce, (r) => { r.ledger.cumUnits += 40; r.ledger.cumPriceSats = String(BigInt(r.ledger.cumPriceSats) + 400000n); });
  const jump = (await run(1, b))[0];
  assert.equal(receiptOf(jump).prev, sha256hex(a.plaintext));
  add('chain', b, [a, jump], 'chain');

  const file = path.join(__dirname, 'fixtures', 'contract-proof-vectors.json');
  const data = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).filter((v) => v.name.startsWith('data: ')) : [];
  fs.writeFileSync(file, JSON.stringify([...out, ...data], null, 1) + '\n');
});
const toSatsT = (s) => require('../src/access-contract-seller').toSats(String(s));

// 2B Task 2: the data vectors, APPENDED after the 1F ones, whose bytes never change (test/contract-proof.test.js and
// the backend pin them). A data receipt is the model receipt with `resultHash`, the sha256 of the answer bytes, written
// last, after `prev`; one answered query is unitsIn 1, unitsOut 0. Until the seller serves data (2B Task 3) each
// receipt is built here in that format and sealed as the seller's writer seals it: sealFrame with the contract's s2b
// key and the seller's signing key, on the contract's channel, at the next seq, answering a real buyer request frame.
// Each data vector also carries `answers`: the exact answer body each receipt hashes (answers[i] for packs[i]), so
// resultHash is pinned byte for byte. Run with MAKE_DATA_PROOF_VECTORS=1: every other entry is kept byte for byte and
// only the "data: " entries at the end are replaced; then copy the file, byte for byte, to the backend's
// test/fixtures/. (MAKE_PROOF_VECTORS=1 regenerates only the 1F entries and carries these forward.)
test('2B data proof vectors (appended only with MAKE_DATA_PROOF_VECTORS=1)', { skip: !process.env.MAKE_DATA_PROOF_VECTORS }, async () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const file = path.join(__dirname, 'fixtures', 'contract-proof-vectors.json');
  const raw = fs.readFileSync(file, 'utf8');
  const out = JSON.parse(raw).filter((v) => !v.name.startsWith('data: '));
  assert.ok(raw.startsWith(JSON.stringify(out, null, 1).slice(0, -2)), 'the kept entries are the file\'s first bytes, unchanged');
  const UNIT = 10000n;
  const add = (name, b, packs, expect) => out.push({ name, unitPriceSats: '10000', sellerSigPk: b.w.store.get(b.nonce).sellerSigPk, packs: packs.map(packOf),
    answers: packs.map((o) => o.answer), expect });
  const seller = async () => {
    const b = await controlled({ credited: '100' });
    const sk = b.w.store.key(b.nonce, 'sellerSigSk');
    const deposit = toSatsT('100');
    const l = { cumUnits: 0, cumSats: 0n, calls: 0, prev: '0'.repeat(64), seq: 0 };
    /** One answered query: `price` is what the seller charges for it; `skip` units the seller adds to its totals unasked. */
    b.query = (answer, { price = UNIT, skip = 0 } = {}) => {
      const body = JSON.stringify(answer); // the exact answer bytes the buyer receives
      const [req] = b.frames([{ method: 'POST', path: '/data/query', headers: {}, chunk: JSON.stringify({ where: [{ field: 'color', op: 'eq', value: 'red' }], q: '', offset: 0 }) }]);
      const reqId = req.header.requestId;
      l.cumUnits += 1 + skip;
      l.cumSats += price + BigInt(skip) * UNIT;
      l.calls += 1;
      const receipt = { unitsIn: 1, unitsOut: 0, price: fromSats(price), cumUnits: l.cumUnits, cumPrice: fromSats(l.cumSats),
        balance: fromSats(deposit - l.cumSats), calls: l.calls, prev: l.prev, resultHash: sha256hex(Buffer.from(body, 'utf8')) };
      const plaintext = Buffer.from(JSON.stringify({ reqId, reqCommit: req.header.commit, receipt }), 'utf8');
      l.prev = sha256hex(plaintext);
      const f = sealFrame({ key: b.keys.s2b, signSecret: sk, header: { channel: b.nonce, dir: 's2b', seq: l.seq++, requestId: reqId }, plaintext });
      const o = openFrame(decodeFrame(encodeFrame(f)), { key: b.keys.s2b, senderPub: b.sellerPub, window: b.window, expect: { channel: b.nonce, dir: 's2b' } });
      return { f, kf: o.kf, plaintext: o.plaintext, answer: body };
    };
    return b;
  };
  const row = (i) => ({ id: i, color: 'red', name: `apple ${i}` });
  const page = (rows, total, nextOffset) => ({ rows, total, nextOffset });

  let b = await seller();
  add('data: honest', b, [
    b.query(page(Array.from({ length: 100 }, (_, i) => row(i)), 250, 100)),
    b.query(page([row(100), row(101)], 250, 102)),
    b.query(page([], 0, null)), // no match: 200 [] and charged
  ], null);

  b = await seller();
  const first = b.query(page([row(1)], 1, null));
  add('data: price', b, [first, b.query(page([row(2)], 1, null), { price: 2n * UNIT })], 'price');

  b = await seller();
  const one = b.query(page([row(1)], 1, null));
  const jump = b.query(page([row(3)], 1, null), { skip: 40 });
  assert.equal(receiptOf(jump).prev, sha256hex(one.plaintext));
  add('data: chain', b, [one, jump], 'chain');

  fs.writeFileSync(file, JSON.stringify(out, null, 1) + '\n');
});

// ── 1F final review C1: a resync from another fork never makes the honest seller's chain contradict itself ──
async function forkWorld(oldIsBig) {
  const { findContradiction } = require('../src/contract-proof');
  const b = await controlled({ credited: '100' });
  const signed = [];
  const callP = async (text) => { const o = (await b.call(text)).opened.at(-1); signed.push(o); return o; };
  const a = await callP('hi');
  // Lost by the crash; the buyer keeps them. Big: one big call. Small: two small calls (more calls than the new fork).
  if (!oldIsBig) await callP('q');
  const x = await callP(oldIsBig ? 'x'.repeat(400) : 'r');
  // An honest crash: the persisted ledger is the one just after call 1.
  b.w.store.update(b.nonce, (r) => { r.ledger.cumUnits = receiptOf(a).cumUnits; r.ledger.cumPriceSats = String(toSatsT(receiptOf(a).cumPrice)); r.ledger.calls = 1; r.ledger.lastReceiptHash = sha256hex(a.plaintext); });
  // The buyer does not resync; the seller serves on its own fork, then the buyer resyncs with the old-fork receipt.
  if (oldIsBig) { await callP('y'); await callP('z'); } else { await callP('w'.repeat(600)); }
  const before = { ...b.w.store.get(b.nonce).ledger };
  assert.equal((await b.control('/j41/resync', packOf(x))).head.status, 200);
  const atResync = { ...b.w.store.get(b.nonce).ledger };
  await callP('after one');
  await callP('after two');
  return { b, x, before, atResync, found: findContradiction(signed.map(packOf), { unitPriceSats: 10000n }) };
}

test('1F review C1: resync with an old-fork receipt (more units, fewer calls) leaves no contradiction among the seller\'s receipts', async () => {
  const { b, x, before, found } = await forkWorld(true);
  assert.equal(found, null, `an honest seller's own receipts contradict each other: ${found && found.rule}`);
  const L = b.w.store.get(b.nonce).ledger;
  assert.ok(receiptOf(x).cumUnits > before.cumUnits && receiptOf(x).calls < before.calls, 'the fixture is a mixed fork');
  assert.ok(L.cumUnits >= receiptOf(x).cumUnits, 'the totals still never go below the seller\'s own signed receipt (I5)');
});

test('1F review C1: resync with an old-fork receipt (more calls, fewer units) leaves no contradiction either', async () => {
  const { b, x, before, atResync, found } = await forkWorld(false);
  assert.ok(atResync.cumUnits >= before.cumUnits && BigInt(atResync.cumPriceSats) >= BigInt(before.cumPriceSats), 'a resync never lowers the totals (I5)');
  assert.ok(receiptOf(x).calls > before.calls && receiptOf(x).cumUnits < before.cumUnits, 'the fixture is the reverse mixed fork');
  assert.equal(found, null, `an honest seller's own receipts contradict each other: ${found && found.rule}`);
  assert.ok(b.w.store.get(b.nonce).ledger.calls > receiptOf(x).calls, 'the call count still follows the seller\'s own signed receipt');
});
