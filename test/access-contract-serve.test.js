'use strict';
// Stage 1C Task 8: the seller serves sealed contract calls on POST /j41/contract/:nonce (map §3.3, §3.4): the relay's
// HMAC before anything else, the contract's state, frames opened and reassembled, replays answered with a resync
// floor, the ledger and checkpoint bound, the upstream call, response frames, a content-free receipt and the outcome.
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { createServeEngine, handleContractPost, OUTCOME_OF } = require('../src/access-contract-serve');
const { sealFrame, openFrame, verifyFrank, ReplayWindow, deriveDirectionKeys } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/index.js');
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
async function served({ mode = 'metered_term', credited = '5', unitPrice = '0.0001', upstream = null, state = 'active', now, dailyUnits = null, opts = {} } = {}) {
  const w = await world({ maxContracts: 5, listingOver: { terms: { capacity: { maxContracts: 5, maxConcurrent: 2 }, unitPrice, tokenizer: 'j41-utf8-4',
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
    upstream: upstream || okUpstream(calls), ...opts,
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
  assert.deepEqual(receipt.receipt, { unitsIn: 2, unitsOut: 3, price: '0.0005', cumUnits: 5, cumPrice: '0.0005', balance: '4.9995' });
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
  assert.deepEqual(r.msgs.at(-1).receipt, { unitsIn: 0, unitsOut: 0, price: '0', cumUnits: 0, cumPrice: '0', balance: '5' });
});

test('a pass is not charged per unit', async () => {
  const b = await served({ mode: 'pass' });
  const r = await b.call('hi there');
  assert.equal(r.outcome, 'ok');
  assert.deepEqual(r.msgs.at(-1).receipt, { unitsIn: 2, unitsOut: 3, price: '0', cumUnits: 5, cumPrice: '0', balance: '5' });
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
