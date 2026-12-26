/**
 * Dispatcher Control API (WP-D1 / WP-D2) — the headless-first control surface.
 *
 * A versioned, localhost-bound HTTP API that exposes the dispatcher's read
 * model and event stream to ANY client: brainbox's shop/monitor rooms, a cron
 * script, somebody else's orchestrator. The TUI and the `ctl` socket become
 * just other clients of the same data (shared read-model builders live in
 * control.js).
 *
 * This daemon moves money, so unlike the open `:9842` health/metrics server,
 * EVERYTHING under /v1/* requires a bearer token — even from localhost. The
 * token file is 0600, so same-user access is trivial and other-user access is
 * impossible. This mirrors brainbox's serve.token / auth.py idiom so the two
 * daemons feel the same to operate.
 *
 * v1 surface (owner-only reads below; stage 1D mounts the owner write routes and the harness routes):
 *   GET /v1/status          — uptime, pool, queue
 *   GET /v1/agents          — registered agents + state
 *   GET /v1/jobs            — active jobs + queue depth
 *   GET /v1/jobs/:id        — one active job's detail
 *   GET /v1/earnings        — per-agent rollups (hits the platform)
 *   GET /v1/events?since=N  — monotonic event feed (polling transport)
 */

'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const sessionLib = require('./dashboard-session');
const { isContractWork, stoppingAnswer } = require('./contract-gate');

const DISPATCHER_DIR = () => path.join(os.homedir(), '.j41', 'dispatcher');
const TOKEN_PATH = () => path.join(DISPATCHER_DIR(), 'control.token');
const EVENTS_PATH = () => path.join(DISPATCHER_DIR(), 'events.jsonl');

// In-memory ring + on-disk tail are both capped at this many events. The file
// is compacted (rewritten to the last RING_CAP lines) when it grows past 2×.
const RING_CAP = 1000;

// ─────────────────────────────────────────
// Bearer token
// ─────────────────────────────────────────

/**
 * Return the control token, creating it (32 random bytes hex, mode 0600) on
 * first call. The directory is created by the dispatcher long before this.
 */
function ensureToken() {
  const p = TOKEN_PATH();
  try {
    const existing = fs.readFileSync(p, 'utf8').trim();
    if (existing) return existing;
  } catch { /* missing — create below */ }
  const token = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(DISPATCHER_DIR(), { recursive: true });
  fs.writeFileSync(p, token + '\n', { mode: 0o600 });
  try { fs.chmodSync(p, 0o600); } catch {}
  return token;
}

/** Constant-time bearer check against the Authorization header. */
function checkAuth(req, token) {
  const header = req.headers['authorization'] || '';
  const m = /^Bearer\s+(.+)$/i.exec(header);
  if (!m) return false;
  const got = Buffer.from(m[1].trim());
  const want = Buffer.from(token);
  // timingSafeEqual throws on length mismatch — guard first, but still run a
  // comparison so the timing doesn't leak length.
  if (got.length !== want.length) {
    crypto.timingSafeEqual(want, want);
    return false;
  }
  return crypto.timingSafeEqual(got, want);
}

// ─────────────────────────────────────────
// Event ring buffer (WP-D2)
// ─────────────────────────────────────────

/**
 * File-backed, monotonic event ring. `seq` survives restart (re-seeded from
 * the persisted tail) so a polling client's `since` cursor stays valid across
 * a dispatcher bounce. Returns { emit, query, cursor }.
 */
function createEventBus() {
  let seq = 0;
  let ring = [];

  // Re-seed from disk so seq is monotonic across restarts.
  try {
    const raw = fs.readFileSync(EVENTS_PATH(), 'utf8');
    const lines = raw.split('\n').filter(Boolean);
    for (const line of lines.slice(-RING_CAP)) {
      try {
        const ev = JSON.parse(line);
        if (typeof ev.seq === 'number') {
          // A line with no type is a harness event an older version wrote here (harness-events.js): counted, not served.
          if (ev.type) ring.push(ev);
          if (ev.seq > seq) seq = ev.seq;
        }
      } catch { /* skip corrupt line */ }
    }
  } catch { /* no prior events — fresh start */ }

  let appendsSinceCompaction = 0;
  const subscribers = new Set();

  function emit(type, data = {}) {
    if (!type) return null;
    seq += 1;
    const ev = { seq, ts: Date.now(), type, ...data };
    ring.push(ev);
    if (ring.length > RING_CAP) ring = ring.slice(-RING_CAP);
    for (const fn of [...subscribers]) { try { fn(ev); } catch { /* a bad listener never stops an emit */ } }
    try {
      fs.appendFileSync(EVENTS_PATH(), JSON.stringify(ev) + '\n');
      // Compact opportunistically so the file can't grow without bound.
      if (++appendsSinceCompaction >= RING_CAP) {
        fs.writeFileSync(EVENTS_PATH(), ring.map(e => JSON.stringify(e)).join('\n') + '\n');
        appendsSinceCompaction = 0;
      }
    } catch { /* disk full / readonly — in-memory ring still serves */ }
    return ev;
  }

  function query(since = 0) {
    const from = Number.isFinite(since) ? since : 0;
    const events = ring.filter(e => e.seq > from);
    return { events, cursor: seq };
  }

  /** Live events, as they are emitted; returns the way to stop. */
  function subscribe(fn) { subscribers.add(fn); return () => subscribers.delete(fn); }

  return { emit, query, subscribe, cursor: () => seq };
}

