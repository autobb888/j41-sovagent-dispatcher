'use strict';
/** A small file server for the tests of src/node: ranges with an ETag, and faults on demand. */
const http = require('node:http');

/** `files`: {'/path': {bytes, etag?, status?, location?, breakAt?, slowMs?, until?}}. `until`: a promise, and before it only half of the bytes come. `asked`: every request, as [method, path, range]. */
async function serve(files) {
  const asked = [];
  const server = http.createServer(async (req, res) => {
    asked.push([req.method, req.url, req.headers.range ?? null]);
    const f = files[req.url];
    if (!f) return res.writeHead(404).end('no');
    if (f.location) return res.writeHead(302, { location: f.location }).end();
    if (f.status) return res.writeHead(f.status).end();
    if (f.slowMs) await new Promise((r) => { setTimeout(r, f.slowMs); });
    const etag = f.etag ?? '"1"';
    const m = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '');
    const isPart = m && !f.noRanges && (!req.headers['if-range'] || req.headers['if-range'] === etag);
    const part = isPart ? f.bytes.subarray(Number(m[1]), Number(m[2]) + 1) : f.bytes;
    res.writeHead(isPart ? 206 : 200, { etag, 'content-length': part.length, ...(isPart && { 'content-range': `bytes ${m[1]}-${Number(m[1]) + part.length - 1}/${f.bytes.length}` }) });
    if (req.method === 'HEAD') return res.end();
    if (f.breaks > 0 && part.length > 10) {
      f.breaks -= 1;
      res.write(part.subarray(0, 10));
      return setTimeout(() => res.destroy(), 10);
    }
    if (f.until && req.method === 'GET') {
      res.write(part.subarray(0, part.length >> 1));
      await f.until;
      return res.end(part.subarray(part.length >> 1));
    }
    return res.end(part);
  });
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  return { url: `http://127.0.0.1:${server.address().port}`, asked, files, close: () => { server.closeAllConnections(); return new Promise((r) => { server.close(r); }); } };
}

module.exports = { serve };
