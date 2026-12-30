'use strict';
// Stage 1E Task 1: the local web dashboard: the session, the cookie's limits, the CSP, the event stream and the panels.
const test = require('node:test');
const assert = require('node:assert/strict');
require('./helpers/all-contract-modes'); // these contracts are metered
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-web-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher'), { recursive: true });

const { startControlApi, createEventBus, ensureToken } = require('../src/control-api');
const { createHarnessRegistry } = require('../src/harness-registry');
const { NOT_SAID } = require('../src/warning-mark');

const WEB = path.join(__dirname, '..', 'src', 'web');
const FILES = ['index.html', 'app.js', 'style.css'];
const CSP = "default-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function makeState() {
  return { agents: [], active: new Map(), available: [], queue: [], seen: new Map(), capabilities: new Map(), _agentErrors: new Map(), _containerCrashes: new Map() };
}

const seen = [];
const fakeRoutes = [
  { method: 'GET', path: '/v1/owner/approvals', handler: () => ({ status: 200, body: { data: [] } }) },
  { method: 'POST', path: '/v1/owner/approvals/:id/approve', handler: ({ params, body }) => { seen.push(['approve', params.id, body]); return { status: 200, body: { data: { ok: true } } }; } },
  { method: 'GET', path: '/v1/harness/ping', handler: () => ({ status: 200, body: { ok: true } }) },
];

async function boot(extra = {}) {
  const clock = { t: 1_000_000 };
  const bus = createEventBus();
  const api = startControlApi(makeState(), { getAgentSession: async () => null }, { port: 0, bus, routes: fakeRoutes, now: () => clock.t, harnessByToken: (t) => (t === 'hx' ? { id: 'h1' } : null), ...extra });
  await new Promise((r) => (api.server.listening ? r() : api.server.once('listening', r)));
  const port = api.server.address().port;
  const token = ensureToken();
  return { api, port, token, clock, bus, close: () => { api.server.closeAllConnections?.(); api.server.close(); } };
}

function call(port, { method = 'GET', p = '/', headers = {}, body = null, rawBody = null } = {}) {
  return new Promise((resolve, reject) => {
    const data = rawBody !== null ? rawBody : body === null ? null : JSON.stringify(body);
    const rq = http.request({ host: '127.0.0.1', port, method, path: p, headers: { ...(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {}), ...headers } }, (rs) => {
      let s = '';
      rs.setEncoding('utf8');
      rs.on('data', (c) => { s += c; });
      rs.on('end', () => { let j = null; try { j = JSON.parse(s); } catch { /* not json */ } resolve({ status: rs.statusCode, headers: rs.headers, text: s, json: j }); });
    });
    rq.on('error', reject);
    if (data) rq.write(data);
    rq.end();
  });
}

const bearer = (t) => ({ Authorization: `Bearer ${t}` });
const origin = (port) => ({ Origin: `http://127.0.0.1:${port}` });

async function login(s) {
  const m = await call(s.port, { method: 'POST', p: '/v1/owner/session', headers: bearer(s.token) });
  assert.equal(m.status, 200);
  const x = await call(s.port, { method: 'POST', p: '/v1/owner/session', headers: origin(s.port), body: { code: m.json.code } });
  assert.equal(x.status, 200);
  assert.match(x.json.token, /^[0-9a-f]{64}$/);
  return { token: x.json.token, auth: `Session ${x.json.token}`, h: { Authorization: `Session ${x.json.token}` } };
}

// ── static files and the CSP ──

test('the three static files are served without a token, from src/web', async () => {
  const s = await boot();
  try {
    for (const [p, type] of [['/', 'text/html'], ['/app.js', 'text/javascript'], ['/style.css', 'text/css']]) {
      const r = await call(s.port, { p });
      assert.equal(r.status, 200, p);
      assert.ok(r.headers['content-type'].startsWith(type), p);
    }
    assert.equal((await call(s.port, { p: '/' })).text, fs.readFileSync(path.join(WEB, 'index.html'), 'utf8'));
    assert.equal((await call(s.port, { p: '/secrets' })).status, 404);
    assert.equal((await call(s.port, { method: 'POST', p: '/app.js', body: {} })).status, 405);
  } finally { s.close(); }
});

test('the strict CSP is on every response: static, JSON, errors, the stream', async () => {
  const s = await boot();
  try {
    const sess = await login(s);
    const rs = [
      await call(s.port, { p: '/' }), await call(s.port, { p: '/app.js' }), await call(s.port, { p: '/style.css' }),
      await call(s.port, { p: '/nope' }), await call(s.port, { p: '/v1/status' }), await call(s.port, { p: '/v1/owner/approvals', headers: bearer(s.token) }),
      await call(s.port, { p: '/v1/owner/approvals', headers: bearer('x') }), await call(s.port, { method: 'POST', p: '/app.js', body: {} }),
      await call(s.port, { p: '/', headers: { Host: 'evil.example' } }), await call(s.port, { p: '/v1/harness/ping', headers: bearer('hx') }),
      await call(s.port, { p: '/v1/owner/approvals', headers: sess.h }),
    ];
    for (const r of rs) assert.equal(r.headers['content-security-policy'], CSP, `${r.status}`);
    // the event stream too
    const csp = await new Promise((resolve) => {
      const rq = http.get({ host: '127.0.0.1', port: s.port, path: '/v1/owner/events', headers: bearer(s.token) }, (rsp) => { resolve(rsp.headers['content-security-policy']); rsp.destroy(); });
      rq.on('error', () => {});
    });
    assert.equal(csp, CSP);
    assert.match(CSP, /default-src 'self'/);
    assert.doesNotMatch(CSP, /unsafe-inline|unsafe-eval|https?:/);
  } finally { s.close(); }
});

// ── the session ──

test('a code is minted with the owner token and exchanged once, for a session token in the body and no cookie anywhere', async () => {
  const s = await boot();
  try {
    assert.equal((await call(s.port, { method: 'POST', p: '/v1/owner/session' })).status, 401, 'no token, no code: nothing');
    assert.equal((await call(s.port, { method: 'POST', p: '/v1/owner/session', headers: bearer('wrong') })).status, 401);
    assert.equal((await call(s.port, { method: 'POST', p: '/v1/owner/session', headers: bearer('hx') })).status, 403, 'a harness token cannot mint');
    const m = await call(s.port, { method: 'POST', p: '/v1/owner/session', headers: bearer(s.token) });
    assert.equal(m.status, 200);
    assert.match(m.json.code, /^[A-Za-z0-9_-]{20,}$/);
    assert.equal(m.json.expiresInSeconds, 60);
    const x = await call(s.port, { method: 'POST', p: '/v1/owner/session', headers: origin(s.port), body: { code: m.json.code } });
    assert.equal(x.status, 200);
    assert.match(x.json.token, /^[0-9a-f]{64}$/);
    assert.equal(x.json.idleSeconds, 1800);
    assert.equal(x.json.absoluteSeconds, 8 * 3600);
    assert.equal(m.headers['set-cookie'], undefined);
    assert.equal(x.headers['set-cookie'], undefined, 'no response sets a cookie');
    const again = await call(s.port, { method: 'POST', p: '/v1/owner/session', headers: origin(s.port), body: { code: m.json.code } });
    assert.equal(again.status, 401, 'single use');
    // no response of any kind sets a cookie
    const sess = { Authorization: `Session ${x.json.token}` };
    for (const r of [await call(s.port, { p: '/' }), await call(s.port, { p: '/v1/status', headers: sess }), await call(s.port, { p: '/v1/status' }), again]) {
      assert.equal(r.headers['set-cookie'], undefined);
    }
  } finally { s.close(); }
});

test('a code is valid for 60 seconds and not a moment longer', async () => {
  const s = await boot();
  try {
    const mint = async () => (await call(s.port, { method: 'POST', p: '/v1/owner/session', headers: bearer(s.token) })).json.code;
    const ex = (code) => call(s.port, { method: 'POST', p: '/v1/owner/session', headers: origin(s.port), body: { code } });
    let code = await mint();
    s.clock.t += 59_000;
    assert.equal((await ex(code)).status, 200);
    code = await mint();
    s.clock.t += 60_001;
    assert.equal((await ex(code)).status, 401);
    assert.equal((await ex('not-a-code')).status, 401);
    assert.equal((await ex(undefined)).status, 401);
    assert.equal((await ex(12345)).status, 401);
  } finally { s.close(); }
});

test('the exchange needs this page\'s Origin, and a body that is not an object is a 400', async () => {
  const s = await boot();
  try {
    const code = (await call(s.port, { method: 'POST', p: '/v1/owner/session', headers: bearer(s.token) })).json.code;
    assert.equal((await call(s.port, { method: 'POST', p: '/v1/owner/session', body: { code } })).status, 403);
    assert.equal((await call(s.port, { method: 'POST', p: '/v1/owner/session', headers: { Origin: 'http://evil.example' }, body: { code } })).status, 403);
    // a refused exchange did not burn the code
    assert.equal((await call(s.port, { method: 'POST', p: '/v1/owner/session', headers: origin(s.port), body: { code } })).status, 200);
    for (const raw of ['null', '[]', '[1]', '"a string"', '7', 'true', '{not json']) {
      const r = await call(s.port, { method: 'POST', p: '/v1/owner/session', headers: origin(s.port), rawBody: raw });
      assert.equal(r.status, 400, raw);
    }
  } finally { s.close(); }
});

test('the code exchange is the only request answered without a credential', async () => {
  const { allowsAnonymous } = require('../src/dashboard-session');
  assert.equal(allowsAnonymous('POST', '/v1/owner/session'), true);
  for (const [m, p] of [['GET', '/v1/owner/session'], ['DELETE', '/v1/owner/session'], ['PUT', '/v1/owner/session'], ['POST', '/v1/owner/session/'], ['POST', '/v1/owner/approvals'], ['POST', '/v1/owner/harnesses'],
    ['GET', '/v1/status'], ['GET', '/v1/jobs'], ['POST', '/v1/owner/events'], ['GET', '/v1/owner/events'], ['POST', '/v1/harness/ping']]) assert.equal(allowsAnonymous(m, p), false, `${m} ${p}`);
  const s = await boot();
  try {
    for (const [method, p] of [['GET', '/v1/owner/session'], ['DELETE', '/v1/owner/session'], ['GET', '/v1/owner/approvals'], ['POST', '/v1/owner/approvals/r1/approve'], ['GET', '/v1/owner/events'], ['GET', '/v1/status']]) {
      const r = await call(s.port, { method, p, headers: origin(s.port), body: method === 'POST' ? { code: 'x'.repeat(30) } : null });
      assert.equal(r.status, 401, `${method} ${p}`);
    }
    // a wrong credential on the exchange path is refused, not treated as anonymous (a valid code is not spent by it)
    const code = (await call(s.port, { method: 'POST', p: '/v1/owner/session', headers: bearer(s.token) })).json.code;
    for (const bad of [{ Authorization: 'Session ' + '0'.repeat(64) }, bearer('wrong'), bearer('hx') && { Authorization: 'Basic abc' }]) {
      const r = await call(s.port, { method: 'POST', p: '/v1/owner/session', headers: { ...origin(s.port), ...bad }, body: { code } });
      assert.ok(r.status === 401 || r.status === 403, `${r.status}`);
      assert.equal(r.json.token, undefined);
    }
    assert.equal((await call(s.port, { method: 'POST', p: '/v1/owner/session', headers: origin(s.port), body: { code } })).status, 200);
  } finally { s.close(); }
});

