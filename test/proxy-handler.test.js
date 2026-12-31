'use strict';
/**
 * Proxy-handler money-path tests (audit H3 + H2).
 *
 *  H3 — worst-case reservation: a request declaring max_tokens:100000 must
 *       reserve against that max (refused if balance can't cover it), and a
 *       per-buyer in-flight concurrency cap must 429 past the limit.
 *  H2 — streaming under-billing: stream:true must inject
 *       stream_options.include_usage=true; if a streaming response still
 *       produces NO usage frame, the settle must charge max_tokens (worst case),
 *       not the flat estimate.
 *
 * Runs against a real loopback mock upstream. HOME is sandboxed and the SSRF
 * private-IP guard is disabled (J41_ALLOW_LOCAL_UPSTREAM) so 127.0.0.1 upstreams
 * are permitted in-test.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

// Sandbox HOME + allow loopback upstream BEFORE requiring app modules.
const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-proxy-test-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
process.env.J41_ALLOW_LOCAL_UPSTREAM = '1';
// Tight, deterministic knobs for the test.
process.env.J41_PROXY_ESTIMATED_INPUT = '4000';
process.env.J41_PROXY_ESTIMATED_OUTPUT = '2000';
process.env.J41_PROXY_MAX_OUTPUT_TOKENS_CAP = '200000';
process.env.J41_PROXY_MAX_INFLIGHT_PER_BUYER = '2';

const crypto = require('crypto');
const { mintApiKey } = require('../src/api-key-manager.js');
const { calculateCost, createSessionIfAbsent, readSession } = require('../src/session-allowance.js');
const { satsOf } = require('../src/dataset-price.js');
const { handleProxyRequest } = require('../src/proxy-handler.js');
const limitsUsed = require('../src/proxy-limits.js');
const { limitsHeld } = limitsUsed;
const inflight = require('../src/proxy-inflight.js');

const MODEL = 'gpt-4';
// Pricing chosen so the numbers are easy: output dominates.
const PRICING = [{ model: MODEL, inputTokenRate: 0.000001, outputTokenRate: 0.0001 }];

// --- mock upstream control ---
let upstream;           // http.Server
let upstreamPort;       // number
let upstreamMode;       // 'json' | 'stream-no-usage' | 'stream-with-usage' | 'echo', or a function of the body that gives [status, answer]
let lastUpstreamBody;   // raw body string the upstream received

function startUpstream() {
  return new Promise((resolve) => {
    upstream = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => (body += c));
      req.on('end', () => {
        lastUpstreamBody = body;
        if (typeof upstreamMode === 'function') {
          const [status, said] = upstreamMode(JSON.parse(body));
          res.writeHead(status, { 'Content-Type': typeof said === 'string' ? 'text/html' : 'application/json' });
          res.end(typeof said === 'string' ? said : JSON.stringify(said));
        } else if (upstreamMode === 'json') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            choices: [{ message: { content: 'hi' } }],
            usage: { prompt_tokens: 10, completion_tokens: 20 },
          }));
        } else if (upstreamMode === 'stream-with-usage') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
          res.write('data: {"usage":{"prompt_tokens":10,"completion_tokens":20}}\n\n');
          res.write('data: [DONE]\n\n');
          res.end();
        } else if (upstreamMode === 'stream-503') {
          // Upstream is down. No usage frame — same as a non-compliant upstream, but
          // the buyer received nothing. M1.
          res.writeHead(503, { 'Content-Type': 'text/event-stream' });
          res.end('data: {"error":"upstream unavailable"}\n\n');
        } else if (upstreamMode === 'json-503') {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end('{"error":"upstream unavailable"}');
        } else if (upstreamMode === 'json-zero-output') {
          // A genuine empty completion — a refusal, a stop-sequence hit at position 0.
          // `completion_tokens: 0` is real data, not missing data. M2r.
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            choices: [{ message: { content: '' } }],
            usage: { prompt_tokens: 10, completion_tokens: 0 },
          }));
        } else if (upstreamMode === 'json-input-only') {
          // A usage object that reports input but omits completion_tokens. Presence of
          // `usage` used to be enough to skip the worst-case output settle.
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            choices: [{ message: { content: 'a very long completion' } }],
            usage: { prompt_tokens: 10 },
          }));
        } else if (upstreamMode === 'stream-input-only') {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
          res.write('data: {"usage":{"prompt_tokens":10}}\n\n');
          res.write('data: [DONE]\n\n');
          res.end();
        } else if (upstreamMode === 'stream-503-with-usage') {
          // An error that nonetheless carries a usage frame. The error check used to
          // live inside `if (!sawUsage)`, so this billed the buyer for a 503.
          res.writeHead(503, { 'Content-Type': 'text/event-stream' });
          res.write('data: {"usage":{"prompt_tokens":900,"completion_tokens":1200}}\n\n');
          res.end();
        } else if (upstreamMode === 'stream-503-abort') {
          // A 503 whose socket dies before a clean end — so `proxyRes.on('error')`
          // settles it, not `on('end')`. That handler had its own policy: flat
          // worst case, no statusCode check.
          res.writeHead(503, { 'Content-Type': 'text/event-stream' });
          res.write('data: {"error":"upstream unavailable"}\n\n');
          // Destroy on a later tick. Destroying synchronously resets the connection
          // before the response head is flushed, so the client never emits
          // 'response' at all — that is a connect failure, not a mid-stream abort,
          // and it exercises a completely different code path. Both of these tests
          // passed for that wrong reason until the exact-charge assertion caught it.
          setTimeout(() => res.destroy(), 40);
        } else if (upstreamMode === 'stream-200-abort') {
          // A 2xx that dies mid-stream after serving real output.
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n');
          setTimeout(() => res.destroy(), 40);
        } else if (upstreamMode === 'json-rst') {
          // Non-streaming, RST mid-body. A plain FIN fires only proxyRes.on('error');
          // a RESET fires proxyReq.on('error') FIRST (headers not yet sent → refund +
          // 502) and then proxyRes.on('error') (its own guard still false → refund
          // again). Two refunds, one reservation.
          res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '9999' });
          res.write('{"choices"');
          setTimeout(() => { try { req.socket.resetAndDestroy(); } catch { res.destroy(); } }, 40);
        } else if (upstreamMode === 'hang') {
          // Never respond. Streaming clients have already been sent : j41-wait.
        } else if (upstreamMode === 'stream-no-usage') {
          // Upstream ignores include_usage → never emits a usage frame.
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write('data: {"choices":[{"delta":{"content":"hi"}}]}\n\n');
          res.write('data: [DONE]\n\n');
          res.end();
        } else {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end('{}');
        }
      });
    });
    upstream.listen(0, '127.0.0.1', () => {
      upstreamPort = upstream.address().port;
      resolve();
    });
  });
}

const windows = new Map();

function creditDeposit(agentId, buyer, amount) {
  const jobId = crypto.randomUUID();
  const opened = createSessionIfAbsent({ agentId, jobId });
  if (!opened.ok) throw new Error(opened.code || 'session create failed');
  windows.set(agentId, { jobId, amount, buyer, status: 'in_progress' });
  return jobId;
}

function getBalance(agentId) {
  const w = windows.get(agentId);
  if (!w) return 0;
  const session = readSession(agentId, w.jobId);
  const amount = satsOf(w.amount);
  const spent = session && Number.isInteger(session.spentSats) ? session.spentSats : 0;
  const reserved = session && Number.isInteger(session.reservedSats) ? session.reservedSats : 0;
  if (!amount.ok) return 0;
  return (amount.sats - spent - reserved) / 1e8;
}

function agentConfigsFor(agentId) {
  const w = windows.get(agentId);
  const m = new Map();
  m.set(agentId, {
    endpointUrl: `http://127.0.0.1:${upstreamPort}`,
    modelPricing: PRICING,
    payAddress: 'RpayAddr',
    identity: 'seller.test@',
    iAddress: 'iSellerTest',
    getIdentityKeys: async (id) => ({ iaddress: String(id || ''), primaryAddresses: [] }),
    getJob: async (jobId) => ({
      id: jobId,
      amount: w ? w.amount : 0,
      status: w ? w.status : 'in_progress',
      sellerVerusId: 'seller.test@',
      buyerVerusId: w ? w.buyer : '',
      serviceType: 'api-endpoint',
      kind: 'model',
      payment: { verified: true, status: 'confirmed' },
    }),
  });
  return m;
}

// Minimal mock req/res that drives handleProxyRequest and resolves when done.
function runProxy(agentId, key, bodyObj, url = '/j41/proxy/v1/chat/completions', config = {}) {
  return new Promise((resolve) => {
    const window = windows.get(agentId);
    const body = JSON.stringify(window ? { ...bodyObj, j41JobId: window.jobId } : bodyObj);
    const req = {
      headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      url,
      method: 'POST',
    };
    const chunks = [];
    let statusCode = 0;
    let headers = {};
    const res = {
      headersSent: false,
      writableEnded: false,
      once() {}, // this caller never leaves
      writeHead(code, hdrs) { statusCode = code; headers = hdrs || {}; this.headersSent = true; },
      write(c) { chunks.push(Buffer.from(c)); },
      end(c) {
        if (c) chunks.push(Buffer.from(c));
        this.writableEnded = true;
        resolve({ statusCode, headers, body: Buffer.concat(chunks).toString() });
      },
    };
    const configs = agentConfigsFor(agentId);
    Object.assign(configs.get(agentId), config);
    handleProxyRequest(req, res, configs, body);
  });
}

test.before(async () => { await startUpstream(); });
test.after(() => { upstream && upstream.close(); });

// ── the hire is the one that its buyer signed (hire-signature.js) ───────────

test('a call that would open a window asks whether it may, and a no reserves nothing and reaches no model', async () => {
  inflight._reset();
  upstreamMode = 'json';
  for (const may of [true, false]) {
    const agentId = `agent-may-open-${may}`;
    const buyer = `iBuyerMayOpen${may}`;
    const { key } = mintApiKey(agentId, buyer);
    creditDeposit(agentId, buyer, calculateCost(PRICING, MODEL, 4000, 2000), `tx-may-open-${may}`);
    const before = getBalance(agentId, buyer);
    const asked = [];
    lastUpstreamBody = null;
    const r = await runProxy(agentId, key, { model: MODEL, messages: [] }, undefined, { mayOpen: async (job) => { asked.push(job.id); return may; } });
    assert.deepEqual([r.statusCode, asked.length, lastUpstreamBody !== null], [may ? 200 : 409, 1, may], r.body);
    if (!may) assert.deepEqual([JSON.parse(r.body).code, getBalance(agentId, buyer)], ['SESSION_NOT_OPEN', before]);
  }
});

// ── H3: worst-case reservation ──────────────────────────────────────────────

test('H3: max_tokens:100000 is refused when balance covers only the flat estimate', async () => {
  inflight._reset();
  upstreamMode = 'json';
  const agentId = 'agent-h3-refuse';
  const buyer = 'iBuyerH3Refuse';
  const key = mintApiKey(agentId, buyer).key;
  // Fund EXACTLY the flat-estimate cost (4000 in + 2000 out) — enough for the
  // old flat reservation, NOT enough for a 100000-token worst case.
  const flatCost = calculateCost(PRICING, MODEL, 4000, 2000);
  creditDeposit(agentId, buyer, flatCost, 'tx-h3-refuse');

  const r = await runProxy(agentId, key, { model: MODEL, max_tokens: 100000, messages: [] });
  assert.equal(r.statusCode, 402, `should be refused (402), got ${r.statusCode}: ${r.body}`);
  // Balance untouched (reservation refused, nothing deducted).
  assert.ok(Math.abs(getBalance(agentId, buyer) - flatCost) < 1e-6);
});

test('H3: max_tokens:100000 is admitted when balance covers the worst case', async () => {
  inflight._reset();
  upstreamMode = 'json';
  const agentId = 'agent-h3-admit';
  const buyer = 'iBuyerH3Admit';
  const key = mintApiKey(agentId, buyer).key;
  // Fund the worst case: 4000 in + 100000 out.
  const worst = calculateCost(PRICING, MODEL, 4000, 100000);
  creditDeposit(agentId, buyer, worst, 'tx-h3-admit');

  const r = await runProxy(agentId, key, { model: MODEL, max_tokens: 100000, messages: [] });
  assert.equal(r.statusCode, 200, `should be admitted (200), got ${r.statusCode}: ${r.body}`);
  assert.equal(String(lastUpstreamBody).includes('j41JobId'), false);
  // Settles down to actual usage (10 in + 20 out from the json mock).
  const actual = calculateCost(PRICING, MODEL, 10, 20);
  assert.ok(Math.abs(getBalance(agentId, buyer) - (worst - actual)) < 1e-6,
    `balance should refund down to actual; got ${getBalance(agentId, buyer)}`);
});

test('H3: per-buyer in-flight cap returns 429 past the limit', async () => {
  inflight._reset();
  const agentId = 'agent-h3-conc';
  const buyer = 'iBuyerH3Conc';
  const cap = 2; // matches J41_PROXY_MAX_INFLIGHT_PER_BUYER above
  // Pre-occupy the cap with phantom in-flight slots so the next real request 429s.
  for (let i = 0; i < cap; i++) assert.equal(inflight.acquire(agentId, buyer, cap), true);

  const key = mintApiKey(agentId, buyer).key;
  creditDeposit(agentId, buyer, 1000, 'tx-h3-conc');
  const r = await runProxy(agentId, key, { model: MODEL, max_tokens: 100, messages: [] });
  assert.equal(r.statusCode, 429, `should be 429 past in-flight cap, got ${r.statusCode}: ${r.body}`);
});

test('H3: in-flight slot is released after a normal request (finally)', async () => {
  inflight._reset();
  upstreamMode = 'json';
  const agentId = 'agent-h3-release';
  const buyer = 'iBuyerH3Release';
  const key = mintApiKey(agentId, buyer).key;
  creditDeposit(agentId, buyer, 1000, 'tx-h3-release');
  const r = await runProxy(agentId, key, { model: MODEL, max_tokens: 50, messages: [] });
  assert.equal(r.statusCode, 200);
  // Give the streaming/non-streaming end handlers a tick to run their finally.
  await new Promise((res) => setTimeout(res, 50));
  assert.equal(inflight._count(agentId, buyer), 0, 'in-flight slot must be released');
});

// ── H2: streaming under-billing ──────────────────────────────────────────────

test('stream timeout refunds the reservation and ends the SSE', async () => {
  inflight._reset();
  upstreamMode = 'hang';
  process.env.J41_PROXY_UPSTREAM_TIMEOUT = '200';
  process.env.J41_PROXY_DRAIN_CAP_MS = '30';
  const { invalidateConfigCache } = require('../src/config-loader.js');
  invalidateConfigCache();
  const agentId = 'agent-stream-timeout';
  const buyer = 'iBuyerStreamTimeout';
  const key = mintApiKey(agentId, buyer).key;
  creditDeposit(agentId, buyer, 1000, 'tx-stream-timeout');
  const r = await runProxy(agentId, key, { model: MODEL, stream: true, max_tokens: 32, messages: [] });
  delete process.env.J41_PROXY_UPSTREAM_TIMEOUT;
  delete process.env.J41_PROXY_DRAIN_CAP_MS;
  invalidateConfigCache();
  assert.match(r.body, /j41-wait/);
  assert.match(r.body, /Upstream endpoint timed out/);
  assert.ok(Math.abs(getBalance(agentId, buyer) - 1000) < 1e-6,
    `reservation must be refunded, balance=${getBalance(agentId, buyer)}`);
});

test('H2: stream:true injects stream_options.include_usage=true into the forwarded body', async () => {
  inflight._reset();
  upstreamMode = 'stream-with-usage';
  const agentId = 'agent-h2-inject';
  const buyer = 'iBuyerH2Inject';
  const key = mintApiKey(agentId, buyer).key;
  creditDeposit(agentId, buyer, 1000, 'tx-h2-inject');
  await runProxy(agentId, key, { model: MODEL, stream: true, max_tokens: 100, messages: [] });
  // Give end handler a tick.
  await new Promise((res) => setTimeout(res, 50));
  const fwd = JSON.parse(lastUpstreamBody);
  assert.equal(fwd.stream, true);
  assert.ok(fwd.stream_options && fwd.stream_options.include_usage === true,
    `forwarded body must carry stream_options.include_usage=true; got ${lastUpstreamBody}`);
});

test('missing max_tokens is forwarded as 512 so a Kimi answer is not cut at finish:length', async () => {
  inflight._reset();
  upstreamMode = 'json';
  const agentId = 'agent-default-max';
  const buyer = 'iBuyerDefaultMax';
  const key = mintApiKey(agentId, buyer).key;
  creditDeposit(agentId, buyer, 1000, 'tx-default-max');
  const r = await runProxy(agentId, key, { model: MODEL, messages: [{ role: 'user', content: 'pong' }] });
  assert.equal(r.statusCode, 200, r.body);
  const fwd = JSON.parse(lastUpstreamBody);
  assert.equal(fwd.max_tokens, 512);
  assert.equal(fwd.chat_template_kwargs, undefined);
  assert.equal(fwd.stream, undefined);
});

test('H2: missing-usage streaming settle charges max_tokens, not the flat estimate', async () => {
  inflight._reset();
  upstreamMode = 'stream-no-usage';
  const agentId = 'agent-h2-noUsage';
  const buyer = 'iBuyerH2NoUsage';
  const key = mintApiKey(agentId, buyer).key;
  const maxTokens = 50000;
  // Fund the worst case so the request is admitted.
  const worst = calculateCost(PRICING, MODEL, 4000, maxTokens);
  creditDeposit(agentId, buyer, worst, 'tx-h2-noUsage');

  await runProxy(agentId, key, { model: MODEL, stream: true, max_tokens: maxTokens, messages: [] });
  await new Promise((res) => setTimeout(res, 50));

  // No usage frame → must settle against max_tokens (worst case), NOT the 2000
  // flat estimate. So the charge equals the worst-case output cost, and the
  // remaining balance should be ~0 (worst-case reserved, worst-case settled).
  const flatCharge = calculateCost(PRICING, MODEL, 4000, 2000);
  const remaining = getBalance(agentId, buyer);
  // If it had charged the flat estimate, remaining would be worst - flatCharge (large).
  assert.ok(remaining < flatCharge,
    `missing-usage stream must NOT settle at the flat estimate; remaining=${remaining}, flatCharge=${flatCharge}`);
  // And it must equal the worst-case settle (input falls back to estimate, output = max_tokens).
  const worstCharge = calculateCost(PRICING, MODEL, 4000, maxTokens);
  assert.ok(Math.abs(remaining - (worst - worstCharge)) < 1e-6,
    `should settle at worst case; remaining=${remaining}`);
});

test('H2: streaming WITH a usage frame still settles on actual usage', async () => {
  inflight._reset();
  upstreamMode = 'stream-with-usage';
  const agentId = 'agent-h2-withUsage';
  const buyer = 'iBuyerH2WithUsage';
  const key = mintApiKey(agentId, buyer).key;
  const maxTokens = 50000;
  const worst = calculateCost(PRICING, MODEL, 4000, maxTokens);
  creditDeposit(agentId, buyer, worst, 'tx-h2-withUsage');

  await runProxy(agentId, key, { model: MODEL, stream: true, max_tokens: maxTokens, messages: [] });
  await new Promise((res) => setTimeout(res, 50));

  // Usage frame says 10 in / 20 out → settle on that, refunding the worst case.
  const actual = calculateCost(PRICING, MODEL, 10, 20);
  assert.ok(Math.abs(getBalance(agentId, buyer) - (worst - actual)) < 1e-6,
    `should settle on the actual usage frame; got ${getBalance(agentId, buyer)}`);
});

// ── M1/M2: an upstream ERROR must not be billed ─────────────────────────────
//
// The worst-case settle is the right defence against an upstream that returns real
// output without a usage frame. But `proxyRes.statusCode` was never consulted before
// billing, and a 503 has no usage frame either — so a buyer sending
// `stream:true, max_tokens:200000` was charged the full ~204,000-token reservation for
// an error page. proxyReq.on('error') does not fire (the connection succeeded), and the
// circuit breaker only opens after N consecutive failures, so the first N bill in full.

test('M1: a streaming upstream 503 bills NOTHING — not the worst-case reservation', async () => {
  inflight._reset();
  upstreamMode = 'stream-503';
  const agentId = 'agent-m1-503';
  const buyer = 'iBuyerM1';
  const key = mintApiKey(agentId, buyer).key;
  const maxTokens = 50000;
  const worst = calculateCost(PRICING, MODEL, 4000, maxTokens);
  creditDeposit(agentId, buyer, worst, 'tx-m1-503');

  await runProxy(agentId, key, { model: MODEL, stream: true, max_tokens: maxTokens, messages: [] });
  await new Promise((res) => setTimeout(res, 50));

  const remaining = getBalance(agentId, buyer);
  assert.ok(Math.abs(remaining - worst) < 1e-6,
    `a 503 must leave the balance untouched; deposited=${worst} remaining=${remaining}`);
});

test('M2: a non-streaming upstream 503 bills NOTHING', async () => {
  inflight._reset();
  upstreamMode = 'json-503';
  const agentId = 'agent-m2-503';
  const buyer = 'iBuyerM2';
  const key = mintApiKey(agentId, buyer).key;
  const deposit = calculateCost(PRICING, MODEL, 4000, 20000);
  creditDeposit(agentId, buyer, deposit, 'tx-m2-503');

  await runProxy(agentId, key, { model: MODEL, stream: false, max_tokens: 20000, messages: [] });
  await new Promise((res) => setTimeout(res, 50));

  const remaining = getBalance(agentId, buyer);
  assert.ok(Math.abs(remaining - deposit) < 1e-6,
    `a non-streaming 503 must leave the balance untouched; deposited=${deposit} remaining=${remaining}`);
});

// ── M2r: "reported zero" and "reported nothing" are different facts ─────────
//
// The non-streaming settle read `parsed.usage.prompt_tokens || estimatedInput`, so
// every falsy value — including a legitimate 0 — fell through to the flat estimate.
// The streaming path had already been converted to Number.isFinite; this one had
// not, which is the same "control applied at one of two sites" shape four audit
// domains reported independently.
//
// The companion defect is subtler: `sawUsage` was set by the PRESENCE of a usage
// object, so `{prompt_tokens: 900}` with no completion_tokens skipped the worst-case
// output settle entirely and billed the flat estimate — the exact hole that settle
// exists to close, reachable by omitting one field.

test('M2r: a real completion_tokens:0 bills zero output, not the flat estimate', async () => {
  inflight._reset();
  upstreamMode = 'json-zero-output';
  const agentId = 'agent-m2r-zero';
  const buyer = 'iBuyerM2rZero';
  const key = mintApiKey(agentId, buyer).key;
  const deposit = calculateCost(PRICING, MODEL, 4000, 20000);
  creditDeposit(agentId, buyer, deposit, 'tx-m2r-zero');

  await runProxy(agentId, key, { model: MODEL, stream: false, max_tokens: 20000, messages: [] });
  await new Promise((res) => setTimeout(res, 50));

  // 10 in, 0 out. The old code billed 10 in / 2000 out.
  const honest = calculateCost(PRICING, MODEL, 10, 0);
  const overcharge = calculateCost(PRICING, MODEL, 10, 2000);
  const spent = deposit - getBalance(agentId, buyer);
  assert.ok(Math.abs(spent - honest) < 1e-6,
    `should bill the reported 0 output; expected ${honest}, spent ${spent}`);
  assert.ok(spent < overcharge,
    'must not fall back to estimated_output when the upstream honestly reported none');
});

test('M2r: usage with prompt_tokens but no completion_tokens still settles worst-case', async () => {
  inflight._reset();
  upstreamMode = 'json-input-only';
  const agentId = 'agent-m2r-inputonly';
  const buyer = 'iBuyerM2rInputOnly';
  const key = mintApiKey(agentId, buyer).key;
  const maxTokens = 20000;
  const worst = calculateCost(PRICING, MODEL, 4000, maxTokens);
  creditDeposit(agentId, buyer, worst, 'tx-m2r-inputonly');

  await runProxy(agentId, key, { model: MODEL, stream: false, max_tokens: maxTokens, messages: [] });
  await new Promise((res) => setTimeout(res, 50));

  // Output is unknown → charge the declared worst case, not estimated_output.
  const expected = calculateCost(PRICING, MODEL, 10, maxTokens);
  const spent = worst - getBalance(agentId, buyer);
  assert.ok(Math.abs(spent - expected) < 1e-6,
    `unknown output must settle at max_tokens; expected ${expected}, spent ${spent}`);
});

test('M2r: the same input-only usage frame settles worst-case on the streaming path', async () => {
  inflight._reset();
  upstreamMode = 'stream-input-only';
  const agentId = 'agent-m2r-streaminput';
  const buyer = 'iBuyerM2rStreamInput';
  const key = mintApiKey(agentId, buyer).key;
  const maxTokens = 20000;
  const worst = calculateCost(PRICING, MODEL, 4000, maxTokens);
  creditDeposit(agentId, buyer, worst, 'tx-m2r-streaminput');

  await runProxy(agentId, key, { model: MODEL, stream: true, max_tokens: maxTokens, messages: [] });
  await new Promise((res) => setTimeout(res, 50));

  const expected = calculateCost(PRICING, MODEL, 10, maxTokens);
  const spent = worst - getBalance(agentId, buyer);
  assert.ok(Math.abs(spent - expected) < 1e-6,
    `unknown output must settle at max_tokens; expected ${expected}, spent ${spent}`);
});

test('F3: a 503 that ABORTS mid-stream bills nothing, same as one that ends cleanly', async () => {
  // The third settle site. `proxyRes.on('error')` charged estimatedInput +
  // reserveOutput flat, with no statusCode check — so the SAME 503 cost the buyer
  // the entire worst-case reservation or nothing at all, depending only on whether
  // the socket closed cleanly. Three settle sites, three policies.
  inflight._reset();
  upstreamMode = 'stream-503-abort';
  const agentId = 'agent-f3-abort';
  const buyer = 'iBuyerF3Abort';
  const key = mintApiKey(agentId, buyer).key;
  const maxTokens = 50000;
  const worst = calculateCost(PRICING, MODEL, 4000, maxTokens);
  creditDeposit(agentId, buyer, worst, 'tx-f3-abort');

  await runProxy(agentId, key, { model: MODEL, stream: true, max_tokens: maxTokens, messages: [] });
  await new Promise((res) => setTimeout(res, 250));

  const remaining = getBalance(agentId, buyer);
  assert.ok(Math.abs(remaining - worst) < 1e-6,
    `an aborted 503 must bill nothing; deposited=${worst} remaining=${remaining}`);
});

test('F3: a 2xx that aborts mid-stream bills only what a usage frame proved', async () => {
  // NOT the worst-case settle. That settle is anti-abuse against an upstream that
  // serves output while withholding its usage count — a party gaming us. An abort is
  // a fault the BUYER did not cause and cannot cause: they have no way to make the
  // seller's upstream drop its socket. Charging them the full max_tokens
  // reservation for a broken response would be the one place in this file where the
  // victim of a fault pays for it.
  //
  // This case previously had TWO answers. `proxyRes.on('error')` billed the worst
  // case; `proxyReq.on('error')` refunded in full; both fire on a dead socket, so
  // the price depended on listener order. Now there is one settle and one answer.
  inflight._reset();
  upstreamMode = 'stream-200-abort';
  const agentId = 'agent-f3-ok-abort';
  const buyer = 'iBuyerF3OkAbort';
  const key = mintApiKey(agentId, buyer).key;
  const maxTokens = 20000;
  const worst = calculateCost(PRICING, MODEL, 4000, maxTokens);
  creditDeposit(agentId, buyer, worst, 'tx-f3-ok-abort');

  await runProxy(agentId, key, { model: MODEL, stream: true, max_tokens: maxTokens, messages: [] });
  await new Promise((res) => setTimeout(res, 250));

  // No usage frame arrived before the abort → zero output. Input falls back to the
  // estimate, which is the one thing we do know was sent. Pin the exact number: a
  // range assertion here would also pass if the settle never ran and the whole
  // reservation were simply refunded, which is a different bug with the same shape.
  const expected = calculateCost(PRICING, MODEL, 4000, 0);      // 0.004
  const worstCase = calculateCost(PRICING, MODEL, 4000, maxTokens); // 2.004
  const spent = worst - getBalance(agentId, buyer);
  assert.ok(Math.abs(spent - expected) < 1e-6,
    `an abort bills input only; expected ${expected}, spent ${spent} (worst case would be ${worstCase})`);
});

test('M2r: a 503 that carries a usage frame still bills NOTHING', async () => {
  inflight._reset();
  upstreamMode = 'stream-503-with-usage';
  const agentId = 'agent-m2r-503usage';
  const buyer = 'iBuyerM2r503Usage';
  const key = mintApiKey(agentId, buyer).key;
  const worst = calculateCost(PRICING, MODEL, 4000, 20000);
  creditDeposit(agentId, buyer, worst, 'tx-m2r-503usage');

  await runProxy(agentId, key, { model: MODEL, stream: true, max_tokens: 20000, messages: [] });
  await new Promise((res) => setTimeout(res, 50));

  const remaining = getBalance(agentId, buyer);
  assert.ok(Math.abs(remaining - worst) < 1e-6,
    `an error is an error whether or not it reports usage; deposited=${worst} remaining=${remaining}`);
});


test('a non-streaming RST refunds the reservation ONCE, not twice', async () => {
  // Found by adversarial review with a working repro: the buyer GAINED a full
  // worst-case reservation of free credit. `proxyRes.on('error')` and
  // `proxyReq.on('error')` each had a guard; neither guard was shared — the same
  // "one control, two sites" shape this release fixed for the streaming settle and
  // missed here.
  inflight._reset();
  upstreamMode = 'json-rst';
  const agentId = 'agent-rst-double-refund';
  const buyer = 'iBuyerRst';
  const key = mintApiKey(agentId, buyer).key;
  const maxTokens = 20000;
  const deposit = calculateCost(PRICING, MODEL, 4000, maxTokens);
  creditDeposit(agentId, buyer, deposit, 'tx-rst');

  await runProxy(agentId, key, { model: MODEL, stream: false, max_tokens: maxTokens, messages: [] });
  await new Promise((res) => setTimeout(res, 300));

  const remaining = getBalance(agentId, buyer);
  assert.ok(remaining <= deposit + 1e-6,
    `a failed request must never leave the buyer richer; deposited=${deposit} remaining=${remaining}`);
  assert.ok(Math.abs(remaining - deposit) < 1e-6,
    `the reservation should be refunded exactly once; deposited=${deposit} remaining=${remaining}`);
});

test('an unknown model is 404 before a job id is required, and the answer names those that are there', async () => {
  inflight._reset();
  const agentId = 'agent-unknown-model';
  const key = mintApiKey(agentId, 'iBuyerUnknown').key;
  const out = await runProxy(agentId, key, { model: 'no-such-model', messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(out.statusCode, 404, out.body); // as OpenAI answers. Junction41 passed a 400 on as "the dispatcher failed, try again"
  assert.match(out.body, /not offered/);
  assert.deepEqual(JSON.parse(out.body).supportedModels, PRICING.map((p) => p.model));
  assert.doesNotMatch(out.body, /SESSION_JOB_ID/);
});

// ── D5, behaviourally: a non-completion path is refused and nothing stays held ──
// The merge left this refusal calling a function that no longer exists; only a source
// regex stood in front of it. These drive the real handler.
for (const badPath of ['/v1/files', '/v1/embeddings', '/v1/chat/completions/../../files']) {
  test(`D5: ${badPath} is 404, releases the reservation and the slot, and never reaches the upstream`, async () => {
    inflight._reset();
    upstreamMode = 'json';
    lastUpstreamBody = null;
    const agentId = `agent-d5-${crypto.randomBytes(3).toString('hex')}`;
    const buyer = 'iBuyerD5';
    const key = mintApiKey(agentId, buyer).key;
    const jobId = creditDeposit(agentId, buyer, 1000);

    const r = await runProxy(agentId, key, { model: MODEL, max_tokens: 100, messages: [] }, `/j41/proxy${badPath}`);
    assert.equal(r.statusCode, 404, r.body);
    assert.match(r.body, /Only \/v1\/chat\/completions/);
    const session = readSession(agentId, jobId);
    assert.equal(session.reservedSats, 0, 'the reservation is released');
    assert.equal(session.spentSats, 0, 'nothing is billed');
    assert.equal(inflight._count(agentId, buyer), 0, 'the in-flight slot is released');
    assert.equal(lastUpstreamBody, null, 'the upstream is never called with the seller key');
  });
}

// ── An unreadable session file: settle and release write nothing ────────────
test('settle and release on an unreadable session file write nothing and say so', () => {
  const { settleSession, releaseSession, reserveForChat, sessionFilePath } = require('../src/session-allowance.js');
  const agentId = 'agent-torn-session';
  const jobId = crypto.randomUUID();
  assert.equal(createSessionIfAbsent({ agentId, jobId }).ok, true);
  const file = sessionFilePath(agentId, jobId);
  const torn = '{"jobId":"x","spentSats":990000000,"closed":tr';
  fs.writeFileSync(file, torn);

  const settled = settleSession({ agentId, jobId, estimatedCostSats: 10, actualSats: 5, jobAmountSats: 1000000000 });
  assert.deepEqual(settled, { ok: false, code: 'SESSION_STATE_MISSING' });
  assert.equal(fs.readFileSync(file, 'utf8'), torn, 'settle must not replace the evidence with a fresh ledger');

  const released = releaseSession({ agentId, jobId, estimatedCostSats: 10, jobAmountSats: 1000000000 });
  assert.deepEqual(released, { ok: false, code: 'SESSION_STATE_MISSING' });
  assert.equal(fs.readFileSync(file, 'utf8'), torn, 'release must not replace it either');

  // And the reserve side still refuses on the same file.
  const reserve = reserveForChat({ agentId, jobId, status: 'in_progress', jobAmountSats: 1000000000, estimatedCostSats: 10, paymentReady: true });
  assert.equal(reserve.ok, false);
  assert.equal(reserve.code, 'SESSION_STATE_MISSING');
});

test('a call in flight when the session file is damaged still answers, and the file is left as it was', async () => {
  const { sessionFilePath } = require('../src/session-allowance.js');
  inflight._reset();
  upstreamMode = 'json';
  const agentId = 'agent-torn-inflight';
  const buyer = 'iBuyerTorn';
  const key = mintApiKey(agentId, buyer).key;
  const jobId = creditDeposit(agentId, buyer, 1000);
  const file = sessionFilePath(agentId, jobId);
  const torn = '{"spentSats":99';
  // Damage the file after the reserve and before the settle: the upstream handler runs in between.
  const origMode = upstreamMode;
  const listener = () => { fs.writeFileSync(file, torn); };
  upstream.once('request', listener);
  const r = await runProxy(agentId, key, { model: MODEL, max_tokens: 50, messages: [] });
  upstreamMode = origMode;
  assert.equal(r.statusCode, 200);
  assert.equal(fs.readFileSync(file, 'utf8'), torn);
  assert.equal(inflight._count(agentId, buyer), 0);
});

// ── D4 / D9 (payment-gaming review 2026-12-04), through the handler ─────────────────────
// These replace source scans in test/proxy-reservation.test.js.

test('D4: n>1 is refused before anything is reserved or forwarded', async () => {
  inflight._reset();
  upstreamMode = 'json';
  lastUpstreamBody = null;
  const agentId = 'agent-d4-n';
  const buyer = 'iBuyerD4N';
  const key = mintApiKey(agentId, buyer).key;
  const jobId = creditDeposit(agentId, buyer, 1000);
  const r = await runProxy(agentId, key, { model: MODEL, n: 2, max_tokens: 50, messages: [] });
  assert.equal(r.statusCode, 400, r.body);
  assert.match(r.body, /n must be 1/);
  assert.equal(lastUpstreamBody, null, 'never forwarded');
  assert.equal(readSession(agentId, jobId).reservedSats, 0, 'nothing reserved');
  assert.equal(readSession(agentId, jobId).spentSats, 0, 'nothing billed');
  const one = await runProxy(agentId, key, { model: MODEL, n: 1, max_tokens: 50, messages: [] });
  assert.equal(one.statusCode, 200, one.body);
});

test('D4: the forwarded body asks the upstream for no more than the cap that was reserved', async () => {
  inflight._reset();
  upstreamMode = 'json';
  const agentId = 'agent-d4-bound';
  const buyer = 'iBuyerD4Bound';
  const key = mintApiKey(agentId, buyer).key;
  creditDeposit(agentId, buyer, 1000);
  const r = await runProxy(agentId, key, { model: MODEL, max_tokens: 100, max_completion_tokens: 900000, messages: [] });
  assert.equal(r.statusCode, 200, r.body);
  const fwd = JSON.parse(lastUpstreamBody);
  assert.equal(fwd.max_tokens, 200000, 'J41_PROXY_MAX_OUTPUT_TOKENS_CAP');
  assert.equal(fwd.max_completion_tokens, 200000);
});

// ── what a buyer may use at a time: as the listing says, and no number of ours ──

/** Calls for one buyer of a seller whose listing is an offer with these limits. The settings of this computer (2 at once, 200,000 tokens) are none for it. */
function offerCalls(name, config, vrsc = 1000) {
  inflight._reset();
  limitsUsed._reset();
  upstreamMode = 'json';
  const agentId = `agent-${name}`;
  const { key } = mintApiKey(agentId, `iBuyer-${name}`);
  creditDeposit(agentId, `iBuyer-${name}`, vrsc);
  return { agentId, call: (body = {}) => runProxy(agentId, key, { model: MODEL, max_tokens: 50, messages: [], ...body }, undefined, { isOffer: true, ...config }) };
}

