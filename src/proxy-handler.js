/**
 * API Proxy Handler — forwards buyer requests to seller's backend.
 * Validates API keys, checks credit, meters usage, adds J41 headers.
 * Supports both streaming (SSE) and non-streaming responses.
 */

const crypto = require('crypto');
const dns = require('dns').promises;
const net = require('net');
const { findKeyOwner, recordUsage } = require('./api-key-manager');
const { acquire: acquireInflight, release: releaseInflight } = require('./proxy-inflight.js');
const { limitsHeld, noteTokens, overLimit } = require('./proxy-limits');
const { loadDispatcherConfig } = require('./config-loader.js');
const { networkCurrency } = require('./wallet.js');
const { completionText, settleTokenCounts } = require('./proxy-settle');
const { jobPaymentReady } = require('./job-payment');
const { LIMITS, startingForm, refusedField, isAboutName } = require('./executors/model-call');
const { answers, callOf } = require('./proxy-answers');
const { learnedOf, remember } = require('./model-learned');
const {
  assertSessionJobId,
  reserveForChat,
  releaseSession,
  settleSession,
  estimateCostSats,
  jobAmountSats,
  jobSellerId,
  jobBuyerId,
  partiesMatch,
  sessionHttpStatus,
  sessionErrorBody,
  remainingHeader,
  readSession,
} = require('./session-allowance');

/**
 * Resolve the worst-case output tokens to RESERVE for a request (audit H3).
 *
 * The buyer must have balance covering the MAX they could consume, not a flat
 * 2000-token estimate. We take the larger of the configured output estimate and
 * the request's declared max_tokens, bounded by `most`, the tokens in one answer that the seller promises
 * (proxy-limits.js; null: no limit). A request that asks for more than its hire has left is refused.
 *
 * @returns {number} output-token count to reserve against.
 */
function worstCaseOutputTokens(parsedBody, cfg, most = null) {
  const estOut = cfg.proxy.estimated_output_tokens;
  // D4 (payment-gaming review 2026-12-04): OpenAI-style upstreams honor
  // max_completion_tokens as well as max_tokens; reserving on max_tokens alone let a
  // buyer reserve 32 tokens and be served 200k. Take the larger declared value.
  const raw = declaredOutputTokens(parsedBody);
  // No / invalid limit declared → fall back to the flat estimate (the buyer
  // didn't ask for more than the default). A declared value is bounded.
  if (!Number.isFinite(raw) || raw <= 0) return estOut;
  return Math.max(estOut, Math.min(raw, most ?? Infinity));
}

const SOON = 2; // seconds
/** `isSoon`: the same call can go through in a moment. */
function endSessionError(res, releaseOnce, code, { isSoon = false, ...extra }) {
  if (typeof releaseOnce === 'function') releaseOnce();
  if (res.headersSent || res.writableEnded) return;
  const status = sessionHttpStatus(code);
  res.writeHead(status, { 'Content-Type': 'application/json', ...(isSoon && { 'Retry-After': String(SOON) }) });
  res.end(JSON.stringify({ ...sessionErrorBody({ code, ...extra }), ...(isSoon && { message: 'The seller\'s program is about to open this hire. Send the same call again in a moment.' }) }));
}

// D9: per (seller, buyer) upstream-timeout window.
const TIMEOUT_WINDOW_MS = 10 * 60 * 1000;
const TIMEOUT_LIMIT = 3;
const _upstreamTimeouts = new Map(); // key -> [timestamps]
function _toKey(agentId, buyer) { return `${agentId}\u0000${buyer}`; }
function noteUpstreamTimeout(agentId, buyer, now = Date.now()) {
  const k = _toKey(agentId, buyer);
  const recent = (_upstreamTimeouts.get(k) || []).filter((t) => now - t < TIMEOUT_WINDOW_MS);
  recent.push(now);
  _upstreamTimeouts.set(k, recent);
  if (_upstreamTimeouts.size > 10000) _upstreamTimeouts.delete(_upstreamTimeouts.keys().next().value);
}
/** ms until this buyer may call this seller again; 0 = allowed. */
function timeoutCooldownMs(agentId, buyer, now = Date.now()) {
  const recent = (_upstreamTimeouts.get(_toKey(agentId, buyer)) || []).filter((t) => now - t < TIMEOUT_WINDOW_MS);
  if (recent.length < TIMEOUT_LIMIT) return 0;
  return TIMEOUT_WINDOW_MS - (now - recent[recent.length - TIMEOUT_LIMIT]);
}

/** D5: the normalized request path is one of the metered completion endpoints. */
function isMeteredUpstreamPath(upstreamPath) {
  let p;
  try {
    p = new URL(String(upstreamPath || ''), 'http://placeholder.invalid').pathname;
  } catch {
    return false;
  }
  return /^\/(v1\/)?(chat\/)?completions\/?$/.test(p);
}

function declaredOutputTokens(parsedBody) {
  const vals = [parsedBody && parsedBody.max_tokens, parsedBody && parsedBody.max_completion_tokens]
    .map(Number)
    .filter((v) => Number.isFinite(v) && v > 0);
  return vals.length ? Math.max(...vals) : NaN;
}

/**
 * Input tokens to RESERVE (D4). A flat configured estimate let one huge prompt be
 * reserved at a few hundred tokens; settle then drove the balance negative and a
 * throwaway identity walked away from the debt. Reserve at least ~1 token per 3 bytes
 * of the request body — an over-estimate for any tokenizer — and settle refunds down to
 * the real usage.
 */
function reservedInputTokens(bodyText, cfg) {
  const est = Number(cfg && cfg.proxy && cfg.proxy.estimated_input_tokens) || 0;
  const bytes = Buffer.byteLength(typeof bodyText === 'string' ? bodyText : String(bodyText || ''), 'utf8');
  return Math.max(est, Math.ceil(bytes / 3));
}

/**
 * Bound what the upstream may generate to what was reserved (D4): both limit fields
 * carry the capped value, so the upstream cannot produce more than the buyer paid to
 * reserve. Mutates parsedBody (it is re-serialized as the forwarded body).
 */
function boundForwardedOutput(parsedBody, most = null) {
  const declared = declaredOutputTokens(parsedBody);
  const bound = Number.isFinite(declared) ? Math.min(declared, most ?? Infinity) : null;
  if (bound !== null) {
    parsedBody.max_tokens = bound;
    if (parsedBody.max_completion_tokens !== undefined) parsedBody.max_completion_tokens = bound;
  }
}

/**
 * The name under which the limit goes to this upstream. Until it is known to take only one name, max_tokens goes along always, and
 * max_completion_tokens where the buyer sent it: one that knows only one of the two is bounded all the same. It never goes without:
 * what is reserved is reckoned from it. Mutates parsedBody, whose two fields are bounded already.
 */
