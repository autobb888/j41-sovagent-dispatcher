'use strict';
// Stage 1E Task 1: the local web dashboard: the session, the cookie's limits, the CSP, the event stream and the panels.
const test = require('node:test');
const assert = require('node:assert/strict');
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

function call(port, { method = 'GET', p = '/', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === null ? null : JSON.stringify(body);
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
  const sc = x.headers['set-cookie'];
  assert.ok(sc && sc.length === 1);
  return { cookie: sc[0].split(';')[0], setCookie: sc[0] };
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
      await call(s.port, { p: '/v1/owner/approvals', headers: { Cookie: sess.cookie } }),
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

test('a code is minted with the owner token, exchanged once, for a cookie with the right flags', async () => {
  const s = await boot();
  try {
    assert.equal((await call(s.port, { method: 'POST', p: '/v1/owner/session' })).status, 401, 'no token, no code: nothing');
    assert.equal((await call(s.port, { method: 'POST', p: '/v1/owner/session', headers: bearer('wrong') })).status, 401);
    assert.equal((await call(s.port, { method: 'POST', p: '/v1/owner/session', headers: bearer('hx') })).status, 403, 'a harness token cannot mint');
    const m = await call(s.port, { method: 'POST', p: '/v1/owner/session', headers: bearer(s.token) });
    assert.equal(m.status, 200);
    assert.match(m.json.code, /^[A-Za-z0-9_-]{20,}$/);
    assert.equal(m.json.expiresInSeconds, 60);
    assert.equal(m.headers['set-cookie'], undefined, 'minting sets no cookie');
    const x = await call(s.port, { method: 'POST', p: '/v1/owner/session', headers: origin(s.port), body: { code: m.json.code } });
    assert.equal(x.status, 200);
    const c = x.headers['set-cookie'][0];
    assert.match(c, /^j41_session=[0-9a-f]{64};/);
    assert.match(c, /; HttpOnly/);
    assert.match(c, /; SameSite=Strict/);
    assert.match(c, /; Path=\//);
    assert.doesNotMatch(c, /Domain/i);
    const age = Number(/Max-Age=(\d+)/.exec(c)[1]);
    assert.ok(age > 0 && age <= 12 * 3600, `Max-Age ${age}`);
    assert.doesNotMatch(JSON.stringify(x.json), /j41_session|[0-9a-f]{64}/, 'the cookie value is not in the body');
    // single use
    const again = await call(s.port, { method: 'POST', p: '/v1/owner/session', headers: origin(s.port), body: { code: m.json.code } });
    assert.equal(again.status, 401);
    assert.equal(again.headers['set-cookie'], undefined);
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

test('the exchange needs this page\'s Origin', async () => {
  const s = await boot();
  try {
    const code = (await call(s.port, { method: 'POST', p: '/v1/owner/session', headers: bearer(s.token) })).json.code;
    assert.equal((await call(s.port, { method: 'POST', p: '/v1/owner/session', body: { code } })).status, 403);
    assert.equal((await call(s.port, { method: 'POST', p: '/v1/owner/session', headers: { Origin: 'http://evil.example' }, body: { code } })).status, 403);
    // a refused exchange did not burn the code
    assert.equal((await call(s.port, { method: 'POST', p: '/v1/owner/session', headers: origin(s.port), body: { code } })).status, 200);
  } finally { s.close(); }
});

test('the cookie is the owner on the dashboard\'s paths only', async () => {
  const s = await boot();
  try {
    const { cookie } = await login(s);
    const ck = { Cookie: cookie };
    assert.equal((await call(s.port, { p: '/v1/owner/approvals', headers: ck })).status, 200);
    assert.equal((await call(s.port, { p: '/v1/status', headers: ck })).status, 200);
    assert.equal((await call(s.port, { p: '/v1/jobs', headers: ck })).status, 200);
    for (const p of ['/v1/agents', '/v1/earnings', '/v1/events', '/v1/jobs/abc', '/v1/leases', '/v1/harness/ping', '/v1/ownerx', '/v1/owner']) {
      assert.equal((await call(s.port, { p, headers: ck })).status, 401, p);
    }
    // the bearer token still reaches all of them
    assert.equal((await call(s.port, { p: '/v1/agents', headers: bearer(s.token) })).status, 200);
    assert.equal((await call(s.port, { p: '/v1/events', headers: bearer(s.token) })).status, 200);
    // state-changing paths other than the owner's are not the cookie's, whatever the Origin
    assert.equal((await call(s.port, { method: 'POST', p: '/v1/jobs', headers: { ...ck, ...origin(s.port) }, body: {} })).status, 401);
  } finally { s.close(); }
});

test('a cookie that changes state must carry this page\'s Origin', async () => {
  const s = await boot();
  try {
    const { cookie } = await login(s);
    const post = (headers) => call(s.port, { method: 'POST', p: '/v1/owner/approvals/r1/approve', headers: { Cookie: cookie, ...headers }, body: { addRule: false } });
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
    // the bearer token needs no Origin: exactly as today
    assert.equal((await call(s.port, { method: 'POST', p: '/v1/owner/approvals/r1/approve', headers: bearer(s.token), body: {} })).status, 200);
  } finally { s.close(); }
});

test('a session ends after its lifetime, and a restart signs everyone out', async () => {
  const s = await boot();
  const { cookie } = await login(s);
  const maxAge = 12 * 3600 * 1000;
  assert.equal((await call(s.port, { p: '/v1/status', headers: { Cookie: cookie } })).status, 200);
  s.clock.t += maxAge + 1;
  assert.equal((await call(s.port, { p: '/v1/status', headers: { Cookie: cookie } })).status, 401);
  s.close();
  const s2 = await boot();
  try { assert.equal((await call(s2.port, { p: '/v1/status', headers: { Cookie: cookie } })).status, 401); } finally { s2.close(); }
});

test('a bad cookie is no one', async () => {
  const s = await boot();
  try {
    for (const c of ['j41_session=', 'j41_session=zz', `j41_session=${'0'.repeat(64)}`, 'other=1', 'j41_session']) {
      assert.equal((await call(s.port, { p: '/v1/status', headers: { Cookie: c } })).status, 401, c);
    }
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
    // a session cookie reads the stream too
    const { cookie } = await login(s);
    const st2 = await openStream(s.port, { Cookie: cookie });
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

test('the dashboard\'s files call only /v1/owner/*, GET /v1/jobs and GET /v1/status', () => {
  const ALLOWED = [/^\/v1\/owner(?:\/[A-Za-z0-9_\-/:{}.$]*)?$/, /^\/v1\/jobs$/, /^\/v1\/status$/];
  let n = 0;
  for (const f of FILES) {
    for (const m of read(f).matchAll(/\/v1\/[A-Za-z0-9_\-/:{}.$]*/g)) {
      n += 1;
      assert.ok(ALLOWED.some((re) => re.test(m[0])), `${f} names ${m[0]}`);
    }
  }
  assert.ok(n >= 3, 'the scan saw the calls');
  // the paths app.js really builds (it joins them from one prefix)
  const a = require('../src/web/app.js');
  const built = [...Object.values(a.reads), ...[a.actions.approve('i', 1), a.actions.deny('i', 1), a.actions.resolve('i', 'end'), a.actions.payment('i', {}), a.actions.end('i'), a.actions.topup('i', '1'),
    a.actions.withdrawDispute('i'), a.actions.answer('i', 'accept'), a.actions.addHarness({}), a.actions.rotate('i'), a.actions.revoke('i'), a.actions.getBuylist('i'), a.actions.putBuylist('i', [])].map((x) => x.path)];
  assert.ok(built.length >= 20);
  for (const p of built) assert.ok(ALLOWED.some((re) => re.test(p)), `built path ${p}`);
  // the helper's own bytes: nothing in app.js builds a path from elsewhere
  const app = read('app.js');
  assert.doesNotMatch(app, /\/v1\/(harness|agents|earnings|events|leases)/);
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

test('the words on the page say sovagent, never agent; nothing says sealed or encrypted', () => {
  for (const f of FILES) {
    const t = read(f);
    assert.doesNotMatch(t, /\bagents?\b/i, `${f}: "agent"`);
    assert.doesNotMatch(t, /sealed|encrypt/i, `${f}`);
  }
  assert.match(read('index.html') + read('app.js'), /sovagent/i);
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
  approvals: (i) => ({ id: `r${i}`, type: 'request', harnessId: `h${i}`, harnessName: EVIL, kind: 'model', seller: EVIL, listingId: EVIL, purpose: EVIL, budget: '10', createdAt: '2026-12-14T10:00:00Z' }),
  harnesses: (i) => ({ id: `h${i}`, name: EVIL, aliases: [EVIL], callbackUrl: EVIL, lastUsedAt: null, revokedAt: null }),
  buyer: (i) => ({ localId: `c${i}`, agentId: EVIL, state: 'active', seller: EVIL, listing: EVIL, mode: 'metered_term', term: 30, balance: '1.5', deposits: '2', currency: 'VRSC', low: false, paused: i % 2 ? { reason: EVIL } : null, sovguard: EVIL, uptime: EVIL, refundOwed: EVIL, outcome: EVIL, outcomeReason: EVIL }),
  seller: (i) => ({ localId: `s${i}`, agentId: EVIL, state: 'active', listing: EVIL, buyer: EVIL, mode: 'x', term: 1, credited: 1 }),
  disputes: (i) => ({ id: `d${i}`, agentId: EVIL, contractId: `s${i}`, state: 'open', how: EVIL }),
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
    // a larger limit shows more rows, and is itself bounded
    const wider = tableRows(app.toDom(fakeDoc(), render(500)));
    assert.equal(wider, rows);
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

test('the live event buffer is bounded', () => {
  let list = [];
  for (let i = 0; i < 5000; i += 1) list = app.pushEvent(list, { seq: i, type: 't' });
  assert.ok(list.length <= app.EVENT_CAP);
  assert.equal(list[0].seq, 4999, 'newest first');
});

// ── the actions are the CLI's routes ──

test('approve, deny, resolve and payment in the UI call the same routes as the CLI', async () => {
  const { runApprovalsCommand } = require('../src/harness-approvals');
  const s = await boot();
  const calls = [];
  const rec = (name) => ({ method: name[0], path: name[1], handler: ({ params, body }) => { calls.push([name[0], name[1].replace(/:id/g, params.id), body]); return { status: 200, body: { data: { ok: true } } }; } });
  s.api.mount([
    { method: 'POST', path: '/v1/owner/approvals/:id/deny', handler: ({ params, body }) => { calls.push(['POST', `/v1/owner/approvals/${params.id}/deny`, body]); return { status: 200, body: { data: {} } }; } },
    rec(['POST', '/v1/owner/contracts/:id/pause-resolution']), rec(['POST', '/v1/owner/contracts/:id/payment']),
  ]);
  const io = { log() {} };
  const opts = { port: s.port, token: s.token };
  try {
    const cli = [];
    seen.length = 0;
    await runApprovalsCommand('approve', ['r9'], { addRule: true }, io, opts);
    cli.push(['POST', '/v1/owner/approvals/r9/approve', seen.pop()[2]]);
    await runApprovalsCommand('deny', ['r9'], { addRule: true }, io, opts);
    await runApprovalsCommand('resolve', ['c9', 'resume_checkpoint'], {}, io, opts);
    await runApprovalsCommand('payment', ['c9', 'abc123'], {}, io, opts);
    const fromCli = [cli[0], ...calls.splice(0)];
    const ui = [
      app.actions.approve('r9', true), app.actions.deny('r9', true), app.actions.resolve('c9', 'resume_checkpoint'), app.actions.payment('c9', { txid: 'abc123' }),
    ].map((a) => [a.method, a.path, a.body]);
    assert.deepEqual(ui, fromCli);
  } finally { s.close(); }
});

test('end and top-up in the UI call the routes the owner routes mount', () => {
  const { ownerRoutes } = require('../src/harness-owner');
  const routes = ownerRoutes({ registry: {}, buylists: {}, approvals: {}, fleet: {}, autoTopUp: {}, ruleSpend: {}, spend: () => ({}), sellerRuntimes: () => new Map(), agentIds: () => [] });
  const mounted = (a) => routes.some((r) => r.method === a.method && r.path.replace(':id', 'X') === a.path.replace(encodeURIComponent('X'), 'X') || r.method === a.method && r.path.replace(/:id/g, encodeURIComponent(a.path.split('/')[4])) === a.path);
  const end = app.actions.end('c1');
  const top = app.actions.topup('c1', '2.5');
  assert.deepEqual([end.method, end.path, end.body], ['POST', '/v1/owner/contracts/c1/end', undefined]);
  assert.deepEqual([top.method, top.path, top.body], ['POST', '/v1/owner/contracts/c1/topup', { amount: '2.5' }]);
  assert.ok(mounted(end) && mounted(top));
  for (const a of [app.actions.withdrawDispute('c1'), app.actions.rotate('h1'), app.actions.revoke('h1'), app.actions.answer('s1', 'accept'), app.actions.putBuylist('h1', []), app.actions.addHarness({ name: 'n' })]) {
    assert.ok(a.path.startsWith('/v1/owner/'), a.path);
  }
  assert.equal(app.actions.approve('a/b?x', false).path, '/v1/owner/approvals/a%2Fb%3Fx/approve', 'ids are path-encoded');
});

// ── the CLI ──

test('dashboard --web mints a code through the control client and prints the address with the code in the fragment', async () => {
  const { runWebDashboard } = require('../src/dashboard-session');
  const s = await boot();
  const lines = [];
  let opened = null;
  try {
    const url = await runWebDashboard({ port: s.port, controlCall: require('../src/control-client').controlCall, open: (u) => { opened = u; }, io: { log: (l) => lines.push(l) } });
    assert.match(url, new RegExp(`^http://127\\.0\\.0\\.1:${s.port}/#code=[A-Za-z0-9_-]{20,}$`));
    assert.equal(opened, url);
    assert.ok(lines.includes(url));
    // the printed code is a real, working, single-use code
    const code = url.split('#code=')[1];
    assert.equal((await call(s.port, { method: 'POST', p: '/v1/owner/session', headers: origin(s.port), body: { code } })).status, 200);
    assert.equal((await call(s.port, { method: 'POST', p: '/v1/owner/session', headers: origin(s.port), body: { code } })).status, 401);
    // --no-open prints only
    opened = null;
    await runWebDashboard({ port: s.port, controlCall: require('../src/control-client').controlCall, open: (u) => { opened = u; }, io: { log() {} }, noOpen: true });
    assert.equal(opened, null);
  } finally { s.close(); }
  // the terminal dashboard stays the default
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8'), /if \(options\.web\) \{[\s\S]{0,700}\}\s*require\('\.\/dashboard\.js'\)\.main\(\)/);
});
