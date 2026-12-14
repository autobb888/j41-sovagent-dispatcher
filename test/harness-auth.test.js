'use strict';
// Stage 1D Task 1: write routes, owner and harness roles, and the loopback boundary on the control server (I9).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-harness-auth-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher'), { recursive: true });

const { startControlApi, authenticate, requireRole, checkHost } = require('../src/control-api');

const state = { agents: [], active: new Map(), available: [], queue: [], seen: new Map(), capabilities: new Map(), _agentErrors: new Map(), _containerCrashes: new Map() };
const HARNESSES = { 'h1-token': { id: 'h1' }, 'h2-token': { id: 'h2' } };
const harnessByToken = (t) => HARNESSES[t] || null;

/** Extra routes as the harness modules mount them: one harness route and one owner write route. */
const EXTRA = [
  { method: 'GET', path: '/v1/harness/whoami', handler: (ctx) => ({ status: 200, body: { role: ctx.auth.role, harnessId: ctx.auth.harnessId || null } }) },
  { method: 'POST', path: '/v1/owner/echo', handler: (ctx) => ({ status: 200, body: { got: ctx.body } }) },
  { method: 'DELETE', path: '/v1/owner/things/:id', handler: (ctx) => ({ status: 200, body: { id: ctx.params.id } }) },
];

async function withServer(fn, opts = {}) {
  const handle = startControlApi(state, { getAgentSession: async () => ({}) }, { port: 0, harnessByToken, routes: EXTRA, ...opts });
  await new Promise((r) => handle.server.on('listening', r));
  try { return await fn(handle.server.address().port, handle); } finally { handle.server.close(); }
}