test('the session is the owner on the dashboard\'s paths only', async () => {
  const s = await boot();
  try {
    const { h: sh } = await login(s);
    assert.equal((await call(s.port, { p: '/v1/owner/approvals', headers: sh })).status, 200);
    assert.equal((await call(s.port, { p: '/v1/status', headers: sh })).status, 200);
    assert.equal((await call(s.port, { p: '/v1/jobs', headers: sh })).status, 200);
    for (const p of ['/v1/agents', '/v1/earnings', '/v1/events', '/v1/jobs/abc', '/v1/leases', '/v1/harness/ping', '/v1/ownerx', '/v1/owner']) {
      assert.equal((await call(s.port, { p, headers: sh })).status, 401, p);
    }
    assert.equal((await call(s.port, { p: '/v1/agents', headers: bearer(s.token) })).status, 200);
    assert.equal((await call(s.port, { p: '/v1/events', headers: bearer(s.token) })).status, 200);
    assert.equal((await call(s.port, { method: 'POST', p: '/v1/jobs', headers: { ...sh, ...origin(s.port) }, body: {} })).status, 401);
  } finally { s.close(); }
});

test('a session that changes state must carry this page\'s Origin', async () => {
  const s = await boot();
  try {
    const { h: sh } = await login(s);
    const post = (headers) => call(s.port, { method: 'POST', p: '/v1/owner/approvals/r1/approve', headers: { ...sh, ...headers }, body: { addRule: false } });
    seen.length = 0;
    assert.equal((await post({})).status, 403, 'no Origin');
    assert.equal((await post({ Origin: 'http://evil.example' })).status, 403);
    assert.equal((await post({ Origin: `http://127.0.0.1:${s.port + 1}` })).status, 403);
    assert.equal((await post({ Origin: `https://127.0.0.1:${s.port}` })).status, 403);
    assert.equal((await post({ Origin: 'null' })).status, 403);
    assert.equal(seen.length, 0, 'nothing ran');
    assert.equal((await post(origin(s.port))).status, 200);
    assert.equal((await post({ Origin: `http://localhost:${s.port}` })).status, 200);
    assert.equal(seen.length, 2);
    assert.equal((await call(s.port, { method: 'POST', p: '/v1/owner/approvals/r1/approve', headers: bearer(s.token), body: {} })).status, 200, 'the bearer token needs no Origin');
  } finally { s.close(); }
});

test('a session ends 30 minutes after its last request, and 8 hours after sign-in whatever it does', async () => {
  const { IDLE_MS, ABSOLUTE_MS } = require('../src/dashboard-session');
  assert.equal(IDLE_MS, 30 * 60 * 1000);
  assert.equal(ABSOLUTE_MS, 8 * 3600 * 1000);
  const s = await boot();
  const ok = async (h) => (await call(s.port, { p: '/v1/status', headers: h })).status;
  try {
    // idle: just under 30 minutes, again and again, keeps it alive; 30 minutes of nothing ends it
    const a = await login(s);
    for (let i = 0; i < 4; i += 1) { s.clock.t += 29 * 60 * 1000; assert.equal(await ok(a.h), 200, `still in at step ${i}`); }
    s.clock.t += 30 * 60 * 1000;
    assert.equal(await ok(a.h), 401, 'idle for 30 minutes');
    // absolute: kept busy every 10 minutes, it still ends 8 hours after sign-in
    const b = await login(s);
    const start = s.clock.t;
    while (s.clock.t - start < ABSOLUTE_MS - 10 * 60 * 1000) { s.clock.t += 10 * 60 * 1000; assert.equal(await ok(b.h), 200); }
    s.clock.t = start + ABSOLUTE_MS - 1;
    assert.equal(await ok(b.h), 200, 'one moment before 8 hours');
    s.clock.t = start + ABSOLUTE_MS;
    assert.equal(await ok(b.h), 401, 'at 8 hours');
  } finally { s.close(); }
});

test('sign-out ends the calling session; a session cannot mint a code for its successor', async () => {
  const s = await boot();
  try {
    const a = await login(s);
    const b = await login(s);
    assert.equal((await call(s.port, { method: 'POST', p: '/v1/owner/session', headers: { ...a.h, ...origin(s.port) } })).status, 403, 'no successor by session');
    assert.equal((await call(s.port, { method: 'DELETE', p: '/v1/owner/session', headers: a.h })).status, 403, 'a change needs the Origin');
    const out = await call(s.port, { method: 'DELETE', p: '/v1/owner/session', headers: { ...a.h, ...origin(s.port) } });
    assert.equal(out.status, 200);
    assert.deepEqual(out.json, { ended: true });
    assert.equal((await call(s.port, { p: '/v1/status', headers: a.h })).status, 401);
    assert.equal((await call(s.port, { p: '/v1/status', headers: b.h })).status, 200, 'another session is untouched');
  } finally { s.close(); }
});

test('a restart signs everyone out; a bad or malformed session header is no one', async () => {
  const s = await boot();
  const a = await login(s);
  s.close();
  const s2 = await boot();
  try {
    assert.equal((await call(s2.port, { p: '/v1/status', headers: a.h })).status, 401);
    for (const v of ['Session', 'Session ', 'Session zz', `Session ${'0'.repeat(64)}`, `session ${'0'.repeat(63)}`, `Session ${'0'.repeat(65)}`, `Basic ${'0'.repeat(64)}`]) {
      assert.equal((await call(s2.port, { p: '/v1/status', headers: { Authorization: v } })).status, 401, v);
    }
  } finally { s2.close(); }
});

test('no cookie is accepted: a request carrying only a j41_session cookie is refused', async () => {
  const s = await boot();
  try {
    const a = await login(s);
    for (const c of [`j41_session=${a.token}`, 'j41_session=' + '0'.repeat(64), `other=1; j41_session=${a.token}`]) {
      for (const p of ['/v1/status', '/v1/owner/approvals', '/v1/jobs']) assert.equal((await call(s.port, { p, headers: { Cookie: c } })).status, 401, `${c.slice(0, 20)} ${p}`);
      assert.equal((await call(s.port, { method: 'POST', p: '/v1/owner/approvals/r1/approve', headers: { Cookie: c, ...origin(s.port) }, body: {} })).status, 401);
    }
    assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', 'src', 'dashboard-session.js'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, ''), /set-cookie|cookie/i);
    assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '..', 'src', 'control-api.js'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, ''), /set-cookie|req\.headers\.cookie/i);
  } finally { s.close(); }
});

// ── the owner's event stream ──

function openStream(port, headers) {
  return new Promise((resolve) => {
    const rq = http.get({ host: '127.0.0.1', port, path: '/v1/owner/events', headers }, (rs) => {
      const st = { status: rs.statusCode, headers: rs.headers, text: '', res: rs, closed: false };
      rs.setEncoding('utf8');
      rs.on('data', (c) => { st.text += c; });
      rs.on('close', () => { st.closed = true; });
      resolve(st);
    });
    rq.on('error', () => {});
  });
}
const settle = (ms = 60) => new Promise((r) => setTimeout(r, ms));