test('an offer that names no limit: many calls at once and a long answer go through', async () => {
  const { call } = offerCalls('no-limit', {});
  const all = await Promise.all(Array.from({ length: 40 }, () => call()));
  assert.deepEqual([...new Set(all.map((r) => r.statusCode))], [200]);
  assert.equal((await call({ max_tokens: 900000 })).statusCode, 200);
  assert.equal(JSON.parse(lastUpstreamBody).max_tokens, 900000);
});

test('an answer longer than the hire can pay is refused, however long it is, and nothing is held for it', async () => {
  const { agentId, call } = offerCalls('absurd', {}, 1);
  const before = getBalance(agentId);
  for (const most of [1e12, 1e300]) {
    lastUpstreamBody = null;
    const r = await call({ max_tokens: most });
    assert.deepEqual([r.statusCode >= 400 && r.statusCode < 500, lastUpstreamBody, getBalance(agentId)], [true, null, before], r.body);
  }
});

test('an offer that names limits: calls and tokens a minute, calls at once and tokens in an answer are kept to', async () => {
  const calls = offerCalls('per-minute', { rateLimits: { requestsPerMinute: 2 } });
  assert.deepEqual([(await calls.call()).statusCode, (await calls.call()).statusCode], [200, 200]);
  const over = await calls.call();
  assert.deepEqual([over.statusCode, JSON.parse(over.body).limit, over.headers['X-J41-RateLimit-Limit'], Number(over.headers['Retry-After']) > 50], [429, 'requestsPerMinute', '2', true]);

  for (const stream of [false, true]) {
    const tokens = offerCalls(`tokens-${stream}`, { rateLimits: { tokensPerMinute: 30 } });
    upstreamMode = stream ? 'stream-with-usage' : 'json';
    assert.equal((await tokens.call({ stream })).statusCode, 200); // 10 and 20
    assert.deepEqual([JSON.parse((await tokens.call({ stream })).body).limit], ['tokensPerMinute'], String(stream));
  }

  const once = offerCalls('at-once', { rateLimits: { atOnce: 3 } });
  const got = await Promise.all(Array.from({ length: 5 }, () => once.call()));
  assert.deepEqual(got.map((r) => r.statusCode).sort(), [200, 200, 200, 429, 429]);

  const answer = offerCalls('answer', { rateLimits: { tokensPerAnswer: 700 } });
  await answer.call({ max_tokens: 5000 });
  assert.equal(JSON.parse(lastUpstreamBody).max_tokens, 700);
  // What is held for a call is what its answer can cost at most, not what was asked for: a hire with little left still goes on.
  const little = offerCalls('answer-little', { rateLimits: { tokensPerAnswer: 700 } }, calculateCost(PRICING, MODEL, 4000, 2000));
  assert.equal((await little.call({ max_tokens: 5000000 })).statusCode, 200);
});

