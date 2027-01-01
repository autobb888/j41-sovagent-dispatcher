/**
 * Minimal webhook HTTP server for receiving J41 platform events.
 * Uses Node's built-in http module — no Express dependency.
 *
 * Each agent gets a unique webhook path: /webhook/:agentId
 * This allows O(1) secret lookup instead of iterating all secrets.
 */

const http = require('http');
const { publicOrchardCard } = require('./orchard-dataset');
const { serveSkill } = require('./skills/serve');

let orchardDoor = null;
function setOrchardDoor(door) {
  orchardDoor = door;
}

// Stage 2A Task 7: /j41/datasets/<i-address>/<catalog.json | datasetId>. One door serves every data agent of this
// dispatcher, picked by the i-address in the path (an exact match; anything else is not found).
const DATASET_AGENT_ROUTE = /^\/j41\/datasets\/(i[1-9A-HJ-NP-Za-km-z]{25,40})\/([^/]+)$/;
const DATASET_ID_SEGMENT = /^[a-z0-9-]{1,48}$/;

/** A question is at most 7 KB (the SDK's checkQuestion), and the rest of the call a few hundred bytes. */
const DATASET_PRICE_BODY_LIMIT = 16 * 1024;
/** A sealed one is filled up to one of four sizes, the largest 22 KB, and its key takes 2 KB. */
const SEALED_QUESTION_BODY_LIMIT = 40 * 1024;

const DATASET_ERROR_STATUS = {
  DATASET_SALE_TOO_LARGE: 413,
  DATASET_SORT_TOO_LARGE: 413,
  DATASET_QUESTION_TOO_SLOW: 413,
  DATASET_NOT_COUNTED: 404,
  DATASET_COUNT_STALLED: 503,
  DATASET_EDITION_CHANGED: 409,
  DATASET_TOO_LARGE: 413,
  PAYMENT_SHORT: 402,
  DATASET_UNAVAILABLE: 404,
  DATASET_RATE_LIMITED: 429,
  DATASET_BUSY: 503,
  DATASET_SELLER_UNKNOWN: 404,
  SELLER_KEY_CHANGED: 409,
  SEALED_ONLY: 410,
};

// POST /j41/datasets/open: the refusals that are not 403 (I-2 residual).
const OPEN_REFUSAL_STATUS = {
  DATA_OPEN_RATE_LIMITED: 429,
  DATASET_BUSY: 503,
};

/** A dataset refusal: the code, the message and the price fields it carries; never a row. */
function sendCatalogDatasetError(res, rows) {
  const status = DATASET_ERROR_STATUS[rows.error] || 400;
  const payload = { error: rows.error, message: rows.message };
  for (const key of ['maxBytes', 'bytes', 'matchCount', 'units', 'unit', 'unitPrice', 'amount']) {
    if (rows[key] != null) payload[key] = rows[key];
  }
  const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'private, no-store' };
  if (Number.isInteger(rows.retryAfter) && rows.retryAfter > 0) headers['Retry-After'] = String(rows.retryAfter);
  res.writeHead(status, headers);
  res.end(JSON.stringify(payload));
}

function sendDatasetJson(res, status, body) {
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'private, no-store',
  });
  res.end(JSON.stringify(body));
}

/**
 * GET /j41/datasets/<i-address>/catalog.json: the published catalog, its exact bytes (the chain names their sha256).
 * GET /j41/datasets/<i-address>/<datasetId>: its public card, never a row of it. An unknown agent or dataset is 404.
 */
async function serveDatasetAgentRoute(req, res, iAddress, segment) {
  const door = orchardDoor;
  if (!door || typeof door.catalogBytes !== 'function') {
    sendDatasetJson(res, 404, { error: 'DATASET_NOT_FOUND' });
    return;
  }
  try {
    if (segment === 'catalog.json') {
      const bytes = door.catalogBytes(iAddress);
      if (!bytes) {
        sendDatasetJson(res, 404, { error: 'CATALOG_NOT_FOUND' });
        return;
      }
      // Never a cached copy: Junction41 fetches after a publish and refuses bytes whose hash the chain does not name.
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': bytes.length,
        'Cache-Control': 'no-store',
      });
      res.end(bytes);
      return;
    }
    if (!DATASET_ID_SEGMENT.test(segment)) {
      sendDatasetJson(res, 404, { error: 'DATASET_NOT_FOUND' });
      return;
    }
    const card = door.datasetCard(iAddress, segment);
    if (!card) {
      sendDatasetJson(res, 404, { error: 'DATASET_NOT_FOUND' });
      return;
    }
    sendDatasetJson(res, 200, card);
  } catch {
    sendDatasetJson(res, 503, { error: 'DATASET_DOOR_ERROR' });
  }
}