/** A raw request, so the Host header can be set. */
function raw(port, { method = 'GET', path: p, token, host, body, type = 'application/json' }) {
  return new Promise((resolve, reject) => {
    const headers = { Host: host || `127.0.0.1:${port}` };
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) { headers['Content-Type'] = type; headers['Content-Length'] = Buffer.byteLength(body); }
    const req = http.request({ host: '127.0.0.1', port, method, path: p, headers }, (res) => {
      let data = '';
      res.on('data', (c) => { data += c; });
      res.on('end', () => resolve({ status: res.statusCode, body: data }));
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}
const concrete = (p) => p.replace(/:[a-zA-Z]+/g, 'x');

test('every route outside /v1/harness/ refuses a harness token (403), read from the route table', async () => {
  await withServer(async (port, handle) => {
    const table = handle.routes;
    assert.ok(table.length >= 9, 'the legacy GETs and the mounted routes are all in the table');
    for (const r of table.filter((x) => !x.path.startsWith('/v1/harness/'))) {
      const res = await raw(port, { method: r.method, path: concrete(r.path), token: 'h1-token', body: r.method === 'GET' ? undefined : '{}' });
      assert.equal(res.status, 403, `${r.method} ${r.path}`);
    }
    for (const r of table.filter((x) => x.path.startsWith('/v1/harness/'))) {
      const res = await raw(port, { method: r.method, path: concrete(r.path), token: 'h1-token', body: r.method === 'GET' ? undefined : '{}' });
      assert.notEqual(res.status, 403, `${r.method} ${r.path}`);
      assert.notEqual(res.status, 401, `${r.method} ${r.path}`);
    }
    assert.ok(!table.some((r) => /container|socket/i.test(r.path)), 'no container socket before stage 4');
    assert.equal(handle.server.address().address, '127.0.0.1');
  });
});

test('a harness token on /v1/events and /v1/jobs is refused; the owner token reads them as before', async () => {
  await withServer(async (port, handle) => {
    for (const p of ['/v1/events', '/v1/jobs', '/v1/status', '/v1/jobs/j1']) {
      assert.equal((await raw(port, { path: p, token: 'h2-token' })).status, 403, p);
    }
    const ev = await raw(port, { path: '/v1/events', token: handle.token });
    assert.equal(ev.status, 200);
    assert.ok('cursor' in JSON.parse(ev.body));
    assert.equal((await raw(port, { path: '/v1/jobs', token: handle.token })).status, 200);
  });
});

test('a harness route knows its caller; no token or a wrong one is 401', async () => {
  await withServer(async (port, handle) => {
    const me = await raw(port, { path: '/v1/harness/whoami', token: 'h2-token' });
    assert.deepEqual(JSON.parse(me.body), { role: 'harness', harnessId: 'h2' });
    const owner = await raw(port, { path: '/v1/harness/whoami', token: handle.token });
    assert.deepEqual(JSON.parse(owner.body), { role: 'owner', harnessId: null });
    assert.equal((await raw(port, { path: '/v1/harness/whoami' })).status, 401);
    assert.equal((await raw(port, { path: '/v1/harness/whoami', token: 'nope' })).status, 401);
  });
});

test('only a loopback Host is served', async () => {
  await withServer(async (port, handle) => {
    assert.equal((await raw(port, { path: '/v1/status', token: handle.token, host: 'evil.example' })).status, 403);
    assert.equal((await raw(port, { path: '/v1/status', token: handle.token, host: `evil.example:${port}` })).status, 403);
    assert.equal((await raw(port, { path: '/v1/status', token: handle.token, host: '127.0.0.1:1' })).status, 403, 'another port');
    assert.equal((await raw(port, { path: '/v1/status', token: handle.token, host: `localhost:${port}` })).status, 200);
    assert.equal((await raw(port, { path: '/v1/status', token: handle.token, host: `127.0.0.1:${port}` })).status, 200);
  });
});

test('write routes take JSON bodies up to 1 MB', async () => {
  await withServer(async (port, handle) => {
    const ok = await raw(port, { method: 'POST', path: '/v1/owner/echo', token: handle.token, body: '{"a":1}' });
    assert.equal(ok.status, 200);
    assert.deepEqual(JSON.parse(ok.body), { got: { a: 1 } });
    const big = JSON.stringify({ a: 'x'.repeat(1024 * 1024) });
    assert.equal((await raw(port, { method: 'POST', path: '/v1/owner/echo', token: handle.token, body: big })).status, 413);
    assert.equal((await raw(port, { method: 'POST', path: '/v1/owner/echo', token: handle.token, body: 'a=1', type: 'text/plain' })).status, 415);
    assert.equal((await raw(port, { method: 'POST', path: '/v1/owner/echo', token: handle.token, body: '{bad' })).status, 400);
    const del = await raw(port, { method: 'DELETE', path: '/v1/owner/things/abc', token: handle.token });
    assert.deepEqual(JSON.parse(del.body), { id: 'abc' });
    assert.equal((await raw(port, { method: 'POST', path: '/v1/status', token: handle.token, body: '{}' })).status, 405);
  });
});

test('a chunked body (no Content-Length) over 1 MB is refused too', async () => {
  await withServer(async (port, handle) => {
    const status = await new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: '/v1/owner/echo',
        headers: { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${handle.token}`, 'Content-Type': 'application/json', 'Transfer-Encoding': 'chunked' } },
      (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.on('error', reject);
      const piece = 'x'.repeat(64 * 1024);
      req.write('{"a":"');
      for (let i = 0; i < 17; i += 1) req.write(piece);
      req.end('"}');
    });
    assert.equal(status, 413);
  });
});

test('the server binds 127.0.0.1 only: another host is refused', () => {
  let h = null;
  try {
    h = startControlApi(state, {}, { port: 0, host: '0.0.0.0' });
  } catch (e) {
    assert.match(e.message, /127\.0\.0\.1/);
    return;
  }
  h.server.close();
  assert.fail('it bound another host');
});

test('the pieces: authenticate, requireRole, checkHost', () => {
  const owner = 'o'.repeat(64);
  const req = (auth, host = '127.0.0.1:9843') => ({ headers: { authorization: auth ? `Bearer ${auth}` : undefined, host } });
  assert.deepEqual(authenticate(req(owner), { ownerToken: owner, harnessByToken }), { role: 'owner' });
  assert.deepEqual(authenticate(req('h1-token'), { ownerToken: owner, harnessByToken }), { role: 'harness', harnessId: 'h1' });
  assert.equal(authenticate(req('zzz'), { ownerToken: owner, harnessByToken }), null);
  assert.equal(authenticate(req(null), { ownerToken: owner, harnessByToken }), null);
  assert.equal(requireRole('/v1/harness/requests', { role: 'harness', harnessId: 'h1' }), true);
  assert.equal(requireRole('/v1/harnessx', { role: 'harness', harnessId: 'h1' }), false);
  assert.equal(requireRole('/v1/owner/approvals', { role: 'harness', harnessId: 'h1' }), false);
  assert.equal(requireRole('/v1/owner/approvals', { role: 'owner' }), true);
  assert.equal(checkHost(req(null, 'localhost:9843'), 9843), true);
  assert.equal(checkHost(req(null, 'LOCALHOST:9843'), 9843), false);
  assert.equal(checkHost(req(null, '[::1]:9843'), 9843), false);
  assert.equal(checkHost({ headers: {} }, 9843), false, 'no Host');
});