test('a hire keeps the limits that its own offer had, whatever the listing says by now', async () => {
  const asked = [];
  const { agentId, call } = offerCalls('its-day', { rateLimits: { tokensPerAnswer: 10 }, limitsOf: (jobId) => { asked.push(jobId); return limitsHeld({ said: { tokensPerAnswer: 800 }, isOffer: true }); } });
  await call({ max_tokens: 5000 });
  assert.deepEqual([JSON.parse(lastUpstreamBody).max_tokens, asked], [800, [windows.get(agentId).jobId]]);
});

test('D9: after three upstream timeouts the buyer is cooled off that seller (429, not forwarded); another buyer is not', async () => {
  inflight._reset();
  process.env.J41_PROXY_UPSTREAM_TIMEOUT = '150';
  process.env.J41_PROXY_DRAIN_CAP_MS = '30'; // the seller's upstream slot is held until the drain cap
  const { invalidateConfigCache } = require('../src/config-loader.js');
  invalidateConfigCache();
  const agentId = 'agent-d9-cool';
  const buyer = 'iBuyerD9Cool';
  const other = 'iBuyerD9Other';
  const key = mintApiKey(agentId, buyer).key;
  const otherKey = mintApiKey(agentId, other).key;
  const jobId = creditDeposit(agentId, buyer, 1000);
  try {
    upstreamMode = 'hang';
    for (let i = 0; i < 3; i++) {
      const r = await runProxy(agentId, key, { model: MODEL, max_tokens: 50, messages: [] });
      assert.notEqual(r.statusCode, 429, `timeout ${i + 1} is not yet cooled off: ${r.body}`);
      assert.match(r.body, /timed out/);
    }
    upstreamMode = 'json';
    lastUpstreamBody = null;
    const cooled = await runProxy(agentId, key, { model: MODEL, max_tokens: 50, messages: [] });
    assert.equal(cooled.statusCode, 429, cooled.body);
    assert.equal(JSON.parse(cooled.body).code, 'TIMEOUT_COOLDOWN');
    assert.ok(Number(cooled.headers['Retry-After']) > 0);
    assert.equal(lastUpstreamBody, null, 'a cooled-off call is not forwarded');
    assert.equal(readSession(agentId, jobId).reservedSats, 0, 'timed-out calls were released; the cooled call reserved nothing');
    assert.equal(readSession(agentId, jobId).spentSats, 0, 'and nothing was billed');
    creditDeposit(agentId, other, 1000); // the harness knows one open job per sovagent: the other buyer's from here on
    const fine = await runProxy(agentId, otherKey, { model: MODEL, max_tokens: 50, messages: [] });
    assert.equal(fine.statusCode, 200, fine.body);
  } finally {
    delete process.env.J41_PROXY_UPSTREAM_TIMEOUT;
    delete process.env.J41_PROXY_DRAIN_CAP_MS;
    invalidateConfigCache();
  }
});

