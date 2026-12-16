'use strict';
// Stage 1D Task 8: the model base_url per alias — OpenAI-compatible calls and streams over 1C's contractCall (C5),
// the buyer canary check (M5), and the error mapping.
const test = require('node:test');
const assert = require('node:assert/strict');
require('./helpers/all-contract-modes'); // these contracts are metered
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-hmod-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher'), { recursive: true });
const { createFrontDoor } = require('../src/harness-frontdoor');
const { normalizeCanary, containsCanary } = require('../src/harness-models');
const { startControlApi } = require('../src/control-api');
const { _resetDispatcherRateLimit } = require('../src/spend-policy');
const admission = require('../src/access-contract-admission');
const { buyerWorld, chatAnswer, UPSTREAM_TEXT } = require('./helpers/buyer-world');
const { SELLER } = require('./helpers/seller-world');

const T0 = new Date(2026, 11, 14, 10, 0, 0).getTime();
const MODEL = 'Llama-3.1 70B';
const ask = (over = {}) => ({ kind: 'model', seller: SELLER, listingId: 'svc-model-1', mode: 'metered_term', term: 30, budget: '10', ...over });
const allowRule = () => ({ effect: 'allow', kind: 'model', seller: 'any', listing: 'any', modes: ['metered_term'], maxTotal: '10', dailyCap: '50' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * The client side of the OpenAI library, as it uses a base_url: `${baseURL}/models`, `${baseURL}/chat/completions`,
 * Bearer auth, a JSON body; a stream is read as server-sent events, each `data:` a JSON chunk, until `data: [DONE]`.
 * (No OpenAI client library is installed on this machine: Task 8 ruling.)
 */
function openai({ baseURL, apiKey }) {
  const send = (method, p, body, headers = {}) => new Promise((resolve, reject) => {
    const u = new URL(baseURL.replace(/\/+$/, '') + p);
    const data = body === undefined ? null : JSON.stringify(body);
    const rq = http.request({ host: u.hostname, port: u.port, method, path: u.pathname, headers: {
      Authorization: `Bearer ${apiKey}`, Accept: 'application/json', ...headers,
      ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}),
    } }, (rs) => {
      let s = '';
      rs.setEncoding('utf8');
      rs.on('data', (c) => { s += c; });
      rs.on('end', () => resolve({ status: rs.statusCode, headers: rs.headers, text: s }));
    });
    rq.on('error', reject);
    rq.end(data || undefined);
  });
  const fail = (r) => Object.assign(new Error(`HTTP ${r.status}`), { status: r.status, headers: r.headers, error: JSON.parse(r.text).error });
  const json = async (...a) => {
    const r = await send(...a);
    if (r.status < 200 || r.status >= 300) throw fail(r);
    return JSON.parse(r.text);
  };
  return {
    models: { list: () => json('GET', '/models') },
    chat: { completions: { create: async (params, { headers } = {}) => {
      if (!params.stream) return json('POST', '/chat/completions', params, headers);
      const r = await send('POST', '/chat/completions', params, headers);
      if (r.status < 200 || r.status >= 300) throw fail(r);
      const chunks = [];
      let done = false;
      let afterDone = 0;
      for (const ev of r.text.split('\n\n')) {
        const data = ev.split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5).trimStart()).join('\n');
        if (!data) continue;
        if (done) { afterDone += 1; continue; }
        if (data === '[DONE]') { done = true; continue; }
        chunks.push(JSON.parse(data));
      }
      return { contentType: r.headers['content-type'], chunks, done, afterDone };
    } } },
  };
}

/** The real 1C engine behind a front door on a real control server; 1C's events reach the door as cli.js wires them. */
async function modelDoor(worldOpts = {}) {
  _resetDispatcherRateLimit();
  const t = await buyerWorld(worldOpts);
  const svc = { ...(await t.client.getService('svc-model-1')), verusId: SELLER, models: [MODEL] };
  const client = { ...t.client, getService: async (id) => (id === svc.id ? svc : null) };
  t.client.getService = client.getService;
  const fd = createFrontDoor({
    dir: fs.mkdtempSync(path.join(TEST_HOME, 'fd-')), agentIds: () => ['agent-b'], makeEngine: () => t.engine,
    publicClient: client, sellerRuntimes: () => new Map(), emit: () => {}, now: () => T0, log: () => {},
  });
  fd.start();
  const push = t.bus.push.bind(t.bus);
  t.bus.push = (e) => { const n = push(e); fd.onEvent(e.type, e.data); return n; };
  const api = startControlApi({}, {}, { port: 0, routes: fd.routes, harnessByToken: fd.registry.byToken });
  await new Promise((r) => api.server.once('listening', r));
  const port = api.server.address().port;
  const close = async () => { fd.stop(); t.engine.stop(); api.server.closeAllConnections?.(); await new Promise((r) => api.server.close(r)); };
  return { t, fd, port, close };
}

