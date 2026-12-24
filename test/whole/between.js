'use strict';
/**
 * Stands between Junction41 and everybody who talks to it. It notes every request (method, address, headers, body), and it can lie: `change` gets each
 * answer that is JSON and may give another one, `take` may answer a request itself. Sockets go through as they are.
 *
 *   between.hits                    [{ method, url, headers, body, status }], `body` as text up to 1 MB
 *   between.change = (is) => …      is = { method, path, data, status, hit }: `data` may be changed or replaced; nothing back: as it was
 *   between.take = (hit) => …       { status, body } answers in Junction41's place; { cut: true } breaks the line; null: ask Junction41
 */
const http = require('node:http');
const net = require('node:net');

const KEEP = 1024 * 1024;
const HOP = new Set(['connection', 'content-length', 'transfer-encoding', 'keep-alive', 'host']);
const without = (headers, more = []) => Object.fromEntries(Object.entries(headers).filter(([k]) => !HOP.has(k) && !more.includes(k)));

async function createBetween({ port, to }) {
  const b = { hits: [], sockets: [], change: null, take: null };
  const server = http.createServer(async (req, res) => {
    const parts = [];
    try { for await (const c of req) parts.push(c); } catch { return; }
    const bytes = Buffer.concat(parts);
    const hit = { method: req.method, url: req.url, headers: req.headers, body: bytes.length <= KEEP ? bytes.toString('latin1') : `${bytes.length} bytes`, status: null };
    b.hits.push(hit);
    const own = await b.take?.(hit);
    if (own?.cut) { res.destroy(); return; }
    if (own) { hit.status = own.status; res.writeHead(own.status, { 'content-type': 'application/json' }); res.end(JSON.stringify(own.body)); return; }
    const ask = http.request({ host: '127.0.0.1', port: to, method: req.method, path: req.url, headers: { ...without(req.headers, ['accept-encoding']), host: `127.0.0.1:${port}`, ...(bytes.length || !['GET', 'HEAD', 'DELETE'].includes(req.method) ? { 'content-length': bytes.length } : {}) } }, async (got) => {
      hit.status = got.statusCode;
      if (!b.change || !/json/.test(got.headers['content-type'] ?? '')) {
        res.writeHead(got.statusCode, got.headers);
        got.pipe(res);
        got.on('error', () => res.destroy());
        return;
      }
      const chunks = [];
      try { for await (const c of got) chunks.push(c); } catch { res.destroy(); return; }
      const text = Buffer.concat(chunks).toString();
      let out = text;
      let status = got.statusCode;
      try {
        const is = { method: req.method, path: req.url.split('?')[0], data: JSON.parse(text), status, hit };
        const other = await b.change(is);
        status = is.status;
        out = JSON.stringify(other ?? is.data);
      } catch (e) { if (!(e instanceof SyntaxError)) { b.fault = e; } }
      res.writeHead(status, { ...without(got.headers), 'content-length': Buffer.byteLength(out) });
      res.end(out);
    });
    ask.on('error', () => res.destroy());
    ask.end(bytes);
  });
  server.on('upgrade', (req, socket, head) => {
    b.sockets.push(req.url);
    const there = net.connect(to, '127.0.0.1', () => {
      there.write(`${req.method} ${req.url} HTTP/1.1\r\n${req.rawHeaders.reduce((all, x, i) => all + (i % 2 ? `${x}\r\n` : `${x}: `), '')}\r\n`);
      there.write(head);
      socket.pipe(there).pipe(socket);
    });
    for (const [one, other] of [[socket, there], [there, socket]]) { one.on('error', () => other.destroy()); one.on('close', () => other.destroy()); }
  });
  server.keepAliveTimeout = 600_000;
  await new Promise((r) => { server.listen(port, '127.0.0.1', r); });
  b.close = () => { server.closeAllConnections(); server.close(); };
  return b;
}

module.exports = { createBetween };