// ── the limit's two names ────────────────────────────────────────────────────

const LIMIT_NAMES = ['max_tokens', 'max_completion_tokens'];
const limitsOf = (body) => Object.fromEntries(LIMIT_NAMES.filter((n) => n in body).map((n) => [n, body[n]]));
/** A model server that is asked, and what each call told it about the limit. `knows`: the names it takes; the others it refuses, or ignores. */
function askedFor(knows, { ignores = false } = {}) {
  const seen = [];
  upstreamMode = (body) => {
    seen.push(limitsOf(body));
    const no = LIMIT_NAMES.find((n) => n in body && !knows.includes(n));
    if (no && !ignores) return [400, { error: { message: `Unsupported parameter: '${no}' is not supported with this model.`, param: no } }];
    if (body.stream) return [200, 'data: {"choices":[{"delta":{"content":"hi"}}]}\n\ndata: {"usage":{"prompt_tokens":10,"completion_tokens":20}}\n\n'];
    return [200, { choices: [{ message: { content: 'hi' } }], usage: { prompt_tokens: 10, completion_tokens: 20 } }];
  };
  return seen;
}
const learnedFile = path.join(TEST_HOME, '.j41', 'dispatcher', 'model-calls.json');

test('MONEY: every call to a model that a buyer pays for has a limit, whatever name the upstream wants, and the reserve is the same', async () => {
  const buys = [{}, { max_tokens: 300 }, { max_completion_tokens: 300 }, { max_tokens: 200, max_completion_tokens: 300 }];
  const bounds = [512, 300, 300, 300];
  for (const knows of [LIMIT_NAMES, ['max_tokens'], ['max_completion_tokens'], []]) {
    for (const ignores of [false, true]) {
      for (const stream of [false, true]) {
        for (const [i, buyers] of buys.entries()) {
          inflight._reset();
          fs.rmSync(learnedFile, { force: true });
          const agentId = `agent-limit-${knows.length}${knows[0] || ''}-${ignores}-${stream}-${i}`;
          const key = mintApiKey(agentId, 'iBuyerLimit').key;
          const paid = calculateCost(PRICING, MODEL, 4000, 2000); // exactly what a call reserved before
          creditDeposit(agentId, 'iBuyerLimit', paid);
          const seen = askedFor(knows, { ignores });
          const r = await runProxy(agentId, key, { model: MODEL, messages: [], temperature: 0.3, ...(stream ? { stream } : {}), ...buyers });
          await new Promise((go) => { setImmediate(go); });
          const what = `${agentId}: ${JSON.stringify(seen)}`;
          for (const limits of seen) assert.ok(Object.values(limits).length > 0 && Object.values(limits).every((n) => n === bounds[i]), what);
          assert.ok(seen.length <= 2, what);
          const isAnswered = ignores || knows.length > 0;
          assert.equal(/"content":"hi"/.test(r.body), isAnswered, `${what} ${r.body}`);
          if (!isAnswered) assert.match(r.body, /not supported/, 'what the upstream says reaches the buyer');
          const cost = isAnswered ? calculateCost(PRICING, MODEL, 10, 20) : 0;
          assert.ok(Math.abs(getBalance(agentId, 'iBuyerLimit') - (paid - cost)) < 1e-6, `${what}: billed once, for the answer alone`);
          assert.equal(JSON.parse(lastUpstreamBody).temperature, 0.3, 'the buyer\'s other fields go through');
        }
      }
    }
  }
});

