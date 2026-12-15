'use strict';
// The rig itself (fix batch W3, M8): several test files run at once, each with its dispatchers, so a port is one rig's
// until it closes, and a call after a dispatcher's restart does not go out on the old process's connection.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { execFile } = require('node:child_process');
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