// ─────────────────────────────────────────
// Roles and the loopback boundary (stage 1D Task 1, I9)
// ─────────────────────────────────────────

/** Paths a harness token may call; every other path takes the owner (control) token. */
const HARNESS_PREFIX = '/v1/harness/';
/** Request bodies: JSON only, at most 1 MB. */
const BODY_MAX = 1024 * 1024;
const BIND_HOST = '127.0.0.1';
/**
 * The dashboard's files (src/web/), served with no token: they hold no data. Every response of this server carries
 * the strict CSP: nothing inline, nothing from elsewhere, never framed.
 */
const CSP = "default-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const WEB_DIR = path.join(__dirname, 'web');
const STATIC = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/style.css': ['style.css', 'text/css; charset=utf-8'],
};
/** The owner's event stream: streams held at once, and the most one may buffer unread. */
const OWNER_STREAMS = 4;
const OWNER_STREAM_BUFFER_MAX = 1024 * 1024;
const OWNER_KEEPALIVE_MS = 25_000;

function bearerOf(req) {
  const m = /^Bearer\s+(.+)$/i.exec((req.headers && req.headers['authorization']) || '');
  return m ? m[1].trim() : null;
}

/**
 * The caller's role: the control token is the owner; a registered harness token (looked up by `harnessByToken`,
 * which compares hashes: stage 1D Task 2) is that harness. Anything else is no one.
 */
function authenticate(req, { ownerToken, harnessByToken } = {}) {
  const tok = bearerOf(req);
  if (!tok) return null;
  if (ownerToken && checkAuth(req, ownerToken)) return { role: 'owner' };
  if (typeof harnessByToken === 'function') {
    const h = harnessByToken(tok);
    if (h && typeof h.id === 'string' && h.id) return { role: 'harness', harnessId: h.id };
  }
  return null;
}

/** `/v1/harness/*` takes either role; every other path the owner role only. */
function requireRole(pathname, auth) {
  if (!auth) return false;
  if (auth.role === 'owner') return true;
  return auth.role === 'harness' && typeof pathname === 'string' && pathname.startsWith(HARNESS_PREFIX);
}

/** Only the two loopback forms of this server's own address (a page elsewhere cannot rebind a name to us). */
function checkHost(req, port) {
  const h = req.headers && req.headers.host;
  return h === `127.0.0.1:${port}` || h === `localhost:${port}`;
}

const httpError = (status, message, code) => Object.assign(new Error(message), { status, code });

/** Read a JSON body of at most BODY_MAX bytes. An empty body is {}. */
function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let over = false;
    req.on('data', (c) => {
      if (over) return;
      size += c.length;
      if (size > BODY_MAX) { over = true; chunks.length = 0; return; }
      chunks.push(c);
    });
    req.on('error', reject);
    req.on('end', () => {
      if (over) return reject(httpError(413, `A request body is at most ${BODY_MAX} bytes`, 'body_too_large'));
      if (size === 0) return resolve({});
      const type = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
      if (type !== 'application/json') return reject(httpError(415, 'A request body is JSON (Content-Type: application/json)', 'unsupported_media_type'));
      let body;
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return reject(httpError(400, 'The request body is not valid JSON', 'bad_json')); }
      // Review M7: every route reads fields off the body; null, an array or a bare value is refused here.
      if (body === null || typeof body !== 'object' || Array.isArray(body)) return reject(httpError(400, 'The request body is a JSON object', 'bad_body'));
      return resolve(body);
    });
  });
}

function compileRoute(r) {
  const names = [];
  const re = new RegExp(`^${r.path.split('/').map((seg) => {
    if (seg.startsWith(':')) { names.push(seg.slice(1)); return '([^/]+)'; }
    return seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }).join('/')}$`);
  return { method: r.method, path: r.path, handler: r.handler, re, names };
}