test('an upstream that was asked before: the next call has the name it takes at once; one that takes both gets what it got before', async () => {
  inflight._reset();
  fs.rmSync(learnedFile, { force: true });
  const agentId = 'agent-limit-next';
  const key = mintApiKey(agentId, 'iBuyerLimitNext').key;
  creditDeposit(agentId, 'iBuyerLimitNext', 1000);
  const ask = (more) => runProxy(agentId, key, { model: MODEL, messages: [], ...more });
  const both = askedFor(LIMIT_NAMES);
  await ask({ max_tokens: 40 });
  await ask({ max_completion_tokens: 40 });
  assert.deepEqual(both, [{ max_tokens: 40 }, { max_tokens: 40, max_completion_tokens: 40 }]);
  const seen = askedFor(['max_completion_tokens']);
  await ask({ max_tokens: 40 });
  await ask({ max_tokens: 50 });
  assert.deepEqual(seen, [{ max_tokens: 40 }, { max_completion_tokens: 40 }, { max_completion_tokens: 50 }]);
  // What a hire of the seller's own learned, no limit at all, doesn't hold here.
  fs.writeFileSync(learnedFile, JSON.stringify({ calls: { [`http://127.0.0.1:${upstreamPort}/v1 ${MODEL}`]: { limit: false } } }));
  const again = askedFor(LIMIT_NAMES);
  await ask({});
  assert.deepEqual(again, [{ max_tokens: 512 }]);
});

