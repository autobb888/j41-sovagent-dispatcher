'use strict';
/** The health page is for programs on this machine. A web page that has its own name point here is none of them. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'health-host-'));
process.env.HOME = HOME;
os.homedir = () => HOME;
fs.mkdirSync(path.join(HOME, '.j41', 'dispatcher'), { recursive: true });
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));

test('/health and /metrics answer to this machine\'s own names, whatever the port, and to no other', async (t) => {
  const free = net.createServer().listen(0, '127.0.0.1');
  await new Promise((resolve) => { free.once('listening', resolve); });
  const { port } = free.address();
  await new Promise((resolve) => { free.close(resolve); });
  process.env.J41_HEALTH_PORT = String(port);
  const control = net.createServer();
  const state = { agents: [{ id: 'agent-1', identity: 'shop@' }], active: new Map([['job-abc', { agentId: 'agent-1' }]]), queue: [], seen: new Map(), available: [], reactivationQueue: [] };
  require('../src/control').attachControlHandlers(control, state, {});
  const health = control._healthServer;
  t.after(() => { health._closing = true; health.close(); health.closeAllConnections(); });
  if (!health.listening) await new Promise((resolve) => { health.once('listening', resolve); });

  const ask = (where, host) => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: where, headers: { host } }, (res) => { let body = ''; res.on('data', (c) => { body += c; }); res.on('end', () => resolve({ status: res.statusCode, body })); }).on('error', reject);
  });
  for (const where of ['/health', '/', '/metrics']) {
    for (const host of [`127.0.0.1:${port}`, `localhost:${port}`, 'localhost:19842', 'LOCALHOST', '[::1]:9842']) assert.equal((await ask(where, host)).status, 200, `${where} for ${host}`);
    for (const host of [`shop.example:${port}`, 'localhost.example', '127.0.0.1.example', 'x@localhost']) {
      const { status, body } = await ask(where, host);
      assert.deepEqual([status, body.includes('agent-1'), body.includes('j41_')], [403, false, false], `${where} for ${host}`);
    }
  }
  // A probe of the first version of HTTP names no host, and no browser is one.
  const old = await new Promise((resolve, reject) => {
    const c = net.connect(port, '127.0.0.1', () => c.write('GET /health HTTP/1.0\r\n\r\n'));
    let got = '';
    c.on('data', (d) => { got += d; });
    c.on('end', () => resolve(got));
    c.on('error', reject);
  });
  assert.match(old, /^HTTP\/1\.1 200 /);
});