function nameForwardedLimit(parsedBody, name) {
  if (!name) return;
  const bound = declaredOutputTokens(parsedBody);
  for (const n of LIMITS) delete parsedBody[n];
  parsedBody[name] = bound;
}

/**
 * The other name for the limit, where the upstream says that it doesn't know the one it got; else null. A wrong number stays the buyer's to
 * change: under another name, one that ignores what it doesn't know would answer without end.
 */
function otherLimitName(status, text, parsedBody) {
  const field = refusedField(status, text, parsedBody);
  return LIMITS.includes(field) && isAboutName(text) ? LIMITS.find((n) => n !== field) : null;
}

/**
 * Normalize an IPv6 address string to its canonical compressed form using
 * Node's net module so we can compare against well-known loopback/private
 * forms without maintaining a hand-rolled list of string variants.
 *
 * Returns null when the input is not a valid IPv6 address.
 */
function _canonicalizeIPv6(ip) {
  // net.isIPv6 accepts the input; Node normalizes via the underlying OS
  // inet_pton but doesn't expose a standalone normalize.  We use a
  // quick expand-then-compress approach in pure JS instead:
  //   1. Expand "::" shorthand to full 8 groups.
  //   2. Remove leading zeros in each group.
  //   3. Return the normalized form for comparison.
  try {
    // Split on "::" (at most one occurrence in valid v6)
    const halves = ip.split('::');
    if (halves.length > 2) return null;

    // Expand "::" shorthand into 8 full numeric groups for loopback/zero checks
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves.length === 2 ? (halves[1] ? halves[1].split(':') : []) : [];

    const missing = 8 - left.length - right.length;
    if (missing < 0) return null; // malformed
    const full = [...left, ...Array(missing).fill('0'), ...right];
    if (full.length !== 8) return null;

    // Parse each group as hex (handles leading zeros)
    return full.map(g => parseInt(g, 16));
  } catch {
    return null;
  }
}

function isPrivateIp(ip) {
  if (!ip) return false;
  const v = net.isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split('.').map(Number);
    if (a === 10) return true;
    if (a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 0) return true;
    return false;
  }
  if (v === 6) {
    const lo = ip.toLowerCase();

    // Fast-path: already-compressed canonical loopback / unspecified
    if (lo === '::1' || lo === '::') return true;

    // Link-local, ULA (fc00::/7)
    if (lo.startsWith('fe80:') || lo.startsWith('fc') || lo.startsWith('fd')) return true;

    // IPv4-mapped IPv6 in DOTTED notation: ::ffff:a.b.c.d
    const mDotted = lo.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mDotted) return isPrivateIp(mDotted[1]);

    // IPv4-mapped IPv6 in HEX notation: ::ffff:7f00:1 (= ::ffff:127.0.0.1)
    // Groups are 0000:ffff followed by two hex groups encoding the IPv4 addr.
    const groups = _canonicalizeIPv6(lo);
    if (groups) {
      // Loopback: all-zeros then 1  (0:0:0:0:0:0:0:1)
      // Note: deprecated IPv4-compatible ::1.x.x.x forms may over-match here — blocked safe-side (RFC 4291 deprecates them).
      if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 &&
          groups[3] === 0 && groups[4] === 0 && groups[5] === 0 &&
          groups[6] === 0 && groups[7] === 1) return true;

      // IPv4-mapped: 0:0:0:0:0:ffff:<hi16>:<lo16>
      if (groups[0] === 0 && groups[1] === 0 && groups[2] === 0 &&
          groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff) {
        // Reconstruct the embedded IPv4 address
        const hi = groups[6];
        const lo16 = groups[7];
        const a4 = (hi >>> 8) & 0xff;
        const b4 = hi & 0xff;
        const c4 = (lo16 >>> 8) & 0xff;
        const d4 = lo16 & 0xff;
        return isPrivateIp(`${a4}.${b4}.${c4}.${d4}`);
      }

      // Unspecified address (::)
      if (groups.every(g => g === 0)) return true;
    }

    return false;
  }
  return false;
}

/**
 * Resolve and SSRF-check an upstream hostname.
 *
 * Returns { safe: true, resolvedIp: string } on success so the caller can
 * PIN the http.request `lookup` option to the already-validated address,
 * closing the DNS-rebind TOCTOU window (Fix 2 — DNS pin).
 *
 * When the hostname is already a bare IP literal we skip dns.lookup and
 * return the literal as resolvedIp.
 */
async function checkUpstreamHostSafe(hostname, cfg, allowPrivate = false) {
  // allowPrivate is a PER-LEASE allowance (compute-supply sets config.allowPrivate on
  // a home-GPU lease) — it opens the guard for this one upstream WITHOUT the global
  // runtime.allow_local_upstream, which would disarm SSRF protection fleet-wide.
  if (cfg.runtime.allow_local_upstream || allowPrivate) return { safe: true, resolvedIp: null };
  const lc = hostname.toLowerCase();
  if (lc === 'localhost' || lc.endsWith('.localhost') || lc.endsWith('.local') || lc.endsWith('.internal')) {
    return { safe: false, reason: `hostname "${hostname}" is a local/internal name` };
  }
  if (net.isIP(hostname)) {
    if (isPrivateIp(hostname)) return { safe: false, reason: `upstream IP ${hostname} is private/loopback/link-local` };
    return { safe: true, resolvedIp: hostname };
  }
  try {
    const addrs = await dns.lookup(hostname, { all: true });
    for (const a of addrs) {
      if (isPrivateIp(a.address)) {
        return { safe: false, reason: `hostname ${hostname} resolves to private address ${a.address}` };
      }
    }
    // Prefer IPv4: this host's IPv6 path to NVIDIA hangs (60s proxy timeout,
    // meter refund). dns.lookup({all:true}) often returns AAAA first.
    const v4 = addrs.find(a => a.family === 4);
    const pinnedIp = (v4 || addrs[0])?.address || null;
    return { safe: true, resolvedIp: pinnedIp };
  } catch (e) {
    return { safe: false, reason: `DNS lookup failed for ${hostname}: ${e.message}` };
  }
}

// Safe response headers to forward from upstream (allowlist)
const SAFE_HEADERS = new Set([
  'content-type', 'content-length', 'cache-control', 'vary',
  'x-request-id', 'x-ratelimit-limit', 'x-ratelimit-remaining',
  'x-ratelimit-reset', 'openai-model', 'openai-processing-ms',
]);

/**
 * Node 22 http.request lookup with `{ all: true }` expects
 * cb(null, [{ address, family }]). A bare string → Invalid IP address: undefined → CF 502.
 */
function makePinnedLookup(pinnedIp) {
  const family = String(pinnedIp).includes(':') ? 6 : 4;
  return (hostname, opts, cb) => {
    if (typeof opts === 'function') {
      cb = opts;
      opts = {};
    }
    if (opts && opts.all) {
      cb(null, [{ address: pinnedIp, family }]);
      return;
    }
    cb(null, pinnedIp, family);
  };
}