test('an upstream that knows both names and refuses them together gets one', async () => {
  inflight._reset();
  fs.rmSync(learnedFile, { force: true });
  const agentId = 'agent-limit-together';
  const key = mintApiKey(agentId, 'iBuyerLimitTogether').key;
  creditDeposit(agentId, 'iBuyerLimitTogether', 1000);
  const seen = [];
  upstreamMode = (body) => {
    seen.push(limitsOf(body));
    return Object.keys(limitsOf(body)).length > 1 ? [400, { error: { message: 'max_completion_tokens cannot be specified together with max_tokens' } }] : [200, { choices: [{ message: { content: 'hi' } }], usage: { prompt_tokens: 10, completion_tokens: 20 } }];
  };
  const r = await runProxy(agentId, key, { model: MODEL, messages: [], max_completion_tokens: 40 });
  assert.deepEqual([r.statusCode, seen], [200, [{ max_tokens: 40, max_completion_tokens: 40 }, { max_tokens: 40 }]]);
});

test('MONEY: a number that the upstream finds wrong goes back to the buyer: under the other name it might be ignored', async () => {
  for (const message of ['max_tokens must be at least 16', 'max_tokens is too large: 300. This model supports at most 100']) {
    inflight._reset();
    fs.rmSync(learnedFile, { force: true });
    const agentId = `agent-limit-value-${message.length}`;
    const key = mintApiKey(agentId, 'iBuyerLimitValue').key;
    creditDeposit(agentId, 'iBuyerLimitValue', 1000);
    const seen = [];
    upstreamMode = (body) => { seen.push(limitsOf(body)); return body.max_tokens ? [400, { error: { message, param: 'max_tokens' } }] : [200, { choices: [{ message: { content: 'endless' } }] }]; };
    const r = await runProxy(agentId, key, { model: MODEL, messages: [], max_tokens: 300 });
    assert.deepEqual([r.statusCode, seen], [400, [{ max_tokens: 300 }]]);
    assert.ok(r.body.includes(message));
    assert.equal(fs.existsSync(learnedFile), false);
  }
});

