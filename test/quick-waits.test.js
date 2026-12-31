'use strict';
/** The short waits of the tests (helpers/quick-waits.js) leave the limits of the program as they are: a node that needs a moment isn't one that doesn't answer. */
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { CHAINS } = require('../src/chain-rpc');

test('with short waits, a node that answers after a quarter of a second is still heard', async (t) => {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => setTimeout(() => {
      const { id, method } = JSON.parse(body);
      res.end(JSON.stringify({ id, result: method === 'getinfo' ? CHAINS.verustest : 7, error: null }));
    }, 250));
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  const asks = `require(${JSON.stringify(path.join(__dirname, '..', 'src', 'chain-rpc.js'))}).createChainRpc({ url: 'http://127.0.0.1:${server.address().port}', network: 'verustest' })`
    + '.call(\'getblockcount\', []).then((n) => console.log(n), (e) => console.log(e.message))';
  const out = await new Promise((r) => { execFile(process.execPath, ['-r', path.join(__dirname, 'helpers', 'quick-waits.js'), '-e', asks], (e, said) => r(said.trim())); });
  assert.equal(out, '7');
});