// NVIDIA integrate hangs Node https.request (HTTP/2 ALPN) from this host.
// Labour already uses undici allowH2:false; GET /v1/models returns 200 on
// https.request while POST /chat/completions sits until proxy timeout → 504.
function http1Fetch() {
  const undici = require('undici');
  // New Agent per request. A shared keep-alive pool to integrate.api.nvidia.com
  // reused aborted sockets across duskseek AND moonkimi (same host, two keys),
  // so a 90s abort on one listing hung the next listing until the same abort.
  const dispatcher = new undici.Agent({
    allowH2: false,
    connections: 1,
    keepAliveTimeout: 1,
  });
  return {
    fetch: undici.fetch,
    dispatcher,
    close() { dispatcher.close().catch(() => {}); },
    destroy() { try { dispatcher.destroy(); } catch { /* already closed */ } },
  };
}

// One in-flight NVIDIA POST per seller. Aborting a 95s hang RSTs the NIM but
// leaves it generating; the next Mac chat queues behind that zombie and 504s
// too. Gate + drain (no abort) lets the slot free before the next POST.
// Only there: elsewhere the seller's pool says how many go at once (J41_UPSTREAM_MAX_CONCURRENT).
const _upstreamGates = new Map();
function withUpstreamGate(key, fn) {
  const prev = _upstreamGates.get(key) || Promise.resolve();
  let unlock = () => {};
  const mine = new Promise((resolve) => { unlock = resolve; });
  _upstreamGates.set(key, prev.then(() => mine, () => mine));
  return prev.catch(() => {}).then(fn).finally(() => unlock());
}

function applyUpstreamModelAlias(parsedBody, config) {
  if (!parsedBody || typeof parsedBody !== 'object') return;
  const requested = parsedBody.model;
  const aliases = config && config.upstreamModelAlias;
  if (!requested || !aliases || typeof aliases !== 'object') return;
  const mapped = aliases[requested];
  if (typeof mapped === 'string' && mapped) {
    parsedBody.model = mapped;
    console.log(`[PROXY] alias ${requested} -> ${mapped}`);
  }
}

function nvidiaIntegrateHost(config) {
  try {
    return new URL(config && config.endpointUrl).hostname === 'integrate.api.nvidia.com';
  } catch {
    return false;
  }
}

/**
 * NVIDIA DeepSeek V4 / Kimi default thinking ON. Buyer CLI chat sends only
 * {model, messages}, so Flash fills max_tokens with reasoning_content and
 * sits until the 60s abort. Inject thinking:false when the buyer did not
 * opt in. Loopback / non-NVIDIA sellers are left untouched.
 */
function applyUpstreamThinkingDefault(parsedBody, config) {
  if (!parsedBody || typeof parsedBody !== 'object') return;
  if (!nvidiaIntegrateHost(config)) return;
  if (parsedBody.thinking != null || parsedBody.reasoning_effort != null) return;
  const ctk = parsedBody.chat_template_kwargs;
  if (ctk && typeof ctk === 'object' &&
      (ctk.thinking != null || ctk.enable_thinking != null || ctk.reasoning_effort != null)) {
    return;
  }
  const model = String(parsedBody.model || '').toLowerCase();
  // Kimi-K3 thinking is always on. Sending thinking:false makes integrate
  // hold the socket with no headers until we abort. DeepSeek Flash accepts it.
  if (/kimi|moonshot/.test(model)) {
    parsedBody.reasoning_effort = 'low';
    return;
  }
  parsedBody.chat_template_kwargs = Object.assign(
    {},
    ctk && typeof ctk === 'object' ? ctk : {},
    { thinking: false, reasoning_effort: 'low' },
  );
}

/**
 * NVIDIA non-stream holds HTTP headers until the full completion is ready, so
 * a slow CoT looks like a dead socket until we abort. Ask for SSE internally;
 * the buyer still gets a normal JSON chat.completion unless they asked to stream.
 */
function applyUpstreamNimStream(parsedBody, config, buyerStreaming) {
  if (buyerStreaming) return;
  if (!parsedBody || typeof parsedBody !== 'object') return;
  if (!nvidiaIntegrateHost(config)) return;
  parsedBody.stream = true;
  const so = (parsedBody.stream_options && typeof parsedBody.stream_options === 'object')
    ? { ...parsedBody.stream_options, include_usage: true }
    : { include_usage: true };
  parsedBody.stream_options = so;
}

/** @param {string} [askedModel] - the model that was asked there: it answered, where the provider doesn't say which one did */
function assembleSseChatCompletion(raw, askedModel) {
  let id;
  let modelName;
  let created;
  let content = '';
  let reasoning = '';
  let finish = 'stop';
  let usage;
  const consume = (json) => {
    if (!json || json === '[DONE]') return;
    let frame;
    try { frame = JSON.parse(json); } catch { return; }
    if (frame.id) id = frame.id;
    if (frame.model) modelName = frame.model;
    if (frame.created) created = frame.created;
    if (frame.usage) usage = frame.usage;
    const choice = frame.choices && frame.choices[0];
    if (!choice) return;
    if (choice.finish_reason) finish = choice.finish_reason;
    const delta = choice.delta || {};
    const msg = choice.message || {};
    if (typeof delta.content === 'string') content += delta.content;
    if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content;
    if (typeof delta.reasoning === 'string') reasoning += delta.reasoning;
    if (typeof msg.content === 'string') content += msg.content;
    if (typeof msg.reasoning_content === 'string') reasoning += msg.reasoning_content;
  };
  for (const line of String(raw || '').split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    consume(line.slice(5).trim());
  }
  const message = { role: 'assistant', content: content || null };
  if (reasoning) message.reasoning_content = reasoning;
  if ((message.content == null || message.content === '') && reasoning) {
    message.content = reasoning;
  }
  return {
    id: id || 'chatcmpl-j41',
    object: 'chat.completion',
    created: created || Math.floor(Date.now() / 1000),
    model: modelName || askedModel || '',
    choices: [{ index: 0, message, finish_reason: finish }],
    usage,
  };
}

async function readUpstreamChatBody(upstreamRes, askedModel) {
  const ctype = String((upstreamRes.headers && (upstreamRes.headers.get
    ? upstreamRes.headers.get('content-type')
    : upstreamRes.headers['content-type'])) || '');
  if (!/text\/event-stream/i.test(ctype)) {
    return Buffer.from(await upstreamRes.arrayBuffer());
  }
  let raw = '';
  for await (const chunk of upstreamRes.body) {
    raw += Buffer.from(chunk).toString();
  }
  return Buffer.from(JSON.stringify(assembleSseChatCompletion(raw, askedModel)));
}

/**
 * The head that says which model answers. A seller may set another than the one asked for, whose price stays. The first name that can stand in a
 * head counts: the provider's own word on it before the name that was asked there.
 */
