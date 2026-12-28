'use strict';
/** npm's registry for the code that signs light (src/signer/light-package.js), on this computer: the package as npm packs it, and what else could come. */
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const zlib = require('node:zlib');
const tar = require('tar-stream');

const OURS = fs.readFileSync(path.join(__dirname, '..', '..', 'packages', 'light-signer', 'index.js'));

/** A package as npm packs one. `entries`: [header, bytes]. */
async function packed(entries) {
  const pack = tar.pack();
  for (const [header, bytes] of entries) pack.entry(typeof header === 'string' ? { name: header } : header, bytes);
  pack.finalize();
  const parts = [];
  for await (const d of pack) parts.push(d);
  return zlib.gzipSync(Buffer.concat(parts));
}
const good = () => packed([['package/package.json', Buffer.from('{}')], ['package/index.js', OURS], ['package/README.md', Buffer.from('x')]]);

/** A registry that answers with `answer(res)` or with these bytes. */
async function registry(t, answer) {
  const asked = [];
  const server = http.createServer((req, res) => { asked.push(req.url); if (typeof answer === 'function') answer(res); else res.end(answer); });
  server.keepAliveTimeout = 600_000; // else a second request of a busy machine meets a connection that is just being closed
  await new Promise((done) => { server.listen(0, '127.0.0.1', done); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { asked, from: `http://127.0.0.1:${server.address().port}` };
}

module.exports = { good, OURS, packed, registry };