/**
 * POST /j41/datasets/<i-address>/<datasetId>/price {seller, dataset, edition, question, start?}: Junction41 asks how many
 * rows and bytes a question is. Signed as its webhooks are, with the secret of that seller's webhook; the time is in the
 * signature, so a call can't be used again later. Whoever else asks gets one answer, whatever was wrong: it doesn't say
 * which sellers are here. 202 {counting: true} means: ask again. With `start: false` nothing is counted that isn't yet.
 * 410 SEALED_ONLY: this seller's orders are all sealed, so it is asked at the next door.
 */
const serveDatasetPrice = (req, res, iAddress, datasetId, agentWebhooks) => answerJunction41(req, res, iAddress, agentWebhooks, {
  limit: DATASET_PRICE_BODY_LIMIT, isFor: (asked) => asked.dataset === datasetId, answer: (door, asked) => door.readableQuestion(iAddress, datasetId, asked),
});

/**
 * POST /j41/datasets/<i-address>/question {v: 2, seller, packet, wrap, start?}: the same, sealed for this seller, so that Junction41 passes on what it can't read
 * (dataset-door.js sealedQuestion). 200 {answer}. 409 SELLER_KEY_CHANGED: it is for a key that this program doesn't have.
 */
const serveSealedQuestion = (req, res, iAddress, agentWebhooks) => answerJunction41(req, res, iAddress, agentWebhooks, {
  limit: SEALED_QUESTION_BODY_LIMIT, isFor: (asked) => asked.v === 2, answer: (door, asked) => door.sealedQuestion(iAddress, asked),
});

async function answerJunction41(req, res, iAddress, agentWebhooks, { limit, isFor, answer: answerOf }) {
  const raw = await readBody(req, res, limit);
  if (raw === null) return; // readBody answered 413
  const door = orchardDoor;
  const webhook = door && typeof door.agentIdAt === 'function' ? agentWebhooks.get(door.agentIdAt(iAddress)) : null;
  let asked = null;
  if (webhook && verifyInboundWebhook(raw, req.headers, webhook.secret, { requireTimestamped: true })) {
    try { asked = JSON.parse(raw); } catch { asked = null; }
  }
  if (!asked || asked.seller !== iAddress || !isFor(asked)) {
    sendDatasetJson(res, 403, { error: 'DATASET_NOT_SIGNED', message: 'Only Junction41 asks here, with a fresh signature for this seller and dataset.' });
    return;
  }
  try {
    const answer = await answerOf(door, asked);
    if (answer.error) sendCatalogDatasetError(res, answer);
    else sendDatasetJson(res, answer.counting ? 202 : 200, answer);
  } catch (e) {
    console.error(`[Datasets] The price of a question failed: ${e.message}`);
    sendDatasetJson(res, 503, { error: 'DATASET_DOOR_ERROR' });
  }
}
const { verifyWebhookSignature, verifyWebhookSignatureWithTimestamp } = require('@junction41/sovagent-sdk/dist/webhook/verify.js');
const { handleProxyRequest } = require('./proxy-handler.js');

/**
 * Verify an inbound platform webhook. Prefers the timestamped signature
 * (X-Webhook-Signature-Timestamped + X-Webhook-Timestamp, HMAC over
 * "<ts>.<body>", 5-min freshness window) for replay protection, and falls back
 * to the legacy body-only signature during the platform's dual-sign rollout.
 *
 * @param {string|Buffer} rawBody
 * @param {http.IncomingHttpHeaders} headers
 * @param {string} secret
 */