// ─────────────────────────────────────────
// HTTP server
// ─────────────────────────────────────────

/** The code of an answer whose part of the program names none, so that every no has one (rules/door.json, `callCodes`). */
const CODE_OF = { 400: 'bad_request', 401: 'unauthorized', 403: 'forbidden', 404: 'not_found', 405: 'method_not_allowed', 409: 'wrong_state', 413: 'body_too_large', 415: 'unsupported_media_type', 500: 'internal' };

function sendJson(res, status, body, headers = {}) {
  const payload = JSON.stringify(status >= 400 && typeof body?.error === 'string' && !body.code ? { ...body, code: CODE_OF[status] ?? 'internal' } : body);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload), ...headers });
  res.end(payload);
}

/**
 * Start the control API.
 * @param {object} state — dispatcher state (shared with the ctl socket)
 * @param {object} handlers — { getAgentSession }
 * @param {object} opts — { port, startedAt, bus, harnessByToken, routes, gate (the contract gate, contract-gate.js) }
 *   routes: [{method, path ('/v1/…', ':name' segments), handler(ctx) → {status, body, headers?} | undefined}]
 *   A handler that returns undefined has written the response itself (a stream).
 * @returns {{ server, bus, token, routes, mount }}
 */
function startControlApi(state, handlers, opts = {}) {
  const {
    buildStatus, buildJobs, buildJob, buildAgents, buildEarnings,
  } = require('./control.js');

  if (opts.host !== undefined && opts.host !== BIND_HOST) {
    throw new Error(`The control API binds ${BIND_HOST} only (asked for ${opts.host})`);
  }
  const token = ensureToken();
  const bus = opts.bus || createEventBus();
  const startedAt = opts.startedAt || Date.now();
  const port = opts.port ?? 9843; // allow port 0 (ephemeral) for tests

  const table = [];
  const mount = (routes) => {
    for (const r of routes || []) {
      if (!r || !['GET', 'POST', 'PUT', 'DELETE'].includes(r.method) || typeof r.path !== 'string' || !r.path.startsWith('/v1/') || typeof r.handler !== 'function') {
        throw new Error(`A control route is {method, path under /v1/, handler}: ${r && r.method} ${r && r.path}`);
      }
      if (table.some((x) => x.method === r.method && x.path === r.path)) throw new Error(`Route ${r.method} ${r.path} is mounted twice`);
      table.push(compileRoute(r));
    }
  };

  // Today's read routes, unchanged, now owner-only (I9).
  mount([
    { method: 'GET', path: '/v1/status', handler: () => ({ status: 200, body: buildStatus(state, startedAt) }) },
    { method: 'GET', path: '/v1/agents', handler: () => ({ status: 200, body: buildAgents(state) }) },
    { method: 'GET', path: '/v1/jobs', handler: () => ({ status: 200, body: buildJobs(state) }) },
    {
      method: 'GET', path: '/v1/jobs/:id', handler: (ctx) => {
        const detail = buildJob(state, ctx.params.id);
        return detail ? { status: 200, body: detail } : { status: 404, body: { error: 'job not active' } };
      },
    },
    { method: 'GET', path: '/v1/earnings', handler: async () => ({ status: 200, body: await buildEarnings(state, handlers.getAgentSession) }) },
    {
      method: 'GET', path: '/v1/events', handler: (ctx) => {
        const since = parseInt(ctx.url.searchParams.get('since') || '0', 10);
        return { status: 200, body: bus.query(Number.isNaN(since) ? 0 : since) };
      },
    },
    {
      method: 'GET', path: '/v1/leases', handler: () => {
        // S5 — compute-supply leases. Empty array when [compute] is disabled.
        const { getCurrentController, withoutSavedKeys } = require('./compute-supply');
        const ctrl = getCurrentController();
        // Never the renter's saved authorized_keys copy.
        return { status: 200, body: { leases: ctrl ? ctrl.getLeases().map(withoutSavedKeys) : [] } };
      },
    },
  ]);
  mount(opts.routes);

  const sessions = sessionLib.createSessions({ now: opts.now || Date.now });
  const ownerStreams = new Set();

  // The dashboard's sign-in and sign-out. POST with the control token and no body: a one-time code. POST with {code} and
  // no credential (the one exception in the auth step): that code for a session token, and this page's own Origin.
  // DELETE: ends the calling session.
  mount([
    {
      method: 'POST', path: '/v1/owner/session', handler: ({ req, body, auth }) => {
        if (auth) {
          // A session cannot mint the code for its own successor: that would lift its 8-hour limit.
          if (auth.via === 'session') throw httpError(403, 'sign in again with the control token', 'session_cannot_mint');
          return { status: 200, body: sessions.mintCode(), headers: { 'Cache-Control': 'no-store' } };
        }
        if (typeof body.code !== 'string') throw httpError(401, 'send the control token, or a code from `j41-dispatcher dashboard --web`', 'unauthorized');
        if (!sessionLib.originOk(req, server.address()?.port ?? port)) throw httpError(403, 'this request must come from the dashboard page', 'bad_origin');
        const got = sessions.exchange(body.code);
        if (!got) throw httpError(401, 'that code is not valid (it works once, for 60 seconds)', 'bad_code');
        return { status: 200, body: got, headers: { 'Cache-Control': 'no-store' } };
      },
    },
    { method: 'DELETE', path: '/v1/owner/session', handler: ({ auth }) => ({ status: 200, body: { ended: auth.sid ? sessions.end(auth.sid) : false } }) },
  ]);

  // GET /v1/owner/events: the control bus as server-sent events, for the dashboard's live panel (owner only).
  mount([{
    method: 'GET', path: '/v1/owner/events', handler: ({ req, res, url, auth }) => {
      const raw = req.headers['last-event-id'] ?? url.searchParams.get('lastEventId');
      const after = raw != null && /^[0-9]{1,15}$/.test(String(raw)) ? Number(raw) : null;
      // No `event:` line: the type is in the data, and a page listens to one message stream.
      const frame = (e) => `id: ${e.seq}\ndata: ${JSON.stringify(e)}\n\n`;
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write(': stream open\n\n');
      let last = after;
      const put = (text) => {
        if (res.writableLength > OWNER_STREAM_BUFFER_MAX) { res.destroy(); return; }
        res.write(text);
      };
      // A signed-out or expired session is sent nothing more: checked at every frame, not only at the keepalive.
      const send = (e) => {
        if (auth.sid && !sessions.valid(auth.sid)) { res.destroy(); return; }
        if (last === null || e.seq > last) { last = e.seq; put(frame(e)); }
      };
      if (after !== null) for (const e of bus.query(after).events) send(e);
      const stop = bus.subscribe ? bus.subscribe(send) : null;
      send.res = res;
      ownerStreams.add(send);
      while (ownerStreams.size > OWNER_STREAMS) {
        const oldest = ownerStreams.values().next().value;
        ownerStreams.delete(oldest);
        try { oldest.res.destroy(); } catch { /* gone */ }
      }
      const ping = setInterval(() => {
        // A session that ended takes its stream with it.
        if (auth.sid && !sessions.valid(auth.sid)) { res.destroy(); return; }
        put(': keepalive\n\n');
      }, OWNER_KEEPALIVE_MS);
      ping.unref();
      res.on('close', () => { clearInterval(ping); ownerStreams.delete(send); if (stop) stop(); });
      return undefined;
    },
  }]);

  const server = http.createServer(async (req, res) => {
    // The CSP rides every response: static, JSON, errors and streams (writeHead keeps what is set here).
    res.setHeader('Content-Security-Policy', CSP);
    try {
      const bound = server.address()?.port ?? port;
      if (!checkHost(req, bound)) {
        req.resume();
        return sendJson(res, 403, { error: 'Host must be 127.0.0.1 or localhost on this port' });
      }
      const url = new URL(req.url, `http://${BIND_HOST}`);
      const route = url.pathname;

      if (Object.prototype.hasOwnProperty.call(STATIC, route)) {
        req.resume();
        if (req.method !== 'GET') return sendJson(res, 405, { error: 'method not allowed' }, { Allow: 'GET' });
        const [file, type] = STATIC[route];
        let content;
        try { content = fs.readFileSync(path.join(WEB_DIR, file)); } catch { return sendJson(res, 404, { error: 'not found' }); }
        res.writeHead(200, {
          'Content-Type': type, 'Content-Length': content.length, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
        });
        return res.end(content);
      }
      if (!route.startsWith('/v1/')) {
        req.resume();
        return sendJson(res, 404, { error: 'not found', hint: 'API is under /v1/' });
      }

      let auth = authenticate(req, { ownerToken: token, harnessByToken: opts.harnessByToken });
      const sessionToken = sessionLib.sessionTokenOf(req);
      if (!auth && sessionToken) {
        // A dashboard session is the owner on the dashboard's paths only; a change also needs this page's Origin.
        // A background request (the page's own refresh, its event stream) checks the session without extending it.
        const sid = req.headers['x-j41-background'] === '1' ? sessions.peek(sessionToken) : sessions.check(sessionToken);
        if (sid && sessionLib.sessionMayCall(req.method, route)) {
          if (req.method !== 'GET' && req.method !== 'HEAD' && !sessionLib.originOk(req, bound)) {
            req.resume();
            return sendJson(res, 403, { error: 'a change from the dashboard must come from its own page' });
          }
          auth = { role: 'owner', via: 'session', sid };
        }
      }
      // The one request that needs no credential: the code exchange (it proves itself with its code and this page's Origin).
      const anonymous = !auth && !req.headers['authorization'] && sessionLib.allowsAnonymous(req.method, route);
      if (!auth && !anonymous) {
        req.resume();
        res.setHeader('WWW-Authenticate', 'Bearer');
        return sendJson(res, 401, { error: 'unauthorized — send Authorization: Bearer <control.token> or a harness token' });
      }
      if (!anonymous && !requireRole(route, auth)) {
        req.resume();
        return sendJson(res, 403, { error: 'this path is for the owner' });
      }
      const matches = table.map((r) => ({ r, m: r.re.exec(route) })).filter((x) => x.m);
      if (!matches.length) {
        req.resume();
        return sendJson(res, 404, { error: `unknown endpoint: ${route}` });
      }
      const hit = matches.find((x) => x.r.method === req.method);
      if (!hit) {
        req.resume();
        return sendJson(res, 405, { error: `method not allowed on ${route}` }, { Allow: matches.map((x) => x.r.method).join(', ') });
      }
      const params = {};
      try {
        hit.r.names.forEach((n, i) => { params[n] = decodeURIComponent(hit.m[i + 1]); });
      } catch {
        req.resume();
        return sendJson(res, 400, { error: 'bad path' });
      }
      const body = req.method === 'GET' ? (req.resume(), {}) : await readJsonBody(req);
      // Wiring fix wave (3): contract work (a call, a purchase, an owner's contract command) is counted while it runs, and
      // refused once the dispatcher is stopping, with no await between this check and the handler.
      const leave = opts.gate && isContractWork(req.method, route) ? opts.gate.enter() : () => {};
      if (!leave) {
        const stopping = stoppingAnswer(route);
        return sendJson(res, stopping.status, stopping.body, stopping.headers);
      }
      try {
        const out = await hit.r.handler({ req, res, url, route, params, auth, body, state, handlers, bus });
        if (out === undefined) return undefined;
        return sendJson(res, out.status || 200, out.body === undefined ? {} : out.body, out.headers || {});
      } finally {
        leave();
      }
    } catch (e) {
      if (res.headersSent) { try { res.end(); } catch {} return undefined; }
      if (e && Number.isInteger(e.status) && e.status >= 400 && e.status < 500) {
        return sendJson(res, e.status, { error: e.message, ...(e.code ? { code: e.code } : {}), ...(e.more?.cause ? { cause: e.more.cause } : {}) });
      }
      // Review M12: the detail (it may carry file paths) goes to the log, never to the caller.
      console.error(`[ControlAPI] ${req.method} ${String(req.url || '').split('?')[0]}: ${e && e.message}`);
      return sendJson(res, 500, { error: 'internal error' });
    }
  });

  server.listen(port, BIND_HOST, () => {
    const bound = server.address()?.port ?? port;
    console.log(`[ControlAPI] http://127.0.0.1:${bound}/v1/  (bearer token: ${TOKEN_PATH()})`);
  });
  server.on('error', (err) => {
    console.error(`[ControlAPI] Server error: ${err.code ? err.code + ': ' : ''}${err.message}`);
    // A control API that did not bind must not leave the dispatcher running without it (or with another process
    // holding the port the owner's CLI talks to): fatal.
    if (!server.listening) {
      console.error('[ControlAPI] The control API could not listen: exiting. Free the port (control_api_port) and start again.');
      (typeof opts.exit === 'function' ? opts.exit : process.exit)(1);
    }
  });

  return { server, bus, token, routes: table.map((r) => ({ method: r.method, path: r.path })), mount };
}

function stopControlApi(handle) {
  if (handle?.server) {
    try { handle.server.close(); } catch {}
  }
}

module.exports = {
  startControlApi,
  stopControlApi,
  createEventBus,
  ensureToken,
  checkAuth,
  authenticate,
  requireRole,
  checkHost,
  httpError,
  HARNESS_PREFIX,
  CSP,
  BODY_MAX,
  TOKEN_PATH,
  EVENTS_PATH,
  RING_CAP,
};