function modelHead(...names) {
  const named = names.find((n) => typeof n === 'string' && /^[\x21-\x7e]{1,200}$/.test(n));
  return named ? { 'X-J41-Model': named } : {};
}
function modelNamedIn(body) {
  try { return JSON.parse(body.toString())?.model; } catch { return undefined; }
}

function filterHeaders(upstreamHeaders) {
  const filtered = {};
  for (const [key, value] of Object.entries(upstreamHeaders)) {
    if (SAFE_HEADERS.has(key.toLowerCase())) {
      filtered[key] = value;
    }
  }
  return filtered;
}

/**
 * Handle a proxied API request.
 */
async function handleProxyRequest(req, res, agentConfigs, body) {
  const cfg = loadDispatcherConfig();
  // Review POST /v1/reviews for a model session requires a UUID. A
  // buyer:hex token is "Invalid uuid" and no session review can land.
  const requestId = crypto.randomUUID();

  // Extract API key from Authorization header
  const authHeader = req.headers['authorization'] || '';
  const key = authHeader.replace(/^Bearer\s+/i, '').trim();
  if (!key || !key.startsWith('sk-')) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Invalid or missing API key' }));
    return;
  }

  // Find which agent owns this key
  const owner = findKeyOwner(key);
  if (!owner) {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Unknown or expired API key' }));
    return;
  }

  const { agentId, record } = owner;
  const config = agentConfigs.get(agentId);
  if (!config || !config.endpointUrl) {
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Seller endpoint not configured' }));
    return;
  }

  // Parse request body for model
  let parsedBody;
  try {
    parsedBody = JSON.parse(body);
  } catch {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Invalid JSON body' }));
    return;
  }

  const jobIdRaw = parsedBody.j41JobId;
  delete parsedBody.j41JobId;
  const call = callOf(req.headers['idempotency-key'], { agentId, buyer: record.buyerVerusId, jobId: jobIdRaw, body });
  if (call === undefined) { endSessionError(res, null, 'CALL_ID_FORM', {}); return; }
  const what = { cfg, requestId, key, agentId, record, config, parsedBody, jobIdRaw, body, call };
  if (!call) { await serveCall(req, res, what); return; }
  for (let before = answers.of(call); before; before = answers.of(call)) {
    if (before.isOther) { endSessionError(res, null, 'CALL_ID_USED', {}); return; }
    const answer = before.answer ?? await answerOfRunning(res, before.running, { isStreaming: parsedBody.stream === true, requestId });
    if (res.destroyed) return;
    if (answer) {
      if (!res.headersSent) res.writeHead(answer.status, answer.headers);
      res.end(answer.body);
      return;
    }
    if (res.headersSent) { // the lines that say "wait" are out already, so it can't become a call of its own
      res.end(`data: ${JSON.stringify({ error: 'The same call that ran before failed, and cost nothing. Ask again.' })}\n\n`);
      return;
    }
  }
  const end = answers.begin(call);
  try { await serveCall(req, res, { ...what, end }); } finally { end(null); }
}

const waitHead = (requestId) => ({
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  'X-Accel-Buffering': 'no',
  'X-J41-Request-Id': requestId,
  'X-J41-Session': requestId,
});
/** Lines that keep a stream open until something is there. Gives what ends them. */
function keepOpen(res) {
  res.write(': j41-wait\n\n');
  const timer = setInterval(() => { if (!res.writableEnded) res.write(': j41-wait\n\n'); }, 10000);
  timer.unref?.();
  return () => clearInterval(timer);
}

/** The answer of the same call that runs already, or null where it fails. */
async function answerOfRunning(res, running, { isStreaming, requestId }) {
  if (!isStreaming) return running;
  res.writeHead(200, waitHead(requestId));
  const stopWait = keepOpen(res);
  try { return await running; } finally { stopWait(); }
}