/** A harness with a bought, active contract under `alias`. */
async function buy(m, name, alias, over = {}) {
  const { harness: h, token } = await m.fd.registry.addHarness({ name, buyerAgent: 'agent-b' });
  m.fd.buylists.put(h.id, [allowRule()]);
  const r = await m.fd.approvals.submit(h.id, ask({ alias, ...over }));
  assert.equal(r.state, 'in_progress', JSON.stringify(r));
  const { localId } = m.fd.approvals.get(r.requestId);
  assert.equal(await m.t.engine.whenDone(localId), 'active');
  return { h, token, localId, client: openai({ baseURL: `http://127.0.0.1:${m.port}/v1/harness/models/${alias}/v1`, apiKey: token }) };
}

const sse = (words, { done = true } = {}) => ({
  status: 200, headers: { 'content-type': 'text/event-stream' },
  body: (async function* () {
    for (const w of words) {
      yield Buffer.from(`data: ${JSON.stringify({ object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: w } }] })}\n\n`);
      await sleep(3);
    }
    if (done) yield Buffer.from('data: [DONE]\n\n');
  })(),
});
const deltas = (s) => s.chunks.map((c) => c.choices[0].delta.content || '');
const chat = (content, more = {}) => ({ model: MODEL, messages: [{ role: 'user', content }], ...more });
const expectErr = async (p, status, code) => {
  const e = await p.then(() => null, (x) => x);
  assert.ok(e, `expected HTTP ${status}`);
  assert.equal(e.status, status, JSON.stringify(e.error));
  assert.equal(typeof e.error.message, 'string', 'OpenAI error shape: {error: {message, type, code}}');
  assert.equal(typeof e.error.type, 'string');
  if (code) assert.equal(e.error.code, code);
  return e;
};

