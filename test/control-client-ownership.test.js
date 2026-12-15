'use strict';
// Fable stage-1 B1: the owner token goes only to a listener our own user owns.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-cc-'));
os.homedir = () => HOME;
fs.mkdirSync(path.join(HOME, '.j41', 'dispatcher'), { recursive: true });
fs.writeFileSync(path.join(HOME, '.j41', 'dispatcher', 'control.token'), 'owner-token-for-test\n');

const { controlCall, controlStream, listenerOwnership } = require('../src/control-client');

const HEAD = '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnmt   uid  timeout inode';
// 127.0.0.1:9843 = 0100007F:2673
const row = (n, local, st, uid) => `   ${n}: ${local} 00000000:0000 ${st} 00000000:00000000 00:00000000 00000000  ${String(uid).padStart(4)}        0 1234 1 0000000000000000 100 0 0 10 0`;
const tcp = (...rows) => [HEAD, ...rows].join('\n');

async function server(onReq) {
  const seen = [];
  const s = http.createServer((req, res) => { seen.push(req.headers.authorization); res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ data: { ok: true } })); if (onReq) onReq(); });
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  return { s, seen, port: s.address().port, close: () => { s.closeAllConnections?.(); s.close(); } };
}

test('listenerOwnership: our uid listening on 127.0.0.1:port is ours; another uid is not; none is none', () => {
  const ours = tcp(row(0, '0100007F:2673', '0A', 1000));
  assert.deepEqual(listenerOwnership(ours, 9843, 1000), { ok: true });
  assert.equal(listenerOwnership(tcp(row(0, '0100007F:2673', '0A', 1001)), 9843, 1000).code, 'control_listener_not_ours');
  assert.equal(listenerOwnership(tcp(row(0, '0100007F:2674', '0A', 1000)), 9843, 1000).code, 'control_not_listening');
  // an established socket (st 01) on the port is not a listener
  assert.equal(listenerOwnership(tcp(row(0, '0100007F:2673', '01', 1000)), 9843, 1000).code, 'control_not_listening');
  // two listeners on the port: every one must be ours
  assert.equal(listenerOwnership(tcp(row(0, '0100007F:2673', '0A', 1000), row(1, '0100007F:2673', '0A', 1001)), 9843, 1000).code, 'control_listener_not_ours');
});

test('controlCall sends the token when the listener is ours', async () => {
  const sv = await server();
  const hex = sv.port.toString(16).toUpperCase().padStart(4, '0');
  try {
    const out = await controlCall('GET', '/v1/x', null, { port: sv.port, procNetTcp: () => tcp(row(0, `0100007F:${hex}`, '0A', 1000)), uid: 1000, platform: 'linux' });
    assert.deepEqual(out, { ok: true });
    assert.equal(sv.seen.length, 1);
  } finally { sv.close(); }
});

test('controlCall refuses, sending nothing, when another user holds the port', async () => {
  const sv = await server();
  const hex = sv.port.toString(16).toUpperCase().padStart(4, '0');
  try {
    await assert.rejects(controlCall('GET', '/v1/x', null, { port: sv.port, procNetTcp: () => tcp(row(0, `0100007F:${hex}`, '0A', 1234)), uid: 1000, platform: 'linux' }), (e) => e.code === 'control_listener_not_ours');
    assert.equal(sv.seen.length, 0, 'no request reached the listener');
  } finally { sv.close(); }
});

test('controlCall refuses with control_not_listening when nothing listens', async () => {
  const sv = await server();
  try {
    await assert.rejects(controlCall('GET', '/v1/x', null, { port: sv.port, procNetTcp: () => tcp(), uid: 1000, platform: 'linux' }), (e) => e.code === 'control_not_listening');
    assert.equal(sv.seen.length, 0);
  } finally { sv.close(); }
});

test('controlStream is gated the same way', async () => {
  const sv = await server();
  const hex = sv.port.toString(16).toUpperCase().padStart(4, '0');
  try {
    await assert.rejects(controlStream('GET', '/v1/owner/events', () => false, { port: sv.port, procNetTcp: () => tcp(row(0, `0100007F:${hex}`, '0A', 1234)), uid: 1000, platform: 'linux' }), (e) => e.code === 'control_listener_not_ours');
    assert.equal(sv.seen.length, 0);
  } finally { sv.close(); }
});

test('on another platform the check is skipped and the call goes through', async () => {
  const sv = await server();
  try {
    const out = await controlCall('GET', '/v1/x', null, { port: sv.port, platform: 'darwin', procNetTcp: () => { throw new Error('must not read'); } });
    assert.deepEqual(out, { ok: true });
  } finally { sv.close(); }
});

test('a control-API listen error is fatal: the reason is logged and the process exits non-zero', async () => {
  const { startControlApi } = require('../src/control-api');
  const blocker = http.createServer();
  await new Promise((r) => blocker.listen(0, '127.0.0.1', r));
  const port = blocker.address().port;
  const exits = [];
  const logs = [];
  const orig = console.error;
  console.error = (...a) => logs.push(a.join(' '));
  let api;
  try {
    api = startControlApi({ agents: [], active: new Map(), available: [], queue: [], seen: new Map(), capabilities: new Map(), _agentErrors: new Map(), _containerCrashes: new Map() }, {}, { port, exit: (c) => exits.push(c) });
    await new Promise((r) => setTimeout(r, 200));
  } finally { console.error = orig; blocker.close(); try { api && api.server.close(); } catch {} }
  assert.deepEqual(exits, [1]);
  assert.ok(logs.some((l) => /EADDRINUSE/.test(l)), logs.join('|'));
});
