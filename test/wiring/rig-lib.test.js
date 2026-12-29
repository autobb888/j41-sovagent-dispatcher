'use strict';
// The rig itself: a call after a dispatcher's restart does not go out on the old process's connection. Its ports: test/helpers-ports.test.js.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const L = require('./lib/rig.js');

test('each call has its own connection', async () => {
  const seen = new Set();
  const server = http.createServer((req, res) => { seen.add(req.socket.remotePort); res.end('{"a":1}'); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    for (let i = 0; i < 3; i += 1) assert.deepEqual((await L.httpCall(server.address().port, 'GET', '/x', 't')).body, { a: 1 });
    assert.equal(seen.size, 3);
  } finally { server.closeAllConnections(); server.close(); }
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