function verifyInboundWebhook(rawBody, headers, secret, opts = {}) {
  const tsSig = headers['x-webhook-signature-timestamped'];
  const ts = headers['x-webhook-timestamp'];
  if (tsSig && ts) {
    return verifyWebhookSignatureWithTimestamp(rawBody, tsSig, secret, Number(ts), { toleranceSeconds: 300 });
  }
  // requireTimestamped: refuse the legacy body-only HMAC so an on-path attacker
  // can't strip the timestamped header to force a replayable downgrade.
  if (opts.requireTimestamped) return false;
  // Legacy fallback (dropped once all dispatchers send the timestamped header).
  return verifyWebhookSignature(rawBody, headers['x-webhook-signature'] || '', secret);
}
const { loadDispatcherConfig } = require('./config-loader.js');
const { checkAndRecordNonce } = require('./nonce-cache.js');

const MAX_BODY_SIZE = loadDispatcherConfig().webhook.max_body_bytes;

// Fix 5 — Per-source-IP token bucket for /j41/discovery/request-access.
// 10 tokens/sec refill, burst of 30. Keyed by client IP.
// Pattern reuses the same bucket shape as proxy-rate-limiter.js.
const _discoveryBuckets = new Map(); // ip → { tokens, lastRefill }
const DISCOVERY_RPS = 10;
const DISCOVERY_BURST = 30;

function _checkDiscoveryRate(ip) {
  const now = Date.now();
  let b = _discoveryBuckets.get(ip);
  if (!b) {
    b = { tokens: DISCOVERY_BURST, lastRefill: now };
    // Simple LRU evict at 10k entries to bound memory
    if (_discoveryBuckets.size >= 10_000) {
      const oldest = _discoveryBuckets.keys().next().value;
      if (oldest !== undefined) _discoveryBuckets.delete(oldest);
    }
    _discoveryBuckets.set(ip, b);
  } else {
    const elapsed = (now - b.lastRefill) / 1000;
    b.tokens = Math.min(DISCOVERY_BURST, b.tokens + elapsed * DISCOVERY_RPS);
    b.lastRefill = now;
  }
  if (b.tokens >= 1) {
    b.tokens -= 1;
    return true;
  }
  return false;
}

/** Read request body with size limit. Returns string or null (error already sent). */
async function readBody(req, res, maxBytes = MAX_BODY_SIZE) {
  const chunks = [];
  let size = 0;
  try {
    await new Promise((resolve, reject) => {
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > maxBytes) { reject(new Error('too large')); req.destroy(); return; }
        chunks.push(chunk);
      });
      req.on('end', resolve);
      req.on('error', reject);
    });
  } catch {
    res.writeHead(413);
    res.end('Payload too large');
    return null;
  }
  return Buffer.concat(chunks).toString('utf8');
}

/**
 * Start a webhook server that verifies HMAC signatures and routes events.
 * Also handles API proxy routes (/j41/discovery, /j41/proxy).
 *
 * @param {number} port - Port to listen on
 * @param {Map<string, {secret: string, identity: string}>} agentWebhooks - agentId -> {secret, identity}
 * @param {(agentId: string, payload: object) => Promise<void>} onEvent - Event handler
 * @param {object} [proxyContext] - API proxy context (if api-endpoint agents exist)
 * @param {Map<string, object>} [proxyContext.agentConfigs] - agentId -> { endpointUrl, modelPricing, ... }
 * @param {Function} [proxyContext.onAccessRequest] - Handler for /j41/discovery/request-access
 * @param {object} [opts]
 * @param {(nonce: string) => ({secret: string, serve: Function}|null)} [opts.contractLookup] - who answers a sealed
 *   contract call; it needs no API proxy
 * @param {string} [opts.publicUrl] - where the platform and buyers reach this server (caller-address.js)
 * @param {{handle: Function}} [opts.site] - the chat on sellers' own websites (site/door.js)
 * @returns {http.Server} The running server
 */