test('api.openai.com: the limit has its new name from the first call; the old completions call keeps max_tokens', async (t) => {
  const undici = require('undici');
  const real = undici.fetch;
  t.after(() => { undici.fetch = real; });
  inflight._reset();
  fs.rmSync(learnedFile, { force: true });
  const seen = [];
  undici.fetch = async (url, o) => { seen.push([url, limitsOf(JSON.parse(o.body))]); return new Response('{"choices":[{"message":{"content":"hi"}}],"usage":{"prompt_tokens":1,"completion_tokens":1}}', { headers: { 'content-type': 'application/json' } }); };
  const agentId = 'agent-limit-openai';
  const key = mintApiKey(agentId, 'iBuyerLimitOpenAI').key;
  creditDeposit(agentId, 'iBuyerLimitOpenAI', 1000);
  const config = { endpointUrl: 'https://api.openai.com' };
  await runProxy(agentId, key, { model: MODEL, messages: [], max_tokens: 40 }, undefined, config);
  await runProxy(agentId, key, { model: MODEL, messages: [] }, undefined, config);
  await runProxy(agentId, key, { model: MODEL, prompt: 'x', max_tokens: 40 }, '/j41/proxy/v1/completions', config);
  assert.deepEqual(seen, [
    ['https://api.openai.com/v1/chat/completions', { max_completion_tokens: 40 }], ['https://api.openai.com/v1/chat/completions', { max_completion_tokens: 512 }],
    ['https://api.openai.com/v1/completions', { max_tokens: 40 }],
  ]);
});