test('an OpenAI client at the base_url lists the model, completes a call, and streams in order to [DONE]', async () => {
  // Frames of 8 bytes: every server-sent event arrives split across several, and is put back together.
  const m = await modelDoor({ serveOpts: { batchMs: 1, batchBytes: 8 } });
  try {
    const a = await buy(m, 'alpha', 'default', { deposit: '5' });
    const models = await a.client.models.list();
    assert.equal(models.object, 'list');
    assert.deepEqual(models.data.map((x) => [x.id, x.object]), [[MODEL, 'model']]);

    const r = await a.client.chat.completions.create(chat('hi'));
    assert.equal(r.choices[0].message.content, UPSTREAM_TEXT);

    const words = ['one ', 'two ', 'three ', 'four'];
    m.t.upstream = async () => sse(words);
    const s = await a.client.chat.completions.create(chat('count', { stream: true }));
    assert.match(s.contentType, /^text\/event-stream/);
    assert.deepEqual(deltas(s), words, 'every chunk whole and in order');
    assert.equal(s.done, true, 'ends with [DONE]');
    assert.equal(s.afterDone, 0, 'nothing after [DONE]');

    // An upstream that ends without [DONE] still ends the harness's stream with it.
    m.t.upstream = async () => sse(['a', 'b'], { done: false });
    const s2 = await a.client.chat.completions.create(chat('again', { stream: true }));
    assert.deepEqual(deltas(s2), ['a', 'b']);
    assert.equal(s2.done, true);

    // An upstream that answers a stream with one JSON body: the harness still gets a stream (one chunk, then [DONE]).
    m.t.upstream = async () => chatAnswer('whole answer');
    const s3 = await a.client.chat.completions.create(chat('once', { stream: true }));
    assert.equal(deltas(s3).join(''), 'whole answer');
    assert.equal(s3.chunks[0].object, 'chat.completion.chunk');
    assert.equal(s3.done, true);

    // The model's own error on a stream: its status and body, as they came (not a stream).
    m.t.upstream = async () => ({ status: 400, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"error":{"message":"bad model","type":"invalid_request_error","code":"model_not_found"}}') });
    const bad = await expectErr(a.client.chat.completions.create(chat('x', { stream: true })), 400, 'model_not_found');
    assert.equal(bad.error.message, 'bad model');
  } finally {
    await m.close();
  }
});

test('a 200 KB chat request completes (C5: split into frames, joined at the seller)', async () => {
  const m = await modelDoor();
  try {
    const a = await buy(m, 'alpha', 'default', { deposit: '9' });
    const big = 'x'.repeat(200 * 1024);
    let seen = null;
    m.t.upstream = async (c) => { seen = JSON.parse(c.body.toString()); return chatAnswer('ok'); };
    const r = await a.client.chat.completions.create(chat(big));
    assert.equal(r.choices[0].message.content, 'ok');
    assert.equal(seen.messages[0].content.length, big.length, 'the seller\'s model got all of it');
  } finally {
    await m.close();
  }
});

test('two harnesses with the same alias each reach their own contract; an alias they do not hold is a 404', async () => {
  const m = await modelDoor();
  try {
    const a = await buy(m, 'alpha', 'default', { deposit: '3' });
    const b = await buy(m, 'beta', 'default', { deposit: '3' });
    assert.notEqual(a.localId, b.localId);
    const calls = (x) => m.t.store.get(x.localId).ledger.calls || 0;
    await a.client.chat.completions.create(chat('from a'));
    assert.deepEqual([calls(a), calls(b)], [1, 0]);
    await b.client.chat.completions.create(chat('from b'));
    await b.client.chat.completions.create(chat('from b again'));
    assert.deepEqual([calls(a), calls(b)], [1, 2]);
    const other = openai({ baseURL: `http://127.0.0.1:${m.port}/v1/harness/models/other/v1`, apiKey: a.token });
    await expectErr(other.chat.completions.create(chat('x')), 404, 'no_active_contract');
    await expectErr(other.models.list(), 404, 'no_active_contract');
    // An ended contract's alias has no live chain: a 404, not the old contract.
    await m.fd.fleet.endContract(b.localId, 'buyer');
    await expectErr(b.client.models.list(), 404, 'no_active_contract');
    await expectErr(b.client.chat.completions.create(chat('after the end')), 404, 'no_active_contract');
    // The owner's token is not a harness.
    const owner = openai({ baseURL: `http://127.0.0.1:${m.port}/v1/harness/models/default/v1`, apiKey: 'not-a-token' });
    const e = await owner.models.list().then(() => null, (x) => x);
    assert.ok(e && e.status >= 400 && e.status < 500 && e.status !== 404);
  } finally {
    await m.close();
  }
});

test('errors keep the OpenAI shape: a seller 429 with its Retry-After, request_too_large 413, out of credit 402', async () => {
  const m = await modelDoor();
  const poolFor = admission.poolFor;
  try {
    const a = await buy(m, 'alpha', 'default', { deposit: '1' });
    admission.poolFor = () => ({ admit: () => ({ reject: 429, retryAfterSec: 7 }) });
    const busy = await expectErr(a.client.chat.completions.create(chat('hi')), 429, 'busy');
    assert.equal(busy.headers['retry-after'], '7');
    const busyStream = await expectErr(a.client.chat.completions.create(chat('hi', { stream: true })), 429, 'busy');
    assert.equal(busyStream.headers['retry-after'], '7');
    admission.poolFor = poolFor;

    // Under the control server's 1 MiB body limit, over 64 frames.
    await expectErr(a.client.chat.completions.create(chat('y'.repeat(1_000_000))), 413, 'request_too_large');

    // A deposit of 1 at 0.0001 a unit is 10,000 units: one 48,000-character answer (12,000 units) spends it.
    m.t.upstream = async () => chatAnswer('z'.repeat(48_000));
    await a.client.chat.completions.create(chat('spend it'));
    await expectErr(a.client.chat.completions.create(chat('one more')), 402, 'no_credit');
  } finally {
    admission.poolFor = poolFor;
    await m.close();
  }
});

test('a canary in an answer pauses the contract into the owner\'s queue; the next call is a 409 (M5)', async () => {
  const m = await modelDoor();
  try {
    const a = await buy(m, 'alpha', 'default');
    const b = await buy(m, 'beta', 'other');
    // No hit: the answer is delivered and nothing pauses.
    m.t.upstream = async () => chatAnswer('nothing to see');
    await a.client.chat.completions.create(chat('hi CANARY-4f2a91'), { headers: { 'X-J41-Canary': 'CANARY-4f2a91' } });
    // A hit hidden with a zero-width space and a different case is still a hit (as Junction41's own check).
    m.t.upstream = async () => chatAnswer('here it is: canary-4f2a\u200B91 ok');
    const r = await a.client.chat.completions.create(chat('hi CANARY-4f2a91'), { headers: { 'X-J41-Canary': 'CANARY-4f2a91' } });
    assert.equal(r.choices[0].message.content, 'here it is: canary-4f2a\u200B91 ok', 'the answer is the harness\'s own: delivered');
    await sleep(20);
    const rec = m.t.store.get(a.localId);
    assert.equal(rec.paused && rec.paused.reason, 'canary');
    assert.ok(m.fd.approvals.queue().some((q) => q.reason === 'canary'), 'in the owner\'s queue');
    assert.ok(m.fd.events.list(a.h.id).some((e) => e.type === 'contract.paused' && e.reason === 'canary'), 'the harness is told why');
    await expectErr(a.client.chat.completions.create(chat('again')), 409, 'contract_paused');
    assert.equal(m.t.store.get(b.localId).paused, undefined, 'another contract is untouched');

    // A canary written with a JSON escape (\\u0063 for c) is found in the answer's text, not just its bytes.
    const c2 = await buy(m, 'gamma', 'third');
    m.t.upstream = async () => ({ status: 200, headers: { 'content-type': 'application/json' },
      body: Buffer.from('{"choices":[{"message":{"role":"assistant","content":"see \\u0063anary-5d1e88 here"}}]}') });
    await c2.client.chat.completions.create(chat('x'), { headers: { 'X-J41-Canary': 'canary-5d1e88' } });
    await sleep(20);
    assert.equal(m.t.store.get(c2.localId).paused && m.t.store.get(c2.localId).paused.reason, 'canary');

    // In a stream, a canary split across two chunks is found.
    m.t.upstream = async () => sse(['the token is CANA', 'RY-77e0c3 there']);
    const s = await b.client.chat.completions.create(chat('x', { stream: true }), { headers: { 'X-J41-Canary': 'canary-77e0c3' } });
    assert.equal(s.done, true);
    await sleep(20);
    assert.equal(m.t.store.get(b.localId).paused.reason, 'canary');
  } finally {
    await m.close();
  }
});

/** A stream of raw deltas (tool calls, reasoning), as an OpenAI-compatible upstream sends them. */
const sseDeltas = (list) => ({
  status: 200, headers: { 'content-type': 'text/event-stream' },
  body: (async function* () {
    for (const delta of list) {
      yield Buffer.from(`data: ${JSON.stringify({ object: 'chat.completion.chunk', choices: [{ index: 0, delta }] })}\n\n`);
      await sleep(3);
    }
    yield Buffer.from('data: [DONE]\n\n');
  })(),
});

test('review M6: in a stream, a canary in tool-call arguments or reasoning is found; a one-body answer keeps its tool calls', async () => {
  const m = await modelDoor();
  try {
    const a = await buy(m, 'alpha', 'default');
    const b = await buy(m, 'beta', 'other');
    const c = await buy(m, 'gamma', 'third');
    const hdr = (k) => ({ headers: { 'X-J41-Canary': k } });
    m.t.upstream = async () => sseDeltas([
      { tool_calls: [{ index: 0, id: 'call_1', type: 'function', function: { name: 'save', arguments: '{"note":"CANA' } }] },
      { tool_calls: [{ index: 0, function: { arguments: 'RY-91b2c4"}' } }] },
    ]);
    await a.client.chat.completions.create(chat('x', { stream: true }), hdr('canary-91b2c4'));
    await sleep(20);
    assert.equal((m.t.store.get(a.localId).paused || {}).reason, 'canary', 'split across tool-call argument deltas');

    m.t.upstream = async () => sseDeltas([{ reasoning_content: 'I will repeat canary-' }, { reasoning_content: '5e6f70 now' }, { content: 'done' }]);
    await b.client.chat.completions.create(chat('x', { stream: true }), hdr('canary-5e6f70'));
    await sleep(20);
    assert.equal((m.t.store.get(b.localId).paused || {}).reason, 'canary', 'in reasoning_content');

    const call = { id: 'call_9', type: 'function', function: { name: 'save', arguments: '{"note":"canary-0a1b2c"}' } };
    m.t.upstream = async () => ({ status: 200, headers: { 'content-type': 'application/json' },
      body: Buffer.from(JSON.stringify({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [call] }, finish_reason: 'tool_calls' }] })) });
    const s = await c.client.chat.completions.create(chat('x', { stream: true }), hdr('canary-0a1b2c'));
    await sleep(20);
    assert.equal((m.t.store.get(c.localId).paused || {}).reason, 'canary', 'a one-body answer to a stream');
    const tc = s.chunks[0].choices[0].delta.tool_calls;
    assert.ok(Array.isArray(tc) && tc[0].function.arguments === call.function.arguments, 'its tool call reaches the harness');
    assert.equal(tc[0].index, 0);
    assert.equal(s.chunks[0].choices[0].finish_reason, 'tool_calls');
  } finally {
    await m.close();
  }
});

test('canary rules follow Junction41\'s: 6–128 characters after trimming; zero-width, NFKC and case ignored', () => {
  assert.equal(normalizeCanary('abc'), null, 'too short to mean anything');
  assert.equal(normalizeCanary('x'.repeat(129)), null);
  assert.equal(normalizeCanary(undefined), null);
  assert.equal(normalizeCanary('  token1  '), 'token1');
  assert.equal(containsCanary('a T\u200BOKEN1 b', 'token1'), true);
  assert.equal(containsCanary('a \uFF54\uFF4F\uFF4B\uFF45\uFF4E1 b', 'token1'), true, 'NFKC: full-width letters');
  assert.equal(containsCanary('a token2 b', 'token1'), false);
  assert.equal(containsCanary('anything', ''), false);
});