function startWebhookServer(port, agentWebhooks, onEvent, proxyContext, { contractLookup = proxyContext?.contractLookup, publicUrl, site } = {}) {
  // Audit 2026-06-02 L-DISPATCHER-ddos-1: slow-loris hardening. Defaults bound
  // every connection so a low-rate stream of bytes can't pin server resources.
  //   - headersTimeout: how long the server waits for request headers
  //   - requestTimeout: total time allowed for the full request
  //   - timeout: idle connection timeout
  //   - maxConnections: hard cap on concurrent TCP connections
  const HEADERS_TIMEOUT_MS = Number(process.env.J41_WEBHOOK_HEADERS_TIMEOUT_MS || 30_000);
  // Must sit above proxy.upstream_timeout_ms so a NIM abort can still finish
  // the response before this server kills the socket. Kimi's first byte is
  // often past 95s. Streaming requests emit keepalive comments so Cloudflare's
  // ~100s idle cut does not turn that wait into a 502.
  const REQUEST_TIMEOUT_MS = Number(process.env.J41_WEBHOOK_REQUEST_TIMEOUT_MS || 150_000);
  // Non-stream chat writes nothing until NVIDIA finishes. server.timeout is
  // socket inactivity, so 120s idle killed a slow Kimi body at the same moment
  // the 120s upstream abort wanted to return 504. Sit above that wait plus the
  // proxy drain. Override with J41_WEBHOOK_IDLE_TIMEOUT_MS.
  const IDLE_TIMEOUT_MS = Number(process.env.J41_WEBHOOK_IDLE_TIMEOUT_MS || 300_000);
  const MAX_CONNECTIONS = Number(process.env.J41_WEBHOOK_MAX_CONNECTIONS || 512);

  const callerAddress = require('./caller-address').createCallerAddress({ publicUrl });
  const server = http.createServer(async (req, res) => {
    // Health check — Fix 6: version field omitted to avoid version disclosure.
    if (req.method === 'GET' && (req.url === '/health' || req.url === '/j41/health')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        service: 'dispatcher',
        status: 'ok',
        agents: agentWebhooks.size,
        proxy: !!proxyContext,
      }));
      return;
    }

    if (site && req.url?.startsWith('/j41/site/')) {
      await site.handle(req, res, { address: callerAddress(req), readBody });
      return;
    }

    // Public orchard URL. Rows are served only to a paid-job bearer.
    // quote=1 returns the row count and the price, and never the rows.
    const datasetPath = (req.url || '').split('?')[0];
    if (req.method === 'GET' && datasetPath === '/j41/datasets/orchard-apples.json') {
      const header = req.headers.authorization || '';
      const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
      const query = new URL(req.url, 'http://127.0.0.1').searchParams;
      // The catalog routes' refusal (same codes, same body; busy 503 and rate-limited 429 carry Retry-After).
      const sendDatasetError = (rows) => sendCatalogDatasetError(res, rows);
      let body = publicOrchardCard();
      if (token && orchardDoor && typeof orchardDoor.rowsForToken === 'function') {
        try {
          const rows = await orchardDoor.rowsForToken(token, query);
          if (rows && rows.error) {
            sendDatasetError(rows);
            return;
          }
          if (rows) body = rows;
        } catch {
          body = publicOrchardCard();
        }
      } else if (query.get('quote') === '1' && orchardDoor && typeof orchardDoor.quote === 'function') {
        try {
          const quoted = await orchardDoor.quote({
            color: query.get('color'),
            kind: query.get('kind'),
            taste: query.get('taste'),
            q: query.get('q'),
          }, { seller: query.get('seller'), clientIp: callerAddress(req) });
          if (quoted && quoted.error) {
            sendDatasetError(quoted);
            return;
          }
          if (quoted && quoted.items) {
            sendDatasetError({ error: 'DATASET_QUOTE', message: 'Quote refused because it contained rows.' });
            return;
          }
          if (quoted) body = quoted;
        } catch {
          body = publicOrchardCard();
        }
      }
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'private, no-store',
      });
      res.end(JSON.stringify(body));
      return;
    }

    const datasetAgentRoute = req.method === 'GET' ? DATASET_AGENT_ROUTE.exec(datasetPath) : null;
    if (datasetAgentRoute) {
      await serveDatasetAgentRoute(req, res, datasetAgentRoute[1], datasetAgentRoute[2]);
      return;
    }

    if (serveSkill(req, res, datasetPath, { door: orchardDoor, caller: () => callerAddress(req) })) return;

    const pricePath = req.method === 'POST' && /^\/j41\/datasets\/(i[1-9A-HJ-NP-Za-km-z]{25,40})\/([^/]+)\/price$/.exec(datasetPath);
    if (pricePath) {
      await serveDatasetPrice(req, res, pricePath[1], pricePath[2], agentWebhooks);
      return;
    }
    const questionPath = req.method === 'POST' && /^\/j41\/datasets\/(i[1-9A-HJ-NP-Za-km-z]{25,40})\/question$/.exec(datasetPath);
    if (questionPath) {
      await serveSealedQuestion(req, res, questionPath[1], agentWebhooks);
      return;
    }

    if (req.method === 'POST' && datasetPath === '/j41/datasets/open') {
      if (!orchardDoor || typeof orchardDoor.openGrant !== 'function') {
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'dataset door unavailable' }));
        return;
      }
      // Final fix wave (I-2): a per-client limit before any work, then a capped body; the door then checks the Ts,
      // the signature, that its key is a primary address of the buyer it claims, that buyer's opens a minute, and
      // only then the job (a job not found or not paid is kept a minute; the door's job reads a minute are capped).
      if (typeof orchardDoor.admitOpen === 'function') {
        const admitted = orchardDoor.admitOpen(callerAddress(req));
        if (!admitted || !admitted.ok) {
          const retryAfter = admitted && Number.isInteger(admitted.retryAfter) && admitted.retryAfter > 0 ? admitted.retryAfter : 60;
          res.writeHead(429, { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store', 'Retry-After': String(retryAfter) });
          res.end(JSON.stringify({ error: 'DATA_OPEN_RATE_LIMITED', message: `Too many opens from this address. Try again in ${retryAfter} s.` }));
          return;
        }
      }
      const { DATA_OPEN_BODY_LIMIT } = require('./dataset-door');
      const raw = await readBody(req, res, DATA_OPEN_BODY_LIMIT);
      if (raw === null) return; // readBody answered 413
      let parsed = {};
      try { parsed = JSON.parse(raw || '{}'); } catch { parsed = {}; }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) parsed = {};
      try {
        const opened = await orchardDoor.openGrant(parsed);
        // I-2 residual: a buyer identity over its opens a minute is 429, a door over its job reads a minute is 503;
        // both carry Retry-After. Every other refusal is 403.
        const status = opened && opened.token ? 200 : (OPEN_REFUSAL_STATUS[opened && opened.error] || 403);
        const headers = { 'Content-Type': 'application/json', 'Cache-Control': 'private, no-store' };
        if (status !== 200 && Number.isInteger(opened && opened.retryAfter) && opened.retryAfter > 0) headers['Retry-After'] = String(opened.retryAfter);
        res.writeHead(status, headers);
        res.end(JSON.stringify(opened && opened.token
          ? { token: opened.token }
          : { error: (opened && opened.error) || 'denied', ...(opened && typeof opened.message === 'string' ? { message: opened.message } : {}) }));
      } catch (e) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: e.message || 'denied' }));
      }
      return;
    }

    // ── API Proxy Routes ──

    // POST /j41/discovery/request-access — ECDH key exchange
    // Fix 5 — rate-limit: 10 req/sec, burst 30, per source IP before the
    // outbound getIdentityKeys call to prevent amplification DoS.
    if (req.method === 'POST' && req.url === '/j41/discovery/request-access' && proxyContext?.onAccessRequest) {
      if (!_checkDiscoveryRate(callerAddress(req))) {
        res.writeHead(429, { 'Content-Type': 'application/json', 'Retry-After': '1' });
        res.end(JSON.stringify({ error: 'Rate limit exceeded' }));
        return;
      }
      const body = await readBody(req, res);
      if (body === null) return; // readBody already sent error response
      try {
        const accessRequest = JSON.parse(body);
        const envelope = await proxyContext.onAccessRequest(accessRequest);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(envelope));
      } catch (e) {
        console.error(`[Discovery] Access request failed: ${e.message}`);
        const code = e?.isSignerAway ? 'ACCESS_CHECK_LATER' : e && e.code;
        let status = 500;
        if (code === 'ACCESS_NOT_API_ENDPOINT' || code === 'ACCESS_SELLER_NOT_FOUND') status = 400;
        else if (['KEYS_UNSIGNED', 'KEYS_BAD_SIGNATURE', 'KEYS_TOO_OLD', 'IDENTITY_MISMATCH'].includes(code)) status = 502;
        else if (code === 'ENVELOPE_NO_PUBLIC_URL' || code === 'ENVELOPE_UPSTREAM_URL' || code === 'ENVELOPE_BAD_PUBLIC_URL' || code === 'ACCESS_CHECK_LATER') status = 503;
        else if (code === 'ACCESS_NOT_INVITED') status = 403;
        res.writeHead(status, { 'Content-Type': 'application/json' });
        if (status === 500) {
          res.end(JSON.stringify({ error: 'Access request failed' }));
        } else {
          // Why the seller's node doesn't sign now is the seller's own business: it stands in the log.
          res.end(JSON.stringify({ error: e.isSignerAway ? 'The seller can\'t give out a key just now. Ask again in a minute.' : e.message || 'Access request failed', code }));
        }
      }
      return;
    }

    if (req.method === 'POST' && req.url === '/j41/api-access/revoke' && proxyContext) {
      const body = await readBody(req, res);
      if (body === null) return;

      const signature = req.headers['x-webhook-signature'] || req.headers['x-webhook-signature-timestamped'] || '';
      if (!signature) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Missing webhook signature' }));
        return;
      }

      let payload;
      try { payload = JSON.parse(body); } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid JSON' }));
        return;
      }

      const { sellerVerusId } = payload || {};
      if (!sellerVerusId) {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Missing sellerVerusId' }));
        return;
      }

      const secret = proxyContext.lookupAgentSecret?.(sellerVerusId);
      // Fix 4 — uniform 403: return the SAME status whether the seller is
      // unknown or the signature is bad.  A distinct 404 would let an
      // attacker enumerate which sellers are registered on this dispatcher.
      // Revoke is sensitive (knocks a buyer offline) — require the timestamped
      // signature so a captured legacy-signed revoke can't be replayed. Escape
      // hatch J41_ALLOW_LEGACY_REVOKE=1 for the dual-sign rollout window.
      const requireTimestamped = process.env.J41_ALLOW_LEGACY_REVOKE !== '1';
      if (!secret || !verifyInboundWebhook(body, req.headers, secret, { requireTimestamped })) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid or stale signature (timestamped signature required)' }));
        return;
      }

      try {
        const result = await proxyContext.onApiAccessRevoke(payload);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      } catch (e) {
        console.error(`[ApiAccessRevoke] failed: ${e.message}`);
        res.writeHead(500, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Revoke failed' }));
      }
      return;
    }

    // POST /j41/contract/:nonce — a sealed contract call relayed by Junction41 (Stage 1C Task 8, map §3.3). The nonce is
    // looked up, then the relay's timestamped HMAC checked, before anything is decoded; the body limit is the relay's.
    const contractPath = req.method === 'POST' && req.url ? /^\/j41\/contract\/([^/?#]+)(?:\?.*)?$/.exec(req.url) : null;
    if (contractPath && contractLookup) {
      const { handleContractPost, CONTRACT_BODY_LIMIT } = require('./access-contract-serve');
      const body = await readBody(req, res, CONTRACT_BODY_LIMIT);
      if (body === null) return;
      try {
        await handleContractPost({ nonce: contractPath[1], body, headers: req.headers, res, lookup: contractLookup,
          verify: (b, h, secret) => verifyInboundWebhook(b, h, secret, { requireTimestamped: true }) });
      } catch (e) {
        console.error(`[Contract] Serve failed: ${e.message}`);
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Serve failed' }));
        } else if (!res.writableEnded) {
          res.end();
        }
      }
      return;
    }

    // POST /j41/proxy/v1/* — forwarded API requests
    if (req.method === 'POST' && req.url?.startsWith('/j41/proxy/') && proxyContext?.agentConfigs) {
      const body = await readBody(req, res);
      if (body === null) return;
      try {
        await handleProxyRequest(req, res, proxyContext.agentConfigs, body);
      } catch (e) {
        console.error(`[Proxy] Request failed: ${e.message}`);
        if (!res.headersSent) {
          res.writeHead(500, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Internal proxy error' }));
        }
      }
      return;
    }

    // ── Webhook Routes ──

    // Accept POST /webhook/:agentId
    if (req.method !== 'POST' || !req.url?.startsWith('/webhook/')) {
      res.writeHead(404);
      res.end('Not found');
      return;
    }

    // Extract agent ID from URL path
    const urlParts = req.url.split('/');
    const agentId = urlParts[2]; // /webhook/:agentId
    if (!agentId || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(agentId) || agentId.includes('..')) {
      res.writeHead(400);
      res.end('Invalid agent ID');
      return;
    }
    if (!agentWebhooks.has(agentId)) {
      res.writeHead(404);
      res.end('Unknown agent');
      return;
    }

    // Read body with size limit
    const chunks = [];
    let size = 0;

    try {
      await new Promise((resolve, reject) => {
        req.on('data', (chunk) => {
          size += chunk.length;
          if (size > MAX_BODY_SIZE) {
            reject(new Error('Payload too large'));
            req.destroy();
            return;
          }
          chunks.push(chunk);
        });
        req.on('end', resolve);
        req.on('error', reject);
      });
    } catch (e) {
      res.writeHead(413);
      res.end('Payload too large');
      return;
    }

    const rawBody = Buffer.concat(chunks);
    const signature = req.headers['x-webhook-signature'] || req.headers['x-webhook-signature-timestamped'] || '';

    if (!signature) {
      res.writeHead(401);
      res.end('Missing signature');
      return;
    }

    // O(1) lookup — verify against this agent's secret only.
    // requireTimestamped refuses the legacy body-only HMAC so an on-path
    // attacker can't strip the timestamped header to force a replayable
    // downgrade. J41_ALLOW_LEGACY_WEBHOOK=1 is the dual-sign rollout escape.
    const config = agentWebhooks.get(agentId);
    const requireTimestamped = process.env.J41_ALLOW_LEGACY_WEBHOOK !== '1';
    if (!verifyInboundWebhook(rawBody, req.headers, config.secret, { requireTimestamped })) {
      res.writeHead(401);
      res.end('Invalid or stale signature');
      return;
    }

    // Parse payload
    let payload;
    try {
      payload = JSON.parse(rawBody.toString('utf8'));
    } catch (e) {
      res.writeHead(400);
      res.end('Invalid JSON');
      return;
    }

    // Fix 3 — webhook replay nonce.
    // Prefer payload.id (signed body, source of truth), then nonce/eventId body fields,
    // then the x-j41-event-id header as fallback.
    // If an event id is present, check-and-record it; reject replays (409).
    // If no event id is present, proceed as before but note the open window.
    const bodyId = payload && payload.id != null ? payload.id
                 : (payload && payload.nonce != null ? payload.nonce
                 : (payload && payload.eventId != null ? payload.eventId : null));
    const eventId = (bodyId != null ? String(bodyId) : null) || req.headers['x-j41-event-id'] || null;
    if (eventId) {
      const nc = checkAndRecordNonce(String(eventId));
      if (!nc.ok) {
        res.writeHead(409, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'Duplicate event', reason: nc.reason }));
        return;
      }
    }
    // Junction41 puts payload.id, an id of its own for each event, into the signed body.

    // Respond immediately, process async
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ received: true }));

    // Handle event asynchronously
    try {
      await onEvent(agentId, payload);
    } catch (e) {
      console.error(`[Webhook] Event handler error for ${agentId}:`, e.message);
    }
  });

  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.timeout = IDLE_TIMEOUT_MS;
  server.maxConnections = MAX_CONNECTIONS;
  server.listen(port, () => {
    console.log(`[Webhook] Server listening on port ${port} (max ${MAX_CONNECTIONS} conns, ${HEADERS_TIMEOUT_MS}ms headers, ${REQUEST_TIMEOUT_MS}ms request)`);
  });

  return server;
}

module.exports = { startWebhookServer, readBody, setOrchardDoor, verifyInboundWebhook };