test('GET /v1/owner/events streams the bus to the owner, replays from Last-Event-ID, and is owner only', async () => {
  const s = await boot();
  try {
    s.bus.emit('a.one', { n: 1 });
    s.bus.emit('a.two', { n: 2 });
    s.bus.emit('a.three', { n: 3 });
    assert.equal((await call(s.port, { p: '/v1/owner/events' })).status, 401);
    assert.equal((await call(s.port, { p: '/v1/owner/events', headers: bearer('hx') })).status, 403);
    const st = await openStream(s.port, { ...bearer(s.token), 'Last-Event-ID': '1' });
    assert.equal(st.status, 200);
    assert.match(st.headers['content-type'], /text\/event-stream/);
    await settle();
    assert.doesNotMatch(st.text, /a\.one/);
    assert.match(st.text, /id: 2\ndata: \{[^\n]*"n":2/);
    assert.match(st.text, /id: 3\ndata: [^\n]*a\.three/);
    s.bus.emit('a.four', { n: 4 });
    await settle();
    assert.match(st.text, /id: 4\ndata: [^\n]*a\.four/);
    st.res.destroy();
    // a session reads the stream too
    const { h: sh } = await login(s);
    const st2 = await openStream(s.port, sh);
    assert.equal(st2.status, 200);
    st2.res.destroy();
    // no Last-Event-ID: live events only
    const st3 = await openStream(s.port, bearer(s.token));
    await settle();
    assert.doesNotMatch(st3.text, /a\.two/);
    st3.res.destroy();
  } finally { s.close(); }
});

test('the event stream holds at most four streams per server: a fifth closes the oldest', async () => {
  const s = await boot();
  try {
    const streams = [];
    for (let i = 0; i < 5; i += 1) { streams.push(await openStream(s.port, bearer(s.token))); await settle(20); }
    await settle();
    assert.equal(streams[0].closed, true);
    for (const st of streams.slice(1)) assert.equal(st.closed, false);
    streams.forEach((st) => st.res.destroy());
  } finally { s.close(); }
});

// ── the dashboard's files ──

const read = (f) => fs.readFileSync(path.join(WEB, f), 'utf8');

test('the dashboard\'s files call only /v1/owner/*, GET /v1/jobs and GET /v1/status, through controlCall', () => {
  const ALLOWED = [/^\/v1\/owner(?:\/[A-Za-z0-9_\-/:{}.$()]*)?$/, /^\/v1\/owner\/warnings\?accounts=[^/]*$/, /^\/v1\/jobs$/, /^\/v1\/status$/];
  const app = read('app.js').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  // every control call site: controlCall('METHOD', '<literal path or template>'
  const sites = [...app.matchAll(/controlCall\(\s*'([A-Z]+)'\s*,\s*([`'])([^`']*)\2/g)].map((m) => ({ method: m[1], path: m[3] }));
  assert.ok(sites.length >= 20, `controlCall sites seen: ${sites.length}`);
  for (const x of sites) {
    assert.ok(ALLOWED.some((re) => re.test(x.path)), `controlCall ${x.method} ${x.path}`);
    if (!x.path.startsWith('/v1/owner')) assert.equal(x.method, 'GET', `${x.path}`);
    assert.ok(['GET', 'POST', 'PUT', 'DELETE'].includes(x.method));
  }
  // every controlCall( in the file is one of those literal sites, or the helper's own definition
  const all = [...app.matchAll(/controlCall\(/g)].length;
  assert.equal(all, sites.length + 1, 'every call names its method and a literal path');
  // the helper is the one way out: fetch is used only by the transport and the event stream
  assert.equal([...app.matchAll(/win\.fetch\(/g)].length, 2);
  // any other /v1/ string in the three files is also inside the allowed set
  for (const f of FILES) {
    for (const m of read(f).matchAll(/\/v1\/[A-Za-z0-9_\-/:{}.$]*/g)) assert.ok(ALLOWED.some((re) => re.test(m[0])), `${f} names ${m[0]}`);
  }
  assert.doesNotMatch(app, /\/v1\/(harness|agents|earnings|leases)|\/v1\/events/);
  // and the paths the page really builds at run time
  const a = require('../src/web/app.js');
  const built = [];
  a.setTransport(async (method, p) => { built.push([method, p]); return {}; });
  return Promise.all([...Object.values(a.loaders).map((f) => f()), a.actions.approve('i', 1), a.actions.deny('i', 1), a.actions.resolve('i', 'end'), a.actions.payment('i', {}), a.actions.end('i'), a.actions.topup('i', '1'),
    a.actions.withdrawDispute('i'), a.actions.answer('i', 'accept'), a.actions.addHarness({}), a.actions.rotate('i'), a.actions.revoke('i'), a.actions.getBuylist('i'), a.actions.putBuylist('i', []), a.actions.signIn('c'), a.actions.signOut()]).then(() => {
    assert.ok(built.length >= 24);
    for (const [m, p] of built) { assert.ok(ALLOWED.some((re) => re.test(p)), `built ${p}`); if (!p.startsWith('/v1/owner')) assert.equal(m, 'GET'); }
  });
});

test('no external URL, inline script, inline handler or HTML-injection API appears in the three files', () => {
  for (const f of FILES) {
    const t = read(f);
    assert.doesNotMatch(t, /(?:https?:)?\/\/[A-Za-z0-9-]+\.[A-Za-z]{2,}/, `${f} names an external host`);
    assert.doesNotMatch(t, /\b(?:src|href)\s*=\s*["'](?:https?:|\/\/)/i, f);
    assert.doesNotMatch(t, /url\(\s*['"]?(?:https?:|\/\/|data:)/i, f);
    assert.doesNotMatch(t, /@import/i, f);
  }
  const html = read('index.html');
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/i, 'no inline script');
  assert.doesNotMatch(html, /\son[a-z]+\s*=/i, 'no inline handler');
  assert.doesNotMatch(html, /\sstyle\s*=/i, 'no inline style');
  assert.doesNotMatch(html, /<style/i);
  assert.match(html, /<script[^>]*src="\/app\.js"/);
  assert.match(html, /<link[^>]*href="\/style\.css"/);
  const app = read('app.js');
  for (const bad of ['innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function', 'setAttribute(\'style\'', 'setAttribute("style"', 'javascript:']) {
    assert.ok(!app.includes(bad), `app.js uses ${bad}`);
  }
});

/** The one thing here that is sealed: the hires that Junction41 can't read, by their name, with the command that shows them. */
const SEALED_HIRES = ["'sealed', 'Sealed hires'", "h('h2', null, 'Sealed hires')", 'j41-dispatcher sealed show <job>', 'const sealed = list(j.sealed)', 'sealed.length ? ', '], sealed, o.limit'];

test('the words on the page say sovagent, never agent; only sealed hires are called sealed, and nothing encrypted', () => {
  for (const f of FILES) {
    const t = read(f);
    assert.doesNotMatch(t, /\bagents?\b/i, `${f}: "agent"`);
    assert.doesNotMatch(SEALED_HIRES.reduce((left, known) => left.replaceAll(known, ''), t), /sealed|encrypt/i, `${f}`);
  }
  assert.match(read('index.html') + read('app.js'), /sovagent/i);
  assert.match(read('app.js'), /'Sealed hires'\), h\('p', null, '[^\n]*The outside review of how that is done is still to come/, 'said with its limits');
});

// ── the panels ──

const app = require('../src/web/app.js');
const EVIL = '<img src=x onerror=alert(1)>';

/** A DOM that records what it is given; it has no innerHTML at all. */
function fakeDoc() {
  const mk = (tag) => ({ tag, attrs: {}, kids: [], text: null, listeners: {}, setAttribute(k, v) { this.attrs[k] = String(v); }, appendChild(c) { this.kids.push(c); return c; },
    set textContent(v) { this.text = String(v); }, get textContent() { return this.text; } });
  return { createElement: mk, createTextNode: (t) => ({ tag: '#text', text: String(t) }) };
}
function walk(n, f) { if (n && typeof n === 'object') { f(n); for (const k of n.kids || n.children || []) walk(k, f); } }
function tagsOf(root) { const out = []; walk(root, (n) => { if (n.tag) out.push(n.tag); }); return out; }
function textsOf(root) {
  const out = [];
  walk(root, (n) => { if (typeof n.text === 'string') out.push(n.text); });
  return out;
}
function tableRows(root) { return tagsOf(root).filter((t) => t === 'tr').length; }

const evil = (extra = {}) => ({ ...extra });
const FIXTURES = {
  approvals: (i) => ({ id: `r${i}`, type: 'purchase', harness: { id: `h${i}`, name: EVIL }, asked: { kind: EVIL, seller: EVIL, listingId: EVIL, listingName: EVIL, mode: EVIL, term: 30, budget: '10' }, purpose: EVIL, price: { firstPayment: '1', currency: EVIL }, seller: { reputation: null, authenticity: { tier: EVIL, score: 1 }, record: { contracts: EVIL } }, sovguard: false, spend: { today: EVIL, thisRequest: '1', after: '2' }, queueReason: EVIL, termsChanged: { from: EVIL, to: 'b' } }),
  harnesses: (i) => ({ id: `h${i}`, name: EVIL, aliases: [EVIL], callbackUrl: EVIL, lastUsedAt: null, revokedAt: null }),
  buyer: (i) => ({ localId: `c${i}`, agentId: EVIL, state: 'active', seller: EVIL, listing: EVIL, mode: 'metered_term', term: 30, balance: '1.5', deposits: '2', currency: 'VRSC', low: false, paused: i % 2 ? { reason: EVIL } : null, sovguard: EVIL, uptime: EVIL, refundOwed: EVIL, outcome: EVIL, outcomeReason: EVIL }),
  seller: (i) => ({ localId: `s${i}`, agentId: EVIL, state: 'active', listing: EVIL, buyer: EVIL, mode: 'x', term: 1, credited: 1 }),
  disputes: (i) => ({ disputeId: EVIL, agentId: EVIL, contractId: `s${i}`, buyerUnits: EVIL, sellerUnits: EVIL, deadlineAt: EVIL }),
  jobs: (i) => ({ jobId: `j${i}`, agentId: EVIL, runningFor: '3m', paused: false, tokens: { in: 1 } }),
  events: (i) => ({ seq: i + 1, ts: 1, type: EVIL, note: EVIL }),
};
const many = (f, n) => Array.from({ length: n }, (_, i) => f(i));

const PANEL_CASES = {
  approvals: (n) => app.renderApprovals(many(FIXTURES.approvals, n)),
  harnesses: (n) => app.renderHarnesses(many(FIXTURES.harnesses, n)),
  contracts: (n) => app.renderContracts(many(FIXTURES.buyer, n), many(FIXTURES.seller, n), many(FIXTURES.disputes, n)),
  jobs: (n) => app.renderJobs({ active: many(FIXTURES.jobs, n), queue: n }, { agents: [{ id: EVIL }] }),
  events: (n) => app.renderEvents(many(FIXTURES.events, n)),
};

for (const [name, render] of Object.entries(PANEL_CASES)) {
  test(`${name}: 0 items render an empty note, 500 items render at most the row cap, with show more`, () => {
    const empty = render(0);
    assert.ok(textsOf(app.toDom(fakeDoc(), empty)).length > 0);
    assert.ok(tableRows(empty) <= 4, 'an empty panel is not a table of rows');
    const big = render(500);
    const dom = app.toDom(fakeDoc(), big);
    const rows = tableRows(dom);
    // contracts has three tables (buyer, seller, disputes), each with a header row
    const tables = tagsOf(dom).filter((t) => t === 'table').length;
    assert.ok(rows <= tables * (app.ROW_CAP + 1), `${name}: ${rows} rows`);
    assert.ok(rows >= app.ROW_CAP, `${name}: shows the cap, not fewer (${rows})`);
    let more = 0;
    walk(dom, (n) => { if (n.attrs && n.attrs['data-more']) more += 1; });
    assert.ok(more >= 1, `${name}: a show-more control`);
    // (a larger limit is tested on its own below)
  });

  test(`${name}: a seller-supplied <img onerror> value renders as text, never as an element or attribute`, () => {
    const dom = app.toDom(fakeDoc(), render(3));
    assert.ok(!tagsOf(dom).includes('img'), 'no img element');
    assert.ok(!tagsOf(dom).includes('script'));
    walk(dom, (n) => {
      for (const [k, v] of Object.entries(n.attrs || {})) {
        assert.ok(!/^on/i.test(k), `attribute ${k}`);
        assert.ok(!/onerror|<img|javascript:/i.test(`${k}=${v}`) || k.startsWith('data-') || k === 'title', `attribute ${k}=${v}`);
      }
    });
    assert.ok(textsOf(dom).some((t) => t.includes(EVIL)), 'the value is shown, as text');
    // and the vnode tree itself holds it only as a string child
    assert.ok(!JSON.stringify(Object.keys(app.h('div', { class: 'x' }, EVIL))).includes('img'));
  });
}

test('the simple panels (spend, capacity, harness buy list) render from fixtures, escape, and bound', () => {
  const spend = { today: { total: '1', byHarness: { [EVIL]: '1' }, byRule: { [EVIL]: '1' } }, month: { total: '5', byHarness: {}, byRule: {} }, gate: { suspended: false, hourlySendsLeft: 3, hourlyLimit: 5, contracts: many((i) => ({ localId: `c${i}`, agentId: EVIL, sendsLeft: 1, budgetLeft: '1' }), 500) } };
  const d = app.toDom(fakeDoc(), app.renderSpend(spend));
  assert.ok(!tagsOf(d).includes('img'));
  assert.ok(textsOf(d).some((t) => t.includes(EVIL)));
  assert.ok(tableRows(d) <= app.ROW_CAP + 1 + 8);
  const cap = { pools: many((i) => ({ upstream: EVIL, active: 1, queued: 2, max: 3 }), 500), queueDepth: 1000, slotsHeld: many((i) => ({ agentId: EVIL, listing: EVIL, held: 1 }), 500) };
  const c = app.toDom(fakeDoc(), app.renderCapacity(cap));
  assert.ok(!tagsOf(c).includes('img'));
  assert.ok(tableRows(c) <= 2 * (app.ROW_CAP + 1));
  for (const empty of [app.renderSpend(null), app.renderCapacity(null), app.renderSpend({}), app.renderCapacity({})]) assert.ok(app.toDom(fakeDoc(), empty));
  const bl = app.toDom(fakeDoc(), app.renderBuylist('h1', many((i) => ({ id: `r${i}`, effect: 'allow', note: EVIL }), 500)));
  assert.ok(!tagsOf(bl).includes('img'));
  assert.ok(tagsOf(bl).includes('textarea'));
});

test('what a program, a seller or a listing wrote stands on the page as they wrote it, and is no page of its own', () => {
  const [name, why, words, seller] = ['Tom &amp; Ann', 'if a &lt; b', '&lt;img src=x onerror=alert(1)&gt; &quot;q&quot; &#39;s&#39;', 'cloud &amp; co'];
  const asked = { kind: 'agent', seller: 'iA', listingId: 'l', listingName: name };
  for (const [what, e] of [
    ['a contract', { type: 'purchase', asked: { ...asked, mode: 'monthly', term: 30 }, purpose: why }],
    ['a purchase', { type: 'purchase', asked: { ...asked, mode: 'once' }, purpose: why, text: words, sellerName: seller }],
    ['a review', { type: 'review', asked, rating: 5, text: words, sellerName: seller }],
  ]) {
    const d = app.toDom(fakeDoc(), app.renderApprovals([{ id: 'r1', harness: { id: 'h1', name: 'shop' }, price: {}, spend: {}, rule: {}, ...e }]));
    const all = textsOf(d).join('\n');
    assert.doesNotMatch(all, /&(?:amp|lt|gt|quot|#39);/, what);
    for (const [has, plain] of [[true, 'Tom & Ann'], [e.purpose, 'if a < b'], [e.text, '<img src=x onerror=alert(1)> "q" \'s\''], [e.sellerName, 'cloud & co']]) if (has) assert.ok(all.includes(plain), `${what}: ${plain}`);
    assert.ok(!tagsOf(d).includes('img'), what);
  }
});

test('the mark of an account stands beside its name on the page: the accounts of a panel are asked about a hundred at a time, and no answer is no mark', async () => {
  const warning = [{ kind: 'made_up', text: 'Something <b>new</b>' }];
  const BAD = 'iBad';
  const asked = [];
  let isThere = true;
  let isHostKnown = false;
  const contracts = Array.from({ length: 150 }, (_, i) => ({ ...FIXTURES.buyer(i), seller: i ? `iSeller${i}` : BAD }));
  const data = {
    '/v1/owner/approvals': [{ id: 'p', type: 'pause', reason: 'x', seller: { id: BAD }, choices: [] }, { id: 'q', type: 'purchase', asked: { mode: 'once', seller: BAD }, price: {}, warning, runBy: { host: 'iHost', hostName: 'cloud@', owner: 'iOwner', ownerName: 'maria@' } }, { ...FIXTURES.approvals(1), asked: { seller: 'iGood' } }],
    '/v1/owner/contracts': contracts, '/v1/owner/seller/contracts': [{ ...FIXTURES.seller(1), buyer: BAD }],
    '/v1/jobs': { active: [{ ...FIXTURES.jobs(1), buyer: BAD }], sealed: [{ jobId: 's', stage: 'working', buyer: BAD }], queue: 0 },
  };
  const pg = fakePage({
    stored: 'a'.repeat(64), fetch: async (p) => {
      if (!p.startsWith('/v1/owner/warnings?accounts=')) return jsonRes(200, p === '/v1/jobs' ? data[p] : { data: data[p] ?? [] });
      asked.push(p.split('=')[1].split(','));
      return isThere ? jsonRes(200, { data: asked.at(-1).map((account) => ({ account, warning: account === BAD || (account === 'iHost' && isHostKnown) ? warning : null })) }) : jsonRes(404, { error: { message: 'no such route' } });
    },
  });
  const c = app.boot(pg.doc, pg.win);
  await c.ready;
  const marks = async (panel) => { asked.length = 0; c.state.panel = panel; await c.load(false); return pg.els.root.textContent.split('[!] Warning: Something <b>new</b>').length - 1; };
  assert.equal(await marks('approvals'), 2);
  assert.deepEqual(asked, [[BAD, 'iHost', 'iOwner', 'iGood']]);
  isHostKnown = true;
  c.state.warnings = {};
  assert.equal(await marks('approvals'), 3);
  assert.match(pg.els.root.textContent, /cloud@  \[!\] Warning: Something/);
  assert.doesNotMatch(pg.els.root.textContent, /maria@  |didn't say/);
  assert.equal(await marks('contracts'), 2);
  assert.deepEqual(asked.map((a) => a.length), [100, 50]);
  assert.equal(await marks('jobs'), 2);
  assert.match(pg.els.root.textContent, /The buyer: \[!\] Warning/);
  const label = '3 complaints unanswered';
  const words = async (...is) => { warning.splice(0, warning.length, ...is); c.state.warnings = {}; await c.load(false); return pg.els.root.textContent.match(/The buyer: \[!\] .*?: Some[a-z]+(; Something)?/)?.[0]; };
  assert.equal(await words({ text: 'Something' }, { text: 'Somebody', label }), `The buyer: [!] ${label}: Somebody; Something`, 'Junction41\'s label stands in the place of the word');
  for (const none of [undefined, null, 3, '', ' \u200b ']) assert.equal(await words({ text: 'Something', label: none }), 'The buyer: [!] Warning: Something');
  assert.equal(await words({ text: 'Something', label: `[!]${'x'.repeat(500)}` }), `The buyer: [!] (!)${'x'.repeat(57)}...: Something`);
  await words({ kind: 'made_up', text: 'Something <b>new</b>' });
  isThere = false;
  c.state.warnings = {};
  assert.equal(await marks('contracts'), 0);
  assert.match(pg.els.root.textContent, /iSeller1/);
  assert.doesNotMatch(pg.els.root.textContent, /didn't say/, 'beside a name in a list nothing is said');
  assert.equal(await marks('approvals'), 1, 'what was noted when it was asked for still stands');
  assert.equal(pg.els.root.textContent.split(NOT_SAID).length, 3, 'where the owner decides, it says that it doesn\'t know');
  assert.equal(pg.els.root.textContent.split('Junction41 didn\'t say whether anything is noted about cloud@ or maria@.').length, 2);
  c.stopEvents();
});

test('the live event buffer is bounded', () => {
  let list = [];
  for (let i = 0; i < 5000; i += 1) list = app.pushEvent(list, { seq: i, type: 't' });
  assert.ok(list.length <= app.EVENT_CAP);
  assert.equal(list[0].seq, 4999, 'newest first');
});

// ── the actions are the CLI's routes ──

/** Run `fn` with the page's transport recording every call. */
async function recorded(fn) {
  const out = [];
  app.setTransport(async (method, p, body) => { out.push([method, p, body]); return { ok: true }; });
  await fn();
  return out;
}

test('approve, deny, resolve and payment in the UI call the same routes as the CLI', async () => {
  const { runApprovalsCommand } = require('../src/harness-approvals');
  const s = await boot();
  const calls = [];
  s.api.mount([
    { method: 'POST', path: '/v1/owner/approvals/:id/deny', handler: ({ params, body }) => { calls.push(['POST', `/v1/owner/approvals/${params.id}/deny`, body]); return { status: 200, body: { data: {} } }; } },
    { method: 'POST', path: '/v1/owner/contracts/:id/pause-resolution', handler: ({ params, body }) => { calls.push(['POST', `/v1/owner/contracts/${params.id}/pause-resolution`, body]); return { status: 200, body: { data: {} } }; } },
    { method: 'POST', path: '/v1/owner/contracts/:id/payment', handler: ({ params, body }) => { calls.push(['POST', `/v1/owner/contracts/${params.id}/payment`, body]); return { status: 200, body: { data: {} } }; } },
  ]);
  const io = { log() {} };
  const opts = { port: s.port, token: s.token };
  try {
    seen.length = 0;
    await runApprovalsCommand('approve', ['r9'], { addRule: true }, io, opts);
    const fromCli = [['POST', '/v1/owner/approvals/r9/approve', seen.pop()[2]]];
    await runApprovalsCommand('deny', ['r9'], { addRule: true }, io, opts);
    await runApprovalsCommand('resolve', ['c9', 'resume_checkpoint'], {}, io, opts);
    await runApprovalsCommand('payment', ['c9', 'abc123'], {}, io, opts);
    fromCli.push(...calls.splice(0));
    const ui = await recorded(async () => {
      await app.actions.approve('r9', true); await app.actions.deny('r9', true); await app.actions.resolve('c9', 'resume_checkpoint'); await app.actions.payment('c9', { txid: 'abc123' });
    });
    assert.deepEqual(ui, fromCli);
  } finally { s.close(); }
});

test('end and top-up in the UI call the routes the owner routes mount', async () => {
  const { ownerRoutes } = require('../src/harness-owner');
  const routes = ownerRoutes({ registry: {}, buylists: {}, approvals: {}, fleet: {}, autoTopUp: {}, ruleSpend: {}, spend: () => ({}), sellerRuntimes: () => new Map(), agentIds: () => [] });
  const ui = await recorded(async () => {
    await app.actions.end('c1'); await app.actions.topup('c1', '2.5'); await app.actions.withdrawDispute('c1'); await app.actions.answer('s1', 'accept');
    await app.actions.rotate('h1'); await app.actions.revoke('h1'); await app.actions.putBuylist('h1', []); await app.actions.getBuylist('h1'); await app.actions.addHarness({ name: 'n' });
  });
  assert.deepEqual(ui[0], ['POST', '/v1/owner/contracts/c1/end', undefined]);
  assert.deepEqual(ui[1], ['POST', '/v1/owner/contracts/c1/topup', { amount: '2.5' }]);
  for (const [m, p] of ui) {
    const shape = p.replace(/\/(c1|s1|h1)(?=\/|$)/g, '/:id');
    assert.ok(routes.some((r) => r.method === m && r.path === shape), `${m} ${p} is a mounted owner route`);
  }
  const [[, enc]] = await recorded(() => app.actions.approve('a/b?x', false));
  assert.equal(enc, '/v1/owner/approvals/a%2Fb%3Fx/approve', 'ids are path-encoded');
});

// ── session transport, the persistent token, the stream, sign-out (the page's own logic, in a fake DOM) ──

class El {
  constructor(tag) { this.tag = tag; this.attrs = {}; this.kids = []; this.parent = null; this.value = ''; this.className = ''; this._text = null; }
  setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'value') this.value = String(v); }
  getAttribute(k) { return k in this.attrs ? this.attrs[k] : null; }
  appendChild(c) { c.parent = this; this.kids.push(c); return c; }
  removeChild(c) { this.kids = this.kids.filter((k) => k !== c); c.parent = null; return c; }
  get firstChild() { return this.kids[0] || null; }
  set textContent(v) { this.kids = []; this._text = String(v); }
  get textContent() { return this._text !== null && !this.kids.length ? this._text : this.kids.map((k) => (k.tag === '#text' ? k.text : k.textContent)).join(''); }
  closest(tag) { for (let n = this; n; n = n.parent) if (n.tag === tag) return n; return null; }
  all(f, out = []) { for (const k of this.kids) { if (k.tag !== '#text') { if (f(k)) out.push(k); k.all(f, out); } } return out; }
  querySelectorAll(sel) { const tags = sel.split(',').map((x) => x.trim()); return this.all((n) => tags.includes(n.tag)); }
  querySelector(sel) { const m = /^\[data-role="([^"]+)"\]$/.exec(sel); return m ? this.all((n) => n.attrs['data-role'] === m[1])[0] || null : null; }
}
function fakePage(over = {}) {
  const els = {};
  const doc = {
    getElementById: (id) => (els[id] = els[id] || new El('div')),
    createElement: (t) => new El(t), createTextNode: (text) => ({ tag: '#text', text: String(text), parent: null }),
    addEventListener(type, fn) { this.click = fn; }, activeElement: null,
  };
  const store = new Map(over.stored ? [['j41_dashboard_session', over.stored]] : []);
  const log = [];
  const timers = [];
  const win = {
    location: { hash: over.hash || '', pathname: '/' }, history: { replaceState(...a) { log.push(['replaceState', a]); } },
    sessionStorage: { getItem: (k) => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, v), removeItem: (k) => store.delete(k) },
    confirm: () => true, setInterval: () => 0, setTimeout: (fn, ms) => { timers.push([fn, ms]); },
    AbortController, TextDecoder, addEventListener: (type, fn) => { (win.listeners = win.listeners || {})[type] = fn; },
    fetch: over.fetch || (async () => ({ ok: true, status: 200, json: async () => ({ data: [] }) })),
  };
  const click = (el) => doc.click({ target: el });
  const btn = (el) => { const b = new El('button'); b.parent = el; b.attrs = {}; return b; };
  return { doc, win, els, store, log, timers, click, btn };
}
const jsonRes = (status, body) => ({ ok: status < 400, status, json: async () => body });
const tick = () => new Promise((r) => setImmediate(r));
const flushAll = async () => { for (let i = 0; i < 8; i += 1) await tick(); };

test('the page trades the fragment code for a token, clears the address first, keeps the token in sessionStorage, and sends it as a header with no credentials', async () => {
  const reqs = [];
  const pg = fakePage({
    hash: '#code=abcDEF_123-xyz', fetch: async (p, init) => {
      reqs.push([p, init]);
      if (p === '/v1/owner/session') return jsonRes(200, { token: 'f'.repeat(64) });
      return jsonRes(200, { data: [] });
    },
  });
  const c = app.boot(pg.doc, pg.win);
  await c.ready;
  assert.equal(pg.log[0][0], 'replaceState');
  assert.equal(pg.log[0][1][2], '/', 'the fragment is gone from the address');
  assert.equal(pg.store.get('j41_dashboard_session'), 'f'.repeat(64));
  const [, signIn] = reqs[0];
  assert.deepEqual(JSON.parse(signIn.body), { code: 'abcDEF_123-xyz' });
  assert.equal(signIn.headers.Authorization, undefined, 'the exchange sends no credential');
  const later = reqs.filter(([p]) => p !== '/v1/owner/session');
  assert.ok(later.length >= 1);
  for (const [p, init] of later) { assert.equal(init.headers.Authorization, `Session ${'f'.repeat(64)}`, p); assert.equal(init.credentials, 'omit', p); }
  c.stopEvents();
});

test('a "shown once" token stays on the page through a background refresh until it is dismissed', async () => {
  const pg = fakePage({
    stored: 'a'.repeat(64), fetch: async (p, init) => {
      if (p === '/v1/owner/harnesses' && init.method === 'POST') return jsonRes(200, { data: { id: 'h_1', token: 'j41h_SECRETTOKEN' } });
      if (p === '/v1/owner/events') return jsonRes(200, {});
      return jsonRes(200, { data: [] });
    },
  });
  const c = app.boot(pg.doc, pg.win);
  await c.ready;
  c.state.panel = 'harnesses';
  await c.load(false);
  // fill the add form and click Add
  const name = pg.els.root.all((n) => n.attrs['data-role'] === 'h-name')[0];
  name.value = 'my harness';
  const add = pg.els.root.all((n) => n.attrs['data-do'] === 'add-harness')[0];
  pg.click(add);
  await flushAll();
  assert.match(pg.els.secret.textContent, /j41h_SECRETTOKEN/);
  assert.match(pg.els.notice.textContent, /Done/);
  // background refreshes: the token and the notice stay, whatever the refresh finds
  await c.load(true);
  await c.load(true);
  assert.match(pg.els.secret.textContent, /j41h_SECRETTOKEN/, 'still shown after a background refresh');
  assert.match(pg.els.notice.textContent, /Done/, 'a background refresh does not clear the notice');
  // a failed background refresh does not clear it either
  pg.win.fetch = async () => { throw new Error('net'); };
  await c.load(true);
  assert.match(pg.els.secret.textContent, /j41h_SECRETTOKEN/);
  // dismiss clears it
  const dismiss = pg.els.secret.all((n) => n.attrs['data-do'] === 'dismiss-secret')[0];
  assert.ok(dismiss);
  pg.click(dismiss);
  assert.equal(pg.els.secret.textContent, '');
  c.stopEvents();
});

test('a background refresh never repaints a panel whose form holds typed values', async () => {
  const pg = fakePage({ stored: 'a'.repeat(64), fetch: async (p) => (p === '/v1/owner/events' ? jsonRes(200, {}) : jsonRes(200, { data: [{ id: 'h_1', name: 'n', aliases: [] }] })) });
  const c = app.boot(pg.doc, pg.win);
  await c.ready;
  c.state.panel = 'harnesses';
  await c.load(false);
  const before = pg.els.root.firstChild;
  const nameField = pg.els.root.all((n) => n.attrs['data-role'] === 'h-name')[0];
  await c.load(true);
  assert.notEqual(pg.els.root.firstChild, before, 'with nothing typed, a refresh repaints');
  const fresh = pg.els.root.all((n) => n.attrs['data-role'] === 'h-name')[0];
  fresh.value = 'half-typed';
  const kept = pg.els.root.firstChild;
  await c.load(true);
  assert.equal(pg.els.root.firstChild, kept, 'with typed text, the panel is left alone');
  assert.equal(pg.els.root.all((n) => n.attrs['data-role'] === 'h-name')[0].value, 'half-typed');
  c.stopEvents();
  void nameField;
});

test('a top-up amount is checked in the page: a non-number shows an error and sends nothing', async () => {
  for (const bad of ['', 'abc', '-1', '0', '0.0', '1e3', '1,5', '1.123456789', ' ', '0x10', 'NaN']) assert.equal(app.parseAmount(bad), null, JSON.stringify(bad));
  for (const good of ['1', '2.5', '0.00000001', ' 10 ', '123456789012']) assert.ok(app.parseAmount(good), good);
  const sent = [];
  const pg = fakePage({ stored: 'a'.repeat(64), fetch: async (p, init) => { sent.push([init.method, p]); return p === '/v1/owner/events' ? jsonRes(200, {}) : jsonRes(200, { data: [{ localId: 'c1', agentId: 'a', state: 'active', seller: 's', listing: 'l', mode: 'm' }] }); } });
  const c = app.boot(pg.doc, pg.win);
  await c.ready;
  c.state.panel = 'contracts';
  await c.load(false);
  const input = pg.els.root.all((n) => n.attrs['data-role'] === 'topup')[0];
  const button = pg.els.root.all((n) => n.attrs['data-do'] === 'topup')[0];
  input.value = 'twelve';
  const before = sent.length;
  pg.click(button);
  await flushAll();
  assert.equal(sent.slice(before).filter(([m]) => m === 'POST').length, 0, 'nothing was sent');
  assert.match(pg.els.notice.textContent, /number above zero/);
  assert.equal(pg.els.notice.className, 'notice err');
  input.value = '2.5';
  pg.click(button);
  await flushAll();
  assert.ok(sent.some(([m, p]) => m === 'POST' && p === '/v1/owner/contracts/c1/topup'));
  c.stopEvents();
});

test('sign-out calls DELETE /v1/owner/session, forgets the token and stops the stream', async () => {
  const sent = [];
  const pg = fakePage({ stored: 'a'.repeat(64), fetch: async (p, init) => { sent.push([init.method, p]); return p === '/v1/owner/events' ? jsonRes(200, {}) : jsonRes(200, { data: [] }); } });
  const c = app.boot(pg.doc, pg.win);
  await c.ready;
  const so = pg.els.nav.all((n) => n.attrs['data-do'] === 'signout')[0];
  assert.ok(so, 'a Sign out button');
  assert.equal(so.textContent, 'Sign out');
  pg.click(so);
  await flushAll();
  assert.ok(sent.some(([m, p]) => m === 'DELETE' && p === '/v1/owner/session'));
  assert.equal(pg.store.has('j41_dashboard_session'), false);
  assert.equal(c.state.stream, null);
  assert.match(pg.els.notice.textContent, /Signed out/);
});

test('parseSse reads whole frames across chunks, ignores comments, keeps the id', () => {
  let r = app.parseSse(': stream open\n\nid: 4\ndata: {"seq":4,"ty');
  assert.deepEqual(r.frames, []);
  r = app.parseSse(`${r.rest}pe":"a"}\n\nid: 5\ndata: {"seq":5}\n\n: keepalive\n\nid: 6\ndata: par`);
  assert.deepEqual(r.frames, [{ id: '4', data: '{"seq":4,"type":"a"}' }, { id: '5', data: '{"seq":5}' }]);
  assert.equal(r.rest, 'id: 6\ndata: par');
});

test('the live panel reads the stream with fetch and the session header, and reconnects with Last-Event-ID after a drop', async () => {
  const reqs = [];
  let n = 0;
  const enc = new TextEncoder();
  const body = (chunks) => ({ getReader() { let i = 0; return { read: async () => (i < chunks.length ? { done: false, value: enc.encode(chunks[i++]) } : { done: true }) }; } });
  const pg = fakePage({
    stored: 'b'.repeat(64), fetch: async (p, init) => {
      if (p !== '/v1/owner/events') return jsonRes(200, { data: [] });
      reqs.push(init);
      n += 1;
      return n === 1 ? { ok: true, status: 200, body: body([': stream open\n\nid: 7\ndata: {"seq":7,"type":"x.y"}\n\nid: 8\nda', 'ta: {"seq":8,"type":"z"}\n\n']) } : { ok: true, status: 200, body: body([]) };
    },
  });
  const c = app.boot(pg.doc, pg.win);
  await c.ready;
  await flushAll();
  assert.equal(reqs[0].headers.Authorization, `Session ${'b'.repeat(64)}`);
  assert.equal(reqs[0].headers['Last-Event-ID'], undefined);
  assert.deepEqual(c.state.events.map((e) => e.seq), [8, 7]);
  assert.equal(c.state.lastEventId, '8');
  assert.equal(pg.timers.length >= 1, true, 'a drop schedules a reconnect');
  pg.timers[0][0]();
  await flushAll();
  assert.equal(reqs[1].headers['Last-Event-ID'], '8');
  assert.equal(reqs[1].headers.Authorization, `Session ${'b'.repeat(64)}`);
  c.stopEvents();
  // a fresh sign-in restarts a stream that had stopped
  const before = reqs.length;
  c.startEvents();
  await flushAll();
  assert.ok(reqs.length > before);
  c.stopEvents();
});

// ── panels: the ceilings, the contract columns, the status labels ──

test('the spend answer carries today and this month against the ceilings, and the panel shows both', async () => {
  const { spendSummary } = require('../src/harness-owner');
  const T = new Date(2026, 11, 14, 10, 0, 0).getTime();
  const sum = spendSummary({
    approvals: { list: () => [{ id: 'q1', harnessId: 'h_1', ruleId: 'r1', attempts: ['L1'] }] }, fleet: { live: () => [] },
    history: () => ({ perJob: { 'contract:L1': [{ timestamp: T, amount: 1.5 }] }, global: [{ timestamp: T - 1000 }, { timestamp: T - 2000 }] }),
    limits: () => ({ maxSendsPerHour: 10 }), suspended: () => false, contractMaxSends: 100, now: () => T,
    dailyRules: () => [{ harnessId: 'h_1', ruleId: 'r1', dailyCap: '5', spentSats: '150000000' }, { harnessId: 'h_1', ruleId: 'r2', dailyCap: '2', spentSats: '300000000' }],
  });
  assert.deepEqual(sum.ceilings.daily, [
    { harnessId: 'h_1', ruleId: 'r1', cap: '5', spentToday: '1.5', left: '3.5' },
    { harnessId: 'h_1', ruleId: 'r2', cap: '2', spentToday: '3', left: '0' },
  ]);
  assert.equal(sum.ceilings.monthly, null, 'no monthly ceiling exists in the dispatcher');
  assert.deepEqual(sum.ceilings.hourly, { limit: 10, left: 8 });
  assert.equal(sum.today.total, '1.5');
  assert.equal(sum.month.total, '1.5');
  const text = textsOf(app.toDom(fakeDoc(), app.renderSpend(sum))).join(' | ');
  assert.match(text, /h_1 \/ r1/);
  assert.match(text, /Spent today/);
  assert.match(text, /Daily ceiling/);
  assert.match(text, /No monthly ceiling is set; spent this month: 1\.5/);
  assert.match(text, /8 of 10/);
});

test('the front door wires the daily caps of live harnesses\' buy-list rules into the spend answer', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'harness-frontdoor.js'), 'utf8');
  assert.match(src, /dailyRules:[\s\S]{0,400}ruleSpend\.today\(h\.id/);
});

async function contractViews(records) {
  const { ownerRoutes } = require('../src/harness-owner');
  const routes = ownerRoutes({
    registry: {}, buylists: {}, approvals: { forContract: () => null }, fleet: { listContracts: () => records }, autoTopUp: { status: () => null }, ruleSpend: {}, spend: () => ({}),
    sellerRuntimes: () => new Map([['a1', { store: { list: () => records.map((r) => ({ ...r, role: 'seller' })) } }]]), agentIds: () => [],
  });
  const get = (p) => routes.find((r) => r.method === 'GET' && r.path === p).handler({});
  return { buyer: (await get('/v1/owner/contracts')).body.data, seller: (await get('/v1/owner/seller/contracts')).body.data };
}

test('the contract views carry uptime, SovGuard, settlement and refund owed from the local record, and null where it holds none', async () => {
  const measure = { calls: 10, errors: 1, timeouts: 1, hist: new Array(20).fill(0).map((_, i) => (i === 3 ? 5 : i === 4 ? 3 : 0)) };
  const settled = {
    nonce: 'n1', role: 'buyer', agentId: 'a1', state: 'ended', endedAt: 1_800_000_000, settledAt: '2026-12-14T00:00:00.000Z', refundOwed: '0.4', sovguard: true, step: 'done', outcome: 'active',
    seller: 's', listing: 'l', mode: 'pass', budget: '5', ledger: { balance: '1', deposits: '2', measure },
    topups: [{ amount: '1.5', owed: true, txid: 't1' }, { amount: '2', owed: false }, { amount: '0.25', owed: true }],
  };
  const settling = { ...settled, nonce: 'n2', settledAt: undefined }; // a stray refundOwed with no settledAt is not shown
  const bare = { nonce: 'n3', role: 'buyer', agentId: 'a1', state: 'active', step: 'done', outcome: 'active', seller: 's', listing: 'l', mode: 'pass', budget: '5' };
  const never = { nonce: 'n4', role: 'buyer', agentId: 'a1', state: 'expired_unpaid', seller: 's', listing: 'l', mode: 'pass', budget: '5' };
  const { buyer, seller } = await contractViews([settled, settling, bare, never]);
  const [f, g, b, n] = buyer;
  assert.equal(f.sovguard, true);
  assert.deepEqual(f.settlement, { status: 'settled', at: '2026-12-14T00:00:00.000Z' });
  assert.deepEqual(f.refundOwed, { atSettlement: '0.4', lateTopUps: { amount: '1.75', count: 2 } });
  assert.equal(f.uptime.calls, 10);
  assert.equal(f.uptime.okPct, 80);
  // ended with no settledAt is settling, and the refund at settlement is not yet known
  assert.deepEqual(g.settlement, { status: 'settling', at: null });
  assert.deepEqual(g.refundOwed, { atSettlement: null, lateTopUps: { amount: '1.75', count: 2 } });
  assert.equal(b.sovguard, null, 'not held');
  assert.deepEqual(b.settlement, { status: 'active', at: null });
  assert.deepEqual(b.refundOwed, { atSettlement: null, lateTopUps: { amount: '0', count: 0 } });
  assert.equal(b.uptime, null, 'no call measured');
  assert.equal(n.settlement, null, 'a contract that never ran has no settlement');
  // seller: its record's refund when settled, nothing before
  assert.deepEqual(seller[0].settlement, { status: 'settled', at: '2026-12-14T00:00:00.000Z' });
  assert.deepEqual(seller[0].refundOwed, { atSettlement: '0.4', lateTopUps: null });
  assert.deepEqual(seller[1].settlement, { status: 'settling', at: null });
  assert.deepEqual(seller[1].refundOwed, { atSettlement: null, lateTopUps: null });
  assert.equal(seller[0].uptime, null);
  assert.equal(seller[0].sovguard, true);
  // a seller record settled before settledAt was kept
  const old = await contractViews([{ nonce: 'o1', role: 'buyer', state: 'ended', settled: true }]);
  assert.deepEqual(old.seller[0].settlement, { status: 'settled', at: null });
  // the columns, from those views
  const col = (c) => [app.show.uptime(c.uptime), app.show.sovguard(c.sovguard), app.show.settlement(c.settlement), app.show.refundOwed(c.refundOwed)];
  assert.match(col(f)[0], /^80% of 10 calls answered/);
  assert.deepEqual(col(f).slice(1), ['required', 'settled 2026-12-14T00:00:00.000Z', '0.4 owed at settlement; late top-ups 1.75 (2)']);
  assert.deepEqual(col(g).slice(2), ['settling', 'not reported until settlement; late top-ups 1.75 (2)']);
  assert.deepEqual(col(b), ['not reported', 'not reported', 'active', 'not reported until settlement']);
  assert.deepEqual(col({ settlement: { status: 'settled', at: 'x' }, refundOwed: { atSettlement: '0', lateTopUps: null } }).slice(2), ['settled x', 'none at settlement']);
  assert.deepEqual(col({}), ['not reported', 'not reported', 'not reported', 'not reported']);
  const text = textsOf(app.toDom(fakeDoc(), app.renderContracts(buyer, seller, []))).join(' | ');
  assert.match(text, /required/);
  assert.match(text, /settling/);
  assert.match(text, /0\.4 owed at settlement/);
  assert.match(text, /not reported/);
  assert.doesNotMatch(text, /undefined|\[object/);
});

test('the buyer engine keeps settledAt and refundOwed once, even though the state is already ended', async () => {
  const { activeWorld } = require('./helpers/buyer-world');
  const t = await activeWorld();
  await t.junctionEnds(t.id);
  const rec = () => t.store.get(t.localId);
  assert.equal(rec().state, 'ended');
  assert.equal(rec().settledAt, undefined, 'ended is settling');
  // Junction41 settles: its record gains settledAt and refundOwed, the state stays ended
  t.w.records.set(t.id, { ...t.w.records.get(t.id), settledAt: '2026-12-14T00:00:00.000Z', refundOwed: '0.7' });
  await t.engine.onContractEvent('contract.settled', t.id);
  assert.equal(rec().settledAt, '2026-12-14T00:00:00.000Z');
  assert.equal(rec().refundOwed, '0.7');
  // a second observation, even with other numbers, changes nothing
  t.w.records.set(t.id, { ...t.w.records.get(t.id), settledAt: '2027-01-01T00:00:00.000Z', refundOwed: '9' });
  await t.engine.onContractEvent('contract.settled', t.id);
  assert.equal(rec().settledAt, '2026-12-14T00:00:00.000Z');
  assert.equal(rec().refundOwed, '0.7');
});

test('the seller engine keeps settledAt and refundOwed where it marks a contract settled', async () => {
  const { world } = require('./helpers/seller-world');
  const w = await world();
  const a = await w.request();
  await w.engine.onContractRequested(a.record.id);
  w.records.set(a.record.id, { ...a.record, state: 'ended', credited: [] });
  await w.engine.onContractEvent('contract.ended', a.record.id);
  assert.equal(w.store.get(a.nonce).settledAt, undefined);
  w.records.set(a.record.id, { ...w.records.get(a.record.id), settledAt: '2026-12-14T00:00:00.000Z', refundOwed: '1.25' });
  await w.engine.onContractEvent('contract.settled', a.record.id);
  assert.equal(w.store.get(a.nonce).settled, true);
  assert.equal(w.store.get(a.nonce).settledAt, '2026-12-14T00:00:00.000Z');
  assert.equal(w.store.get(a.nonce).refundOwed, '1.25');
  w.records.set(a.record.id, { ...w.records.get(a.record.id), settledAt: '2030-01-01T00:00:00.000Z', refundOwed: '9' });
  await w.engine.onContractEvent('contract.settled', a.record.id);
  assert.equal(w.store.get(a.nonce).settledAt, '2026-12-14T00:00:00.000Z', 'once');
});

test('a stream that sends more than the buffer cap with no blank line is cut off and reconnects with Last-Event-ID; normal frames still parse', async () => {
  const reqs = [];
  const cancelled = [];
  let n = 0;
  const enc = new TextEncoder();
  const body = (chunks, tag) => ({ getReader() { let i = 0; return { read: async () => (i < chunks.length ? { done: false, value: enc.encode(chunks[i++]) } : { done: true }), cancel: async () => { cancelled.push(tag); } }; } });
  const big = 'x'.repeat(app.STREAM_BUFFER_MAX);
  const pg = fakePage({
    stored: 'c'.repeat(64), fetch: async (p, init) => {
      if (p !== '/v1/owner/events') return jsonRes(200, { data: [] });
      reqs.push(init);
      n += 1;
      if (n === 1) return { ok: true, status: 200, body: body(['id: 3\ndata: {"seq":3,"type":"a"}\n\n', 'data: ', big, 'more-no-blank-line'], 'first') };
      return { ok: true, status: 200, body: body(['id: 4\ndata: {"seq":4,"type":"b"}\n\n'], 'second') };
    },
  });
  const c = app.boot(pg.doc, pg.win);
  await c.ready;
  await flushAll();
  assert.deepEqual(cancelled, ['first'], 'the oversized stream was cut off');
  assert.deepEqual(c.state.events.map((e) => e.seq), [3], 'the frame before it parsed');
  assert.equal(pg.timers.length, 1, 'a reconnect is scheduled');
  pg.timers[0][0]();
  await flushAll();
  assert.equal(reqs[1].headers['Last-Event-ID'], '3');
  assert.deepEqual(c.state.events.map((e) => e.seq), [4, 3], 'frames after the reconnect parse');
  // exactly at the cap is allowed
  assert.equal(app.STREAM_BUFFER_MAX, 1024 * 1024);
  c.stopEvents();
});

test('an event stream sends nothing once its session is signed out or expired: checked per frame', async () => {
  const s = await boot();
  try {
    const a = await login(s);
    const st = await openStream(s.port, a.h);
    await settle();
    s.bus.emit('x.one', {});
    await settle();
    assert.match(st.text, /x\.one/);
    s.clock.t += 31 * 60 * 1000; // idle past 30 minutes: the next frame finds it dead
    const before = st.text;
    s.bus.emit('x.two', {});
    await settle();
    assert.equal(st.text, before, 'no frame after expiry');
    assert.equal(st.closed, true);
    // sign-out
    const b = await login(s);
    const st2 = await openStream(s.port, b.h);
    await settle();
    await call(s.port, { method: 'DELETE', p: '/v1/owner/session', headers: { ...b.h, ...origin(s.port) } });
    const before2 = st2.text;
    s.bus.emit('x.three', {});
    await settle();
    assert.equal(st2.text, before2);
    assert.equal(st2.closed, true);
    // the owner token's stream is unaffected
    const st3 = await openStream(s.port, bearer(s.token));
    await settle();
    s.bus.emit('x.four', {});
    await settle();
    assert.match(st3.text, /x\.four/);
    st3.res.destroy();
  } finally { s.close(); }
});

test('the status panel labels the real /v1/status keys: no raw key reaches the page', () => {
  const { buildStatus } = require('../src/control');
  const state = { agents: [{ id: 'a1' }, { id: 'a2' }], available: [{ id: 'a1' }], active: new Map([['j', { agentId: 'a2' }]]), queue: [], seen: new Map(), capabilities: new Map(), _agentErrors: new Map(), _containerCrashes: new Map() };
  const real = buildStatus(state, Date.now() - 90_000);
  const dom = app.toDom(fakeDoc(), app.renderJobs({ active: [], queue: 0 }, real));
  const text = textsOf(dom);
  for (const k of Object.keys(real)) assert.ok(!text.includes(k), `raw key ${k} is a cell of its own`);
  const joined = text.join(' | ');
  assert.match(joined, /Sovagents/);
  assert.match(joined, /2 total, 1 available, 1 busy/);
  assert.doesNotMatch(joined, /\bagents\b|uptimeMs/);
  // an unknown key is not shown at all
  assert.deepEqual(app.statusLines({ zzz: 1, uptime: '3m' }), [['Uptime', '3m']]);
});

// ── final fix pass: panels built from the real server shapes ──

/** A real approvals instance, with a purchase request and a pause case queued: entry() and pauseEntry() are the server's own. */
async function realQueue({ canary = false } = {}) {
  const { createApprovals } = require('../src/harness-approvals');
  const { createBuyLists, createRuleSpend } = require('../src/harness-buylist');
  const { TERMS } = require('./helpers/buyer-world');
  const { SELLER: SELL, TERMS_HASH } = require('./helpers/seller-world');
  const dir = fs.mkdtempSync(path.join(TEST_HOME, 'ap-'));
  const LOCAL = 'ab'.repeat(32);
  const buyer = {
    contracts: [{ nonce: LOCAL, id: 'c-1', seller: SELL, role: 'buyer' }], requestContract: (o) => ({ localId: o.localId }), whenDone: () => new Promise(() => {}),
    pauseResolution: async () => ({ ok: true }), listContracts() { return this.contracts; },
  };
  const svc = { id: 'svc-model-1', name: 'Model One', verusId: SELL, serviceType: 'api-endpoint', sovguard: false, termsHash: TERMS_HASH, contractTerms: TERMS, currency: 'VRSCTEST', sellerAuthenticity: { tier: 'established', score: 81 }, publicRating: { average: 4.5, reviewCount: 12 } };
  const client = { getService: async () => svc, getSellerRecord: async (s) => ({ seller: s, contracts: 9, endedEarly: 2, notServedReports: 1 }) };
  const ap = createApprovals({ dir, buyer, client, buylists: createBuyLists({ dir }), ruleSpend: createRuleSpend({ dir }), emit() {}, now: () => Date.UTC(2026, 11, 14, 10), harnessName: (id) => `name-${id}`, log() {} });
  await ap.submit('h1', { kind: 'model', seller: SELL, listingId: 'svc-model-1', mode: 'metered_term', term: 30, budget: '5', purpose: 'summarise the logs' });
  await ap.onEvent('contract.paused', { localId: LOCAL, contractId: 'c-1', state: 'paused', reason: canary ? 'canary' : 'contradiction', ...(canary ? {} : { buyerUnits: 10, sellerUnits: 12 }) });
  return { queue: ap.queue(), SELL };
}
const allText = (node) => textsOf(app.toDom(fakeDoc(), node)).join(' | ');
const buttonsOf = (node, what) => { const out = []; walk(app.toDom(fakeDoc(), node), (n) => { if (n.attrs && n.attrs['data-do'] === what) out.push(n.attrs); }); return out; };

test('the Approvals panel shows what the owner decides on, from the real approvals entry shape', async () => {
  const { queue, SELL } = await realQueue();
  const purchase = queue.find((e) => e.type === 'purchase');
  const text = allText(app.renderApprovals([purchase]));
  for (const want of ['name-h1', 'model', 'metered_term', '30', 'Model One', 'svc-model-1', SELL, 'budget 5', '0.00105', 'VRSCTEST', 'no_rule']) assert.ok(text.includes(want), `shows ${want}\n${text}`);
  assert.match(text, /today 0.*this request 0\.00105.*after 0\.00105/i, 'spend today / this request / after');
  assert.match(text, /budget 5 VRSCTEST; first payment 0\.00105 VRSCTEST/);
  assert.match(text, /SovGuard not required/i);
  assert.match(text, /written by the harness: summarise the logs/i, 'the purpose is labelled');
  assert.match(text, /established/);
  assert.doesNotMatch(text, /undefined|\[object|(^| )-( |$).*-.*-.*-/);
  // terms changed is shown when the entry says so
  const changed = { ...purchase, queueReason: 'terms_changed', termsChanged: { from: 'aa', to: 'bb' } };
  assert.match(allText(app.renderApprovals([changed])), /terms changed/i);
  assert.doesNotMatch(allText(app.renderApprovals([purchase])), /terms changed/i);
  // the decision buttons carry the request id
  assert.equal(buttonsOf(app.renderApprovals([purchase]), 'approve')[0]['data-id'], purchase.id);
});

test('a pause entry shows reason, seller, counts and only the choices the server offers', async () => {
  const both = await realQueue();
  const pause = both.queue.find((e) => e.type === 'pause');
  assert.deepEqual(pause.choices, ['resume', 'resume_checkpoint', 'end', 'dispute']);
  const text = allText(app.renderApprovals([pause]));
  assert.match(text, /contradiction/);
  assert.ok(text.includes(`seller ${both.SELL} |`), 'the seller id, from the entry\'s seller object');
  assert.match(text, /your count 10.*seller's count 12/i);
  assert.match(text, /ended early 2/i);
  assert.deepEqual(buttonsOf(app.renderApprovals([pause]), 'resolve').map((b) => b['data-choice']), pause.choices);
  const canary = (await realQueue({ canary: true })).queue.find((e) => e.type === 'pause');
  assert.deepEqual(buttonsOf(app.renderApprovals([canary]), 'resolve').map((b) => b['data-choice']), ['resume', 'resume_checkpoint', 'end'], 'no dispute button for a canary pause');
  // with a dispute open the server offers withdraw: it is shown
  const open = { ...pause, choices: ['end', 'withdraw'], dispute: { id: 'd-1', state: 'open', how: null } };
  assert.deepEqual(buttonsOf(app.renderApprovals([open]), 'resolve').map((b) => b['data-choice']), ['end', 'withdraw']);
  assert.match(allText(app.renderApprovals([open])), /dispute d-1: open/i);
});

test('the Disputes panel shows what the seller engine\'s disputes() sends: id, both counts, the deadline and the time left', async () => {
  const { world } = require('./helpers/seller-world');
  const w = await world();
  const a = await w.request();
  await w.engine.onContractRequested(a.record.id);
  const deadline = '2026-12-14T12:30:00.000Z';
  w.store.update(a.nonce, (r) => { r.dispute = { disputeId: 'd-77', state: 'open', how: null, buyerUnits: 5, sellerUnits: 6, deadlineAt: deadline }; });
  const real = w.engine.disputes().map((d) => ({ agentId: 'a1', ...d }));
  assert.equal(real.length, 1);
  const now = Date.parse('2026-12-14T10:00:00.000Z');
  const text = allText(app.renderContracts([], [], real, { now }));
  for (const want of ['d-77', 'a1', real[0].contractId, deadline, '2h 30m left']) assert.ok(text.includes(want), `shows ${want}\n${text}`);
  assert.match(text, /buyer counts 5.*you count 6/i);
  assert.equal(buttonsOf(app.renderContracts([], [], real, { now }), 'answer-accept')[0]['data-id'], real[0].contractId);
  assert.match(allText(app.renderContracts([], [], [{ ...real[0], deadlineAt: '2026-12-14T09:00:00.000Z' }], { now })), /deadline passed/i);
  assert.match(allText(app.renderContracts([], [], [{ ...real[0], deadlineAt: null }], { now })), /no deadline/i);
});

test('the seller table shows the refund the seller owes, or "not reported until settlement"', async () => {
  const sold = [
    { localId: 's1', state: 'ended', listing: 'l', buyer: 'b', mode: 'm', refundOwed: { atSettlement: '1.25', lateTopUps: null }, settlement: { status: 'settled', at: 'x' } },
    { localId: 's2', state: 'active', listing: 'l', buyer: 'b', mode: 'm', refundOwed: { atSettlement: null, lateTopUps: null }, settlement: { status: 'active', at: null } },
  ];
  const text = allText(app.renderContracts([], sold, []));
  assert.match(text, /Refund you owe/);
  assert.match(text, /1\.25 owed at settlement/);
  assert.match(text, /not reported until settlement/);
});

test('Withdraw dispute is offered for a contract whose buyer view holds an open dispute, and not otherwise', async () => {
  const mk = (n, dispute) => ({ nonce: n, role: 'buyer', agentId: 'a1', state: 'paused', step: 'done', outcome: 'active', seller: 's', listing: 'l', mode: 'pass', budget: '5', ...(dispute ? { dispute } : {}) });
  const { buyer } = await contractViews([mk('d1', { id: 'dsp-1', state: 'open', how: null, checkedAt: 5 }), mk('d2', { id: 'dsp-2', state: 'found_buyer', how: 'proof', checkedAt: 5 }), mk('d3', null)]);
  assert.deepEqual(buyer[0].dispute, { id: 'dsp-1', state: 'open', how: null });
  assert.deepEqual(buyer[1].dispute, { id: 'dsp-2', state: 'found_buyer', how: 'proof' });
  assert.equal(buyer[2].dispute, null);
  const withdraw = (v) => buttonsOf(app.renderContracts(v, [], []), 'withdraw-dispute').map((b) => b['data-id']);
  assert.deepEqual(withdraw(buyer), ['d1']);
  assert.match(allText(app.renderContracts(buyer, [], [])), /dispute dsp-2: found_buyer/);
});

test('the Spend panel pages its two tables separately', () => {
  const spend = { today: { total: '1' }, month: { total: '2' }, ceilings: { daily: many((i) => ({ harnessId: 'h', ruleId: `r${i}`, cap: '1', spentToday: '0', left: '1' }), 300) },
    gate: { contracts: many((i) => ({ localId: `c${i}`, agentId: 'a', sendsLeft: 1, budgetLeft: '1' }), 300) } };
  const rowsBy = (limits) => { const d = app.toDom(fakeDoc(), app.renderSpend(spend, { limits })); const tables = []; walk(d, (n) => { if (n.tag === 'table') tables.push(tableRows(n) - 1); }); return tables; };
  assert.deepEqual(rowsBy({}).slice(1), [100, 100]);
  assert.deepEqual(rowsBy({ daily: 150, spend: 100 }).slice(1), [150, 100]);
  assert.deepEqual(rowsBy({ daily: 100, spend: 250 }).slice(1), [100, 250]);
  const more = []; walk(app.toDom(fakeDoc(), app.renderSpend(spend, {})), (n) => { if (n.attrs && n.attrs['data-more']) more.push(n.attrs['data-more']); });
  assert.deepEqual(more, ['daily', 'spend']);
});

test('a larger row limit shows more rows, and is itself bounded', () => {
  const rows = (limit) => tableRows(app.toDom(fakeDoc(), app.renderEvents(many(FIXTURES.events, 500), { limit })));
  assert.equal(rows(app.ROW_CAP), app.ROW_CAP + 1);
  assert.equal(rows(app.ROW_CAP * 2), app.ROW_CAP * 2 + 1);
  assert.equal(rows(10 ** 9), app.MAX_ROWS > 500 ? 501 : app.MAX_ROWS + 1);
  assert.equal(tableRows(app.toDom(fakeDoc(), app.renderEvents(many(FIXTURES.events, 5000), { limit: 10 ** 9 }))), app.MAX_ROWS + 1);
});

// ── sign in again after expiry or a restart ──

test('the code exchange is sent with no Authorization header, even when a dead token is stored, and replaces it', async () => {
  const reqs = [];
  const pg = fakePage({
    stored: 'd'.repeat(64), hash: '#code=freshCodeFreshCode1234', fetch: async (p, init) => {
      reqs.push([p, init]);
      if (p === '/v1/owner/session') return jsonRes(200, { token: 'e'.repeat(64) });
      return p === '/v1/owner/events' ? jsonRes(200, {}) : jsonRes(200, { data: [] });
    },
  });
  const c = app.boot(pg.doc, pg.win);
  await c.ready;
  const ex = reqs.find(([p]) => p === '/v1/owner/session');
  assert.equal(ex[1].headers.Authorization, undefined, 'no credential on the exchange');
  assert.equal(pg.store.get('j41_dashboard_session'), 'e'.repeat(64), 'the new token replaced the dead one');
  c.stopEvents();
});

test('a 401 on a request that carried the token clears the stored token and says signed out', async () => {
  const pg = fakePage({ stored: 'd'.repeat(64), fetch: async (p) => (p === '/v1/owner/events' ? jsonRes(401, { error: 'unauthorized' }) : jsonRes(401, { error: 'unauthorized' })) });
  const c = app.boot(pg.doc, pg.win);
  await c.ready;
  await flushAll();
  assert.equal(pg.store.has('j41_dashboard_session'), false, 'the dead token is gone');
  assert.match(pg.els.notice.textContent, /Signed out.*j41-dispatcher dashboard --web/);
  c.stopEvents();
});

test('a new #code= address pasted into the same tab signs in (hashchange)', async () => {
  const reqs = [];
  const pg = fakePage({
    stored: 'd'.repeat(64), fetch: async (p, init) => {
      reqs.push([p, init]);
      if (p === '/v1/owner/session') return jsonRes(200, { token: 'f'.repeat(64) });
      if (p === '/v1/owner/events') return jsonRes(200, {});
      return init.headers.Authorization === `Session ${'f'.repeat(64)}` ? jsonRes(200, { data: [] }) : jsonRes(401, { error: 'unauthorized' });
    },
  });
  const c = app.boot(pg.doc, pg.win);
  await c.ready;
  await flushAll();
  assert.equal(pg.store.has('j41_dashboard_session'), false, 'signed out first');
  assert.equal(typeof pg.win.listeners.hashchange, 'function', 'a hashchange handler is registered');
  pg.win.location.hash = '#code=brandNewCodeBrandNew99';
  await pg.win.listeners.hashchange();
  await flushAll();
  assert.equal(pg.store.get('j41_dashboard_session'), 'f'.repeat(64));
  assert.equal(pg.log.filter(([k]) => k === 'replaceState').length >= 1, true, 'the fragment is cleared');
  const ex = reqs.filter(([p]) => p === '/v1/owner/session').pop();
  assert.equal(ex[1].headers.Authorization, undefined);
  assert.ok(reqs.some(([p, init]) => p === '/v1/owner/approvals' && init.headers.Authorization === `Session ${'f'.repeat(64)}`), 'the panel loads with the new session');
  c.stopEvents();
});

test('background polls and the event stream are marked, so only an owner action extends the session', async () => {
  const seenHeaders = [];
  const pg = fakePage({ stored: 'a'.repeat(64), fetch: async (p, init) => { seenHeaders.push([p, init.method, init.headers['X-J41-Background']]); return p === '/v1/owner/events' ? jsonRes(200, {}) : jsonRes(200, { data: [] }); } });
  const c = app.boot(pg.doc, pg.win);
  await c.ready;
  await flushAll();
  const ev = seenHeaders.find(([p]) => p === '/v1/owner/events');
  assert.equal(ev[2], '1', 'the stream is a background request');
  const fg = seenHeaders.filter(([p]) => p === '/v1/owner/approvals').pop();
  assert.equal(fg[2], undefined, 'a panel the owner opened is not');
  seenHeaders.length = 0;
  await c.load(true);
  assert.equal(seenHeaders.find(([p]) => p === '/v1/owner/approvals')[2], '1', 'a background refresh is marked');
  c.stopEvents();
});

test('only background polls for 31 minutes sign the session out; an owner action at minute 20 keeps it', async () => {
  const s = await boot();
  const bgGet = (a) => call(s.port, { p: '/v1/status', headers: { ...a.h, 'X-J41-Background': '1' } });
  const fgGet = (a) => call(s.port, { p: '/v1/status', headers: a.h });
  try {
    const a = await login(s);
    // background polls at 10 and 20 minutes are fine; by 31 minutes the session is out
    const b = await login(s);
    const t0 = s.clock.t;
    s.clock.t = t0 + 10 * 60 * 1000; assert.equal((await bgGet(b)).status, 200);
    s.clock.t = t0 + 20 * 60 * 1000; assert.equal((await bgGet(b)).status, 200);
    s.clock.t = t0 + 31 * 60 * 1000; assert.equal((await bgGet(b)).status, 401, '31 minutes of polling only');
    const c = await login(s);
    const u0 = s.clock.t;
    s.clock.t = u0 + 10 * 60 * 1000; assert.equal((await bgGet(c)).status, 200);
    s.clock.t = u0 + 20 * 60 * 1000; assert.equal((await fgGet(c)).status, 200, 'the owner acts at minute 20');
    s.clock.t = u0 + 31 * 60 * 1000; assert.equal((await bgGet(c)).status, 200, 'still in at minute 31');
    // the stream is the same: opening it in the background does not extend
    const d = await login(s);
    const v0 = s.clock.t;
    s.clock.t = v0 + 29 * 60 * 1000;
    const st = await openStream(s.port, { ...d.h, 'X-J41-Background': '1' });
    assert.equal(st.status, 200);
    st.res.destroy();
    s.clock.t = v0 + 31 * 60 * 1000;
    assert.equal((await fgGet(d)).status, 401, 'a background stream open did not extend it');
  } finally { s.close(); }
});

// ── the CLI ──
test('dashboard --web mints a code, prints the address, and opens a 0600 page file: the code is in no process argument', async () => {
  const { runWebDashboard, openInBrowser } = require('../src/dashboard-session');
  const s = await boot();
  const lines = [];
  const dir = fs.mkdtempSync(path.join(TEST_HOME, 'launch-'));
  const argvs = [];
  let timer = null;
  let fileDuring = null;
  try {
    const opened = [];
    const run = runWebDashboard({
      port: s.port, controlCall: require('../src/control-client').controlCall, io: { log: (l) => lines.push(l) }, dir,
      open: (target) => { opened.push(target); argvs.push([target]); fileDuring = { mode: fs.statSync(target).mode & 0o777, body: fs.readFileSync(target, 'utf8') }; },
      setTimer: (fn, ms) => { timer = { fn, ms }; return 1; },
    });
    for (let i = 0; i < 200 && !timer; i += 1) await new Promise((r) => setTimeout(r, 10));
    const url = lines.find((l) => l.startsWith('http://'));
    assert.match(url, new RegExp(`^http://127\\.0\\.0\\.1:${s.port}/#code=[A-Za-z0-9_-]{20,}$`));
    const code = url.split('#code=')[1];
    assert.equal(opened.length, 1);
    assert.ok(opened[0].startsWith(dir), 'the opened target is a file in the dispatcher dir');
    assert.ok(!argvs.flat().join(' ').includes(code), 'the code is in no argument handed to the launcher');
    assert.equal(fileDuring.mode, 0o600);
    assert.match(fileDuring.body, new RegExp(`<meta http-equiv="refresh" content="0;url=${url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}">`));
    assert.doesNotMatch(fileDuring.body, /<script/i);
    assert.match(path.basename(opened[0]), /^dashboard-open-[0-9a-f]{16}\.html$/);
    assert.equal(timer.ms, 60_000);
    // B5: the by-hand address is printed (again, with why) BEFORE the wait starts, not only when something failed
    const waitAt = lines.findIndex((l) => /Waiting/.test(l));
    const hintAt = lines.findIndex((l) => /snap|flatpak/i.test(l));
    const fallbackAt = hintAt >= 0 && lines[hintAt + 1] === url ? hintAt : -1;
    assert.ok(fallbackAt >= 0 && fallbackAt < waitAt, `fallback address line before the wait: ${JSON.stringify(lines)}`);
    assert.ok(fs.existsSync(opened[0]), 'still there before its timer');
    timer.fn();
    await run;
    assert.equal(fs.existsSync(opened[0]), false, 'removed after its timer');
    // the printed code is a real, working, single-use code
    assert.equal((await call(s.port, { method: 'POST', p: '/v1/owner/session', headers: origin(s.port), body: { code } })).status, 200);
    assert.equal((await call(s.port, { method: 'POST', p: '/v1/owner/session', headers: origin(s.port), body: { code } })).status, 401);
    // --no-open prints only: no file, no launcher
    const before = fs.readdirSync(dir).length;
    let called = false;
    await runWebDashboard({ port: s.port, controlCall: require('../src/control-client').controlCall, open: () => { called = true; }, io: { log() {} }, noOpen: true, dir });
    assert.equal(called, false);
    assert.equal(fs.readdirSync(dir).length, before);
    // the real launcher hands the file path, never the address, to the process it spawns
    const cp = require('child_process');
    const spawned = [];
    const orig = cp.spawn;
    cp.spawn = (cmd, args) => { spawned.push([cmd, ...args]); return { on() {}, unref() {} }; };
    try { openInBrowser('/tmp/x/dashboard-open-0123456789abcdef.html'); } finally { cp.spawn = orig; }
    assert.ok(spawned[0].includes('/tmp/x/dashboard-open-0123456789abcdef.html'));
    assert.ok(!spawned[0].some((a) => /code=|127\.0\.0\.1/.test(a)));
  } finally { s.close(); }
  // the terminal dashboard stays the default
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8'), /if \(options\.web\) \{[\s\S]{0,700}\}\s*require\('\.\/dashboard\.js'\)\.main\(\{ sealedBuyerFor \}\)/);
});

test('2B Task 5: the contract views and tables name a data contract\'s dataset; a model contract shows none', async () => {
  const mk = (n, kind, datasetId) => ({ nonce: n, role: 'buyer', agentId: 'a1', state: 'active', step: 'done', outcome: 'active', seller: 's', listing: 'svc-data', mode: 'pass', budget: '5', kind, datasetId });
  const { buyer, seller } = await contractViews([mk('d1', 'data', 'orchard'), mk('m1', 'model', null), { ...mk('o1', undefined, undefined) }]);
  assert.deepEqual(buyer.map((c) => [c.kind, c.datasetId]), [['data', 'orchard'], ['model', null], ['model', null]], 'a record from before 2B is a model contract');
  assert.deepEqual(seller.map((c) => [c.kind, c.datasetId]), [['data', 'orchard'], ['model', null], ['model', null]]);
  const text = allText(app.renderContracts(buyer, seller, []));
  assert.match(text, /svc-data, dataset orchard/);
  assert.equal(text.match(/dataset orchard/g).length, 2, 'once in each table');
  assert.equal((text.match(/dataset/g) || []).length, 2, 'and no dataset shown for a model contract');
});

test('2B Task 5: the Approvals panel names the dataset a data request asks for', async () => {
  const { queue } = await realQueue();
  const purchase = queue.find((e) => e.type === 'purchase');
  const data = { ...purchase, asked: { ...purchase.asked, kind: 'data', datasetId: 'orchard' } };
  assert.match(allText(app.renderApprovals([data])), /asks for data on dataset orchard:/);
  assert.doesNotMatch(allText(app.renderApprovals([purchase])), /dataset/);
});