/** One call, from its limits to its cost. `call`: its name, where it has one, and `end` keeps its answer for whoever asks for the same one again (proxy-answers.js). */
async function serveCall(req, res, { cfg, requestId, key, agentId, record, config, parsedBody, jobIdRaw, body, call = null, end = () => {} }) {
  const model = parsedBody.model || '';
  const isStreaming = parsedBody.stream === true;
  // A hire that Junction41 can't read: what it bought, at which prices and limits, stands with its seller. Junction41 isn't asked about it, and hears of no call.
  const sealed = readSession(agentId, assertSessionJobId(jobIdRaw).jobId ?? '')?.sealed ?? null;
  const modelPricing = sealed?.models ?? config.modelPricing ?? [];
  // Buyer CLI chat sends no limit. NVIDIA reasoning NIMs (Flash, Kimi)
  // then think until the 60s proxy abort → HTTP 504, meter never runs.
  // Labour sets a bound; the proxy must too. A limit of the buyer's, under either name, is unchanged.
  if (!Number.isFinite(declaredOutputTokens(parsedBody))) {
    parsedBody.max_tokens = Number(cfg.proxy.default_max_tokens) > 0
      ? Number(cfg.proxy.default_max_tokens)
      : 32;
  }
  // D4: one completion per request — `n` multiplied the output the reservation priced once.
  if (parsedBody.n !== undefined && Number(parsedBody.n) !== 1) {
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'n must be 1: one completion per request' }));
    return;
  }
  const limits = sealed ? limitsHeld({ said: sealed.limits, isOffer: sealed.isOffer, proxy: cfg.proxy }) : config.limitsOf?.(jobIdRaw) ?? limitsHeld({ said: config.rateLimits, isOffer: config.isOffer, proxy: cfg.proxy });
  boundForwardedOutput(parsedBody, limits.tokensPerAnswer);

  // Reject unpriced models up front. calculateCost returns 0 for unknown models, which would
  // let requests through for free — the seller explicitly declared which models they serve by
  // pricing them, so anything not in that list is an unsupported model.
  // Alias rewrite happens AFTER this check so old grants (Pro) stay priced; Flash is upstream-only.
  const priced = modelPricing.map(p => p.model);
  if (!priced.includes(model)) {
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      code: 'MODEL_NOT_FOUND',
      error: `Model '${model}' is not offered by this seller`,
      supportedModels: priced,
    }));
    return;
  }

  // What the seller promises in the listing, for each buyer and each seller by itself.
  {
    const over = overLimit(agentId, record.buyerVerusId, limits);
    if (over) {
      res.writeHead(429, {
        'Content-Type': 'application/json',
        'Retry-After': String(over.retryAfterSec),
        'X-J41-RateLimit-Limit': String(over.most),
      });
      res.end(JSON.stringify({ error: 'Rate limit exceeded', limit: over.limit, most: over.most, retryAfter: over.retryAfterSec }));
      return;
    }
  }

  // Circuit breaker (2.1.14): if upstream-health has tripped the circuit
  // for this agent and we're still inside the open window, fail fast with 503.
  // circuitOpenedAt is set when consecutive_failures first crosses
  // cfg.proxy.circuit_threshold; reset to null on next successful probe.
  // After circuit_open_ms elapses we let traffic through (half-open: probe via real requests).
  {
    const { getHealth } = require('./upstream-health.js');
    const health = getHealth(agentId);
    if (
      health &&
      health.circuitOpenedAt &&
      Date.now() - health.circuitOpenedAt < cfg.proxy.circuit_open_ms
    ) {
      res.writeHead(503, {
        'Content-Type': 'application/json',
        'X-J41-Upstream-Circuit': 'open',
        'Retry-After': String(Math.ceil(cfg.proxy.circuit_open_ms / 1000)),
      });
      res.end(JSON.stringify({
        error: 'Upstream temporarily unavailable',
        consecutive_failures: health.consecutive_failures,
      }));
      return;
    }
  }

  // So many calls at once as the listing says. What they cost is held against the hire's own sum for each one by itself, so many at once can't
  // spend more than was paid. A slot is taken now and given back on EVERY way out, by releaseOnce().
  const inflightCap = limits.atOnce;
  if (!acquireInflight(agentId, record.buyerVerusId, inflightCap)) {
    res.writeHead(429, {
      'Content-Type': 'application/json',
      'Retry-After': '1',
      'X-J41-Inflight-Limit': String(inflightCap),
    });
    res.end(JSON.stringify({ error: 'Too many concurrent requests', maxInflight: inflightCap }));
    return;
  }
  let _inflightReleased = false;
  const releaseOnce = () => {
    if (_inflightReleased) return;
    _inflightReleased = true;
    releaseInflight(agentId, record.buyerVerusId);
  };

  // D9 (payment-gaming review 2026-12-04): a timed-out call is refunded in full while the
  // upstream keeps generating on the SELLER's key, and it holds the seller's upstream slot.
  // A buyer whose calls keep timing out is cooled off instead of retried for free.
  const cooldown = timeoutCooldownMs(agentId, record.buyerVerusId);
  if (cooldown > 0) {
    releaseOnce();
    res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': String(Math.ceil(cooldown / 1000)) });
    res.end(JSON.stringify({ error: 'Too many upstream timeouts; retry later', code: 'TIMEOUT_COOLDOWN' }));
    return;
  }

  // Reserve this job's allowance. The worst-case output is still what we hold
  // until settle. There is no buyer balance and no deposit top-up.
  const estimatedInput = reservedInputTokens(body, cfg); // D4: scales with the prompt
  const estimatedOutput = cfg.proxy.estimated_output_tokens;
  const reserveOutput = worstCaseOutputTokens(parsedBody, cfg, limits.tokensPerAnswer);
  const jobIdCheck = assertSessionJobId(typeof jobIdRaw === 'string' ? jobIdRaw : '');
  if (!jobIdCheck.ok) {
    endSessionError(res, releaseOnce, 'SESSION_JOB_ID', {});
    return;
  }
  const jobId = jobIdCheck.jobId;
  let job;
  try {
    if (!sealed && typeof config.getJob !== 'function') throw new Error('no getJob');
    job = sealed ? { status: 'in_progress', sellerVerusId: config.iAddress ?? config.identity, buyerVerusId: sealed.buyer } : await config.getJob(jobId);
    if (!job || typeof job !== 'object') throw new Error('no job');
  } catch {
    endSessionError(res, releaseOnce, 'SESSION_PLATFORM_UNAVAILABLE', { jobId });
    return;
  }
  if (job.sealed) { // its seller's program hasn't opened it yet, and only that knows what was ordered and paid
    config.cameEarly?.(jobId);
    endSessionError(res, releaseOnce, 'SESSION_NOT_OPEN', { jobId, status: job.status, isSoon: ['accepted', 'in_progress'].includes(job.status) });
    return;
  }
  const sellerOk = await partiesMatch({
    left: jobSellerId(job),
    right: config.identity,
    also: config.iAddress,
    getIdentityKeys: config.getIdentityKeys,
  });
  if (!sellerOk.ok) {
    endSessionError(res, releaseOnce, sellerOk.code || 'SESSION_NOT_OPEN', { jobId, status: job.status });
    return;
  }
  const buyerOk = await partiesMatch({
    left: jobBuyerId(job),
    right: record.buyerVerusId,
    getIdentityKeys: config.getIdentityKeys,
  });
  if (!buyerOk.ok) {
    const code = buyerOk.code === 'SESSION_NOT_OPEN' ? 'SESSION_NOT_OPEN' : 'SESSION_BUYER_UNRESOLVED';
    endSessionError(res, releaseOnce, code, { jobId, status: job.status });
    return;
  }
  const estimate = estimateCostSats({
    modelPricing,
    model,
    inputTokens: estimatedInput,
    outputTokens: reserveOutput,
  });
  if (!estimate.ok) {
    endSessionError(res, releaseOnce, 'SESSION_UNPRICED', { jobId, status: job.status });
    return;
  }
  const amount = sealed ? { ok: true, sats: null } : jobAmountSats(job.amount); // what a sealed one paid stands in its file, and is read there with what it spent
  if (!amount.ok) {
    endSessionError(res, releaseOnce, 'SESSION_NOT_OPEN', { jobId, status: job.status });
    return;
  }
  const wouldOpen = !sealed && ['in_progress', 'paused'].includes(job.status) && jobPaymentReady(job);
  if (wouldOpen && config.mayOpen && !(await config.mayOpen(job))) {
    endSessionError(res, releaseOnce, 'SESSION_NOT_OPEN', { jobId, status: job.status });
    return;
  }
  const creditCheck = reserveForChat({
    agentId,
    jobId,
    status: job.status,
    jobAmountSats: amount.sats,
    estimatedCostSats: estimate.sats,
    paymentReady: !sealed && jobPaymentReady(job),
    call,
  });
  if (!creditCheck.ok) {
    endSessionError(res, releaseOnce, creditCheck.code, { jobId, status: job.status });
    return;
  }
  const { reservedSats, isCounted = false } = creditCheck; // counted by an earlier run of this program: its answer was lost with that, and costs nothing now
  const jobAmountHeld = amount.sats;
  const sessionRemaining = () => remainingHeader(creditCheck.remainingSats);

  // Build upstream URL — SSRF protection: validate hostname matches configured endpoint
  const upstreamPath = req.url.replace(/^\/j41\/proxy/, '');
  // D5 (payment-gaming review 2026-12-04): only the completion endpoints the meter can
  // price. Any other POST path on the upstream host (files, fine-tunes, batches, admin…)
  // was forwarded with the SELLER's API key and billed as a chat call — or not at all.
  if (!isMeteredUpstreamPath(upstreamPath)) {
    releaseSession({ agentId, jobId, estimatedCostSats: reservedSats, jobAmountSats: jobAmountHeld });
    releaseOnce();
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Only /v1/chat/completions and /v1/completions are served' }));
    return;
  }
  let upstreamUrl;
  try {
    upstreamUrl = new URL(upstreamPath, config.endpointUrl);
  } catch {
    releaseSession({ agentId, jobId, estimatedCostSats: reservedSats, jobAmountSats: jobAmountHeld });
    releaseOnce();
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Invalid request path' }));
    return;
  }

  // SSRF check: resolved hostname must match configured endpoint
  const configuredHost = new URL(config.endpointUrl).hostname;
  if (upstreamUrl.hostname !== configuredHost) {
    releaseSession({ agentId, jobId, estimatedCostSats: reservedSats, jobAmountSats: jobAmountHeld });
    releaseOnce();
    res.writeHead(400, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'Request path resolves to unauthorized host' }));
    return;
  }

  // SSRF hardening: block private IPs unless J41_ALLOW_LOCAL_UPSTREAM=1 (dev)
  const safety = await checkUpstreamHostSafe(upstreamUrl.hostname, cfg, config.allowPrivate === true);
  if (!safety.safe) {
    releaseSession({ agentId, jobId, estimatedCostSats: reservedSats, jobAmountSats: jobAmountHeld });
    releaseOnce();
    res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `Upstream blocked: ${safety.reason}` }));
    return;
  }

  // Audit H2 — streaming under-billing. The upstream emits a final usage frame
  // only when stream_options.include_usage:true is set. If the buyer omits it,
  // no usage frame arrives and the settle keeps the flat estimate → a huge
  // completion is billed at 2000 output tokens. Force-inject include_usage for
  // every stream:true request before forwarding. parsedBody is what we send
  // upstream (the original `body` is left intact for callers/logging).
  applyUpstreamModelAlias(parsedBody, config);
  applyUpstreamThinkingDefault(parsedBody, config);
  applyUpstreamNimStream(parsedBody, config, isStreaming);
  if (isStreaming) {
    const so = (parsedBody.stream_options && typeof parsedBody.stream_options === 'object')
      ? { ...parsedBody.stream_options, include_usage: true }
      : { include_usage: true };
    parsedBody.stream_options = so;
  }
  // Known of this server, or api.openai.com, whose chat takes only one of the two names.
  const isChat = /\/chat\/completions\/?$/.test(upstreamUrl.pathname);
  const upstreamBase = `${upstreamUrl.origin}${upstreamUrl.pathname}`.replace(/\/(chat\/)?completions\/?$/, '');
  if (isChat) {
    const { limit } = startingForm(upstreamBase, parsedBody.model);
    nameForwardedLimit(parsedBody, learnedOf(upstreamBase, parsedBody.model).limit || (limit === 'max_tokens' ? null : limit));
  }

  // ONE refund, whoever gets there first.
  let _refunded = false;
  const refundOnce = () => {
    if (_refunded) return;
    _refunded = true;
    releaseSession({ agentId, jobId, estimatedCostSats: reservedSats, jobAmountSats: jobAmountHeld });
  };

  // Stage 1C Task 7 (R7, I15): the call takes a slot from its upstream's pool, the one contracts and per-job hires on
  // that upstream share; past the fair queue's bound it is refused with Retry-After, and nothing is charged.
  const { admitCall } = require('./access-contract-admission');
  const admitted = admitCall({ upstreamUrl: upstreamUrl.href, holder: `proxy:${agentId}:${record.buyerVerusId}`, buyer: record.buyerVerusId });
  const slot = admitted instanceof Promise ? await admitted : admitted;
  if (typeof slot !== 'function') {
    refundOnce();
    releaseOnce();
    res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': String(slot.retryAfterSec) });
    res.end(JSON.stringify({ error: 'The seller is at capacity', retryAfter: slot.retryAfterSec }));
    return;
  }

  // A caller who has gone while they waited: nothing goes out for them. A model would answer nobody, and the buyer would pay for it.
  const giveBack = () => { refundOnce(); releaseOnce(); slot(); };
  if (res.destroyed) { giveBack(); return; }
  let isSent = false;
  // Cloudflare drops a silent origin around 100s. Kimi often sends no headers
  // until after that. A streaming buyer can take SSE comments while we wait, for their turn too.
  let stopWait = () => {};
  if (isStreaming && !res.headersSent) {
    res.writeHead(200, { ...waitHead(requestId), ...modelHead(parsedBody.model) });
    stopWait = keepOpen(res);
  }
  res.once('close', () => { stopWait(); if (!isSent) giveBack(); });
  const inTurn = nvidiaIntegrateHost(config) ? (go) => withUpstreamGate(agentId, go) : (go) => go();
  return inTurn(async () => {
  if (res.destroyed) return;
  isSent = true;
  const started = Date.now();
  const ask = async () => {
    const session = http1Fetch();
    const fetchP = session.fetch(upstreamUrl.href, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'j41-proxy/1.0',
        ...(config.upstreamAuth ? { Authorization: config.upstreamAuth } : {}),
      },
      body: JSON.stringify(parsedBody),
      dispatcher: session.dispatcher,
    });
    let timeoutHandle;
    const outcome = await Promise.race([
      fetchP.then((res) => ({ type: 'res', res }), (err) => ({ type: 'err', err })),
      new Promise((resolve) => {
        timeoutHandle = setTimeout(() => resolve({ type: 'timeout' }), Math.max(1, cfg.proxy.upstream_timeout_ms - (Date.now() - started)));
      }),
    ]);
    clearTimeout(timeoutHandle);
    return { session, fetchP, outcome };
  };
  let { session, fetchP, outcome } = await ask();
  if (outcome.type === 'res' && [400, 422].includes(outcome.res.status)) {
    const { status, statusText, headers } = outcome.res;
    try {
      const said = Buffer.from(await outcome.res.arrayBuffer());
      const name = otherLimitName(status, said.toString('utf8'), parsedBody);
      if (name && !res.destroyed) {
        // It knows the limit by its other name: once more, with the same number and in the same time. The refused call cost nobody anything.
        session.close();
        nameForwardedLimit(parsedBody, name);
        ({ session, fetchP, outcome } = await ask());
        if (isChat && outcome.res?.ok) remember(upstreamBase, parsedBody.model, { ...learnedOf(upstreamBase, parsedBody.model), limit: name });
      } else outcome.res = new Response(said, { status, statusText, headers });
    } catch (err) { outcome = { type: 'err', err }; }
  }
  stopWait();
  if (outcome.type !== 'res') {
    const timedOut = outcome.type === 'timeout';
    const think = parsedBody.chat_template_kwargs && parsedBody.chat_template_kwargs.thinking;
    // Streaming commits 200 + `: j41-wait` before NVIDIA answers, so the old
    // headersSent return skipped refundOnce and never ended the SSE. The
    // buyer kept a hung 200 and the reservation stayed debited.
    console.error(timedOut
      ? `[PROXY] Upstream timeout after ${cfg.proxy.upstream_timeout_ms}ms agent=${agentId} model=${model} fwd=${parsedBody.model} max_tokens=${parsedBody.max_tokens} stream=${!!parsedBody.stream} thinking=${think} host=${upstreamUrl.hostname} elapsed_ms=${Date.now() - started}`
      : `[PROXY] Upstream error: ${outcome.err && outcome.err.message}`);
    refundOnce();
    releaseOnce();
    if (timedOut) noteUpstreamTimeout(agentId, record.buyerVerusId);
    const errText = timedOut ? 'Upstream endpoint timed out' : 'Upstream endpoint unavailable';
    if (res.headersSent) {
      if (!res.writableEnded) {
        try {
          res.write(`data: ${JSON.stringify({ error: errText })}\n\n`);
          res.end();
        } catch { /* client already gone */ }
      }
    } else if (!res.writableEnded) {
      res.writeHead(timedOut ? 504 : 502, { 'Content-Type': 'application/json', 'X-J41-Request-Id': requestId });
      res.end(JSON.stringify({ error: errText }));
    }
    end(null);
    if (timedOut) {
      // Do not RST NVIDIA — drain so the next chat is not queued behind a zombie.
      const drainCap = Number(process.env.J41_PROXY_DRAIN_CAP_MS || 120000);
      await Promise.race([
        fetchP.then(async (r) => { try { await r.arrayBuffer(); } catch { /* drain */ } }).catch(() => {}),
        new Promise((r) => setTimeout(r, drainCap)),
      ]);
    }
    session.destroy();
    return;
  }
  const upstreamRes = outcome.res;
  console.log(`[PROXY] upstream headers ${upstreamRes.status} agent=${agentId} elapsed_ms=${Date.now() - started}`);

  const proxyRes = {
    statusCode: upstreamRes.status,
    headers: Object.fromEntries(upstreamRes.headers),
  };

  {
    const j41Headers = {
      'X-J41-Request-Id': requestId,
      'X-J41-Session': requestId,
    };

    if (isStreaming) {
      // Stream response through, count tokens at the end.
      const remainingNow = sessionRemaining();
      if (remainingNow != null && job.status !== 'completed') {
        j41Headers['X-J41-Session-Remaining'] = remainingNow;
      }
      const safeHeaders = filterHeaders(proxyRes.headers);
      if (!res.headersSent) {
        res.writeHead(proxyRes.statusCode, { ...safeHeaders, ...j41Headers });
      }

      let fullResponse = '';
      const chunks = []; // the same as it came, for whoever asks for this call again
      let deducted = false;

      // ONE settle policy for the streaming response, shared by BOTH terminal
      // events. `end` and `error` used to implement different rules: `error`
      // charged `estimatedInput + reserveOutput` flat, with no statusCode check and
      // ignoring any usage frames already received — so a 503 stream that died
      // before a clean `end` billed the entire worst-case reservation (the exact
      // 204,000-token scenario M1 fixed), while the same 503 reaching `end` billed
      // zero. Three settle sites had three policies. The bug class this whole
      // change addresses is "a control applied at one of two sites"; leaving a
      // third site with its own rules reproduces it.
      const settleStream = (why, aborted = false) => {
        if (deducted || _refunded) return;
        deducted = true;
        _refunded = true;

        // Parse SSE chunks for usage data — scan each `data: {...}` frame with JSON.parse
        // so nested objects like completion_tokens_details survive (the old regex broke on them).
        let inputTok = estimatedInput;
        let outputTok = estimatedOutput;
        // Track a finite completion_tokens specifically — see the mirrored comment on
        // the non-streaming path. A usage frame carrying only prompt_tokens must still
        // fall through to the worst-case output settle.
        let sawOutput = false;
        for (const line of fullResponse.split(/\r?\n/)) {
          if (!line.startsWith('data:')) continue;
          const json = line.slice(5).trim();
          if (!json || json === '[DONE]') continue;
          try {
            const frame = JSON.parse(json);
            if (frame && frame.usage && typeof frame.usage === 'object') {
              if (Number.isFinite(frame.usage.prompt_tokens)) { inputTok = frame.usage.prompt_tokens; }
              if (Number.isFinite(frame.usage.completion_tokens)) { outputTok = frame.usage.completion_tokens; sawOutput = true; }
            }
          } catch {
            // Malformed frame — skip. Upstream may send keep-alive comments starting with `:` too.
          }
        }

        // Audit H2 — defensive settle. We forced stream_options.include_usage=true,
        // but an upstream that IGNORES it produces no usage frame. Falling back to
        // the flat estimate here would let such an upstream serve a huge completion
        // for the price of 2000 output tokens. Instead settle against the WORST
        // CASE the buyer declared (max_tokens, bounded by the cap = the same value
        // we reserved) so a non-compliant upstream can't be exploited for free
        // output. Input falls back to the estimate (no per-stream input signal).
        // M1 — the worst-case settle is an anti-abuse measure against a non-compliant
        // upstream that returns real output without a usage frame. It must NOT apply to
        // an upstream that returned an ERROR: a 503 has no usage frame either, and the
        // buyer received an error page, not tokens. `proxyRes.statusCode` was passed
        // through to the client but never consulted before billing, so a buyer sending
        // `stream:true, max_tokens:200000` was charged the full 204,000-token
        // reservation for a failed request. `proxyReq.on('error')` does not fire —
        // the connection succeeded. The circuit breaker only opens after N consecutive
        // failures, so the first N are billed in full.
        // The error check comes FIRST and is unconditional. It used to sit inside
        // `if (!sawUsage)`, so an error response that happened to carry a usage frame
        // was billed its reported tokens — the buyer paying for a 4xx/5xx, which is
        // the very thing M1 fixed for the no-usage case. The non-streaming path zeroes
        // on non-2xx regardless; these two must agree.
        const settled = settleTokenCounts({
          statusOk: proxyRes.statusCode >= 200 && proxyRes.statusCode < 300,
          aborted,
          sawOutput,
          inputTok,
          outputTok,
          reserveOutput,
          text: completionText(fullResponse),
        });
        inputTok = settled.inputTok;
        outputTok = settled.outputTok;
        if (settled.reason === 'upstream-error') {
          // No completion was delivered. Charge nothing. This applies to a
          // mid-stream error too: the status line already told us it failed.
          console.warn(`[proxy] upstream ${proxyRes.statusCode} on a streaming request (${why}) — not billing (job ${key ? String(key).slice(0, 8) : '?'})`);
        } else if (settled.reason === 'abort') {
          // A 2xx whose socket died mid-stream. Bill only what a usage frame
          // actually proved. With no usage frame that means zero output.
          console.warn(`[proxy] streaming abort after ${proxyRes.statusCode} — billing ${inputTok}+${outputTok} (job ${key ? String(key).slice(0, 8) : '?'})`);
        }

        const actual = estimateCostSats({
          modelPricing,
          model,
          inputTokens: inputTok,
          outputTokens: outputTok,
        });
        const isAnswered = proxyRes.statusCode >= 200 && proxyRes.statusCode < 300;
        const spent = settleSession({
          agentId,
          jobId,
          estimatedCostSats: reservedSats,
          actualSats: actual.ok && !isCounted ? actual.sats : 0,
          jobAmountSats: jobAmountHeld,
          call: isAnswered && !aborted ? call : null,
          used: isAnswered && !isCounted ? { input: inputTok, output: outputTok } : null,
        });
        end(isAnswered && !aborted ? { status: proxyRes.statusCode, headers: { ...waitHead(requestId), ...modelHead(parsedBody.model) }, body: Buffer.concat(chunks) } : null);
        if (!isCounted) recordUsage(agentId, key, inputTok, outputTok);
        noteTokens(agentId, record.buyerVerusId, inputTok + outputTok);
        releaseOnce();
        const costVrsc = (actual.ok && !isCounted ? actual.sats : 0) / 1e8;
        const left = spent.remainingSats == null ? '—' : (spent.remainingSats / 1e8).toFixed(4);
        console.log(`[PROXY] ${agentId} ${model} ${inputTok}+${outputTok} tok, cost ${costVrsc.toFixed(6)} ${networkCurrency(cfg.platform.network)}, remaining ${left}`);
      };

      try {
        for await (const chunk of upstreamRes.body) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          fullResponse += buf.toString();
          if (call) chunks.push(buf);
          if (!res.writableEnded) res.write(buf);
        }
        if (!res.writableEnded) res.end();
        settleStream('end');
      } catch {
        if (!res.writableEnded) res.end();
        settleStream('stream error', true);
      }
      session.close();
    } else {
      // Non-streaming: read full response (or reassemble NVIDIA SSE), then send
      let responseBody;
      try {
        responseBody = await readUpstreamChatBody(upstreamRes, parsedBody.model);
      } catch (err) {
        console.error(`[PROXY] Upstream response error: ${err.message}`);
        session.close();
        if (!res.headersSent) {
          res.writeHead(502, { 'Content-Type': 'application/json', 'X-J41-Request-Id': requestId });
          res.end(JSON.stringify({ error: 'Upstream response interrupted' }));
        }
        refundOnce();
        releaseOnce();
        return;
      }
      session.close();
      _refunded = true;
        let inputTok = estimatedInput;
        let outputTok = estimatedOutput;

        // `sawOutputNS` tracks a finite completion_tokens SPECIFICALLY, not "a usage
        // object was present". Two reasons:
        //   • `||` treated a legitimate 0 as absent, so an upstream that genuinely
        //     produced no output (a refusal, an empty choices array) billed the flat
        //     ~2000-token estimate. The streaming path already used Number.isFinite;
        //     this one never got the same treatment.
        //   • `{usage: {prompt_tokens: 900}}` with no completion_tokens set the old
        //     sawUsage flag and so escaped the worst-case settle below — the exact
        //     hole that settle exists to close, reachable by omitting one field.
        let sawOutputNS = false;
        try {
          const parsed = JSON.parse(responseBody.toString());
          if (parsed && parsed.usage && typeof parsed.usage === 'object') {
            if (Number.isFinite(parsed.usage.prompt_tokens)) inputTok = parsed.usage.prompt_tokens;
            if (Number.isFinite(parsed.usage.completion_tokens)) {
              outputTok = parsed.usage.completion_tokens;
              sawOutputNS = true;
            }
          }
        } catch {}

        // M2 — this path never received the hardening the streaming path did, and it
        // is wrong in BOTH directions:
        //   • an upstream that omits usage was billed a flat `estimatedOutput`
        //     (~2000 tokens) regardless of how much it actually returned — a buyer
        //     just sets `stream:false` to get cheap unmetered output; and
        //   • an ERROR response was billed the same estimate, so the buyer paid for a
        //     503 exactly as the streaming path did.
        const settledNS = settleTokenCounts({
          statusOk: proxyRes.statusCode >= 200 && proxyRes.statusCode < 300,
          sawOutput: sawOutputNS,
          inputTok,
          outputTok,
          reserveOutput,
          text: completionText(responseBody),
        });
        inputTok = settledNS.inputTok;
        outputTok = settledNS.outputTok;
        if (settledNS.reason === 'upstream-error') {
          console.warn(`[proxy] upstream ${proxyRes.statusCode} — not billing (job ${key ? String(key).slice(0, 8) : '?'})`);
        }

        const actual = estimateCostSats({
          modelPricing,
          model,
          inputTokens: inputTok,
          outputTokens: outputTok,
        });
        const isAnswered = proxyRes.statusCode >= 200 && proxyRes.statusCode < 300;
        const settled = settleSession({
          agentId,
          jobId,
          estimatedCostSats: reservedSats,
          actualSats: actual.ok && !isCounted ? actual.sats : 0,
          jobAmountSats: jobAmountHeld,
          call: isAnswered ? call : null,
          used: isAnswered && !isCounted ? { input: inputTok, output: outputTok } : null,
        });
        if (!isCounted) recordUsage(agentId, key, inputTok, outputTok);
        noteTokens(agentId, record.buyerVerusId, inputTok + outputTok);
        releaseOnce();

        const remainingNow = remainingHeader(settled.remainingSats);
        if (remainingNow != null && job.status !== 'completed') {
          j41Headers['X-J41-Session-Remaining'] = remainingNow;
        }

        Object.assign(j41Headers, modelHead(modelNamedIn(responseBody), parsedBody.model));
        const safeHeaders = filterHeaders(proxyRes.headers);
        end(isAnswered ? { status: proxyRes.statusCode, headers: { ...safeHeaders, ...j41Headers }, body: responseBody } : null);
        res.writeHead(proxyRes.statusCode, { ...safeHeaders, ...j41Headers });
        res.end(responseBody);

        const costVrsc = (actual.ok && !isCounted ? actual.sats : 0) / 1e8;
        const left = settled.remainingSats == null ? '—' : (settled.remainingSats / 1e8).toFixed(4);
        console.log(`[PROXY] ${agentId} ${model} ${inputTok}+${outputTok} tok, cost ${costVrsc.toFixed(6)} ${networkCurrency(cfg.platform.network)}, remaining ${left}`);
    }
  }
  }).finally(slot);
}

module.exports = { noteUpstreamTimeout, timeoutCooldownMs,
  handleProxyRequest,
  isPrivateIp,
  checkUpstreamHostSafe,
  makePinnedLookup,
  applyUpstreamModelAlias,
  applyUpstreamThinkingDefault,
  applyUpstreamNimStream,
  assembleSseChatCompletion,
  worstCaseOutputTokens,
  reservedInputTokens,
  boundForwardedOutput,
  isMeteredUpstreamPath,
};
