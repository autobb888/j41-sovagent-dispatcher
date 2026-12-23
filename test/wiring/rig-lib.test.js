'use strict';
// The rig itself (fix batch W3, M8): several test files run at once, each with its dispatchers, so a port is one rig's
// until it closes, and a call after a dispatcher's restart does not go out on the old process's connection.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { execFile, execFileSync } = require('node:child_process');
const L = require('./lib/rig.js');

test('ports handed out in parallel runs are all different, and none is one the system gives out by itself', async () => {
  const code = `const { freePort } = require(${JSON.stringify(path.join(__dirname, 'lib/rig.js'))});
    (async () => { const p = []; for (let i = 0; i < 60; i += 1) p.push(await freePort()); console.log(JSON.stringify(p)); })();`;
  const run = () => new Promise((resolve, reject) => { execFile(process.execPath, ['-e', code], (e, out) => (e ? reject(e) : resolve(JSON.parse(out)))); });
  const all = (await Promise.all(Array.from({ length: 8 }, run))).flat();
  assert.equal(new Set(all).size, 480, 'no port twice');
  assert.ok(all.every((p) => p > 1024 && p < 32768), 'below the ports of outgoing connections');
  L.releasePorts(all);
});

test('each call has its own connection', async () => {
  const seen = new Set();
  const server = http.createServer((req, res) => { seen.add(req.socket.remotePort); res.end('{"a":1}'); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    for (let i = 0; i < 3; i += 1) assert.deepEqual((await L.httpCall(server.address().port, 'GET', '/x', 't')).body, { a: 1 });
    assert.equal(seen.size, 3);
  } finally { server.closeAllConnections(); server.close(); }
});

test('two runs with a temporary folder each still see each other\'s ports', () => {
  const where = (TMPDIR) => execFileSync(process.execPath, ['-p', `require(${JSON.stringify(path.join(__dirname, 'lib/rig.js'))}).PORTS`], { encoding: 'utf8', env: { ...process.env, TMPDIR } });
  assert.match(where('/tmp/run-1'), /j41-wiring-ports/);
  assert.equal(where('/tmp/run-1'), where('/tmp/run-2'));
});

test('a call to a dispatcher that is gone says how it ended, not only that nobody answers', async (t) => {
  const r = await L.rig('gone', { who: ['buyer'], webhook: false });
  t.after(() => r.close());
  await r.start();
  r.child.kill('SIGKILL');
  await assert.rejects(r.until(() => r.call('GET', '/v1/status', r.owner()).then(() => false), 10000, 'the end'), (e) => {
    assert.match(e.message, /(ECONNREFUSED|ECONNRESET|socket hang up)/);
    assert.match(e.message, /the dispatcher has ended: \{"code":null,"sig":"SIGKILL"/);
    assert.match(e.message, /Startup complete/, 'and its last lines');
    return true;
  });
});
