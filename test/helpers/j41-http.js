'use strict';
// 2B fix wave 2 (C1): Junction41 over loopback HTTP, for wiring tests. The vendored SDK's J41Client talks to it as it
// does to the platform: the JSON routes a buyer's contract uses, and the relay (200 and NDJSON lines once the seller has
// the request; a plain error status before that). Behind it is a test world's mock client, so what the mock records is
// what went over the wire.
const http = require('node:http');

const ID = '([^/?]+)';
const ROUTES = [
  ['GET', `/v1/contracts/text`, (c, m, q) => c.getContractText(q)],
  ['GET', `/v1/contracts`, (c, m, q) => c.listContracts(q)],
  ['POST', `/v1/contracts`, (c, m, q, b) => c.requestContract(b)],
  ['GET', `/v1/contracts/${ID}/dispute`, (c, m) => c.getContractDispute(m[1])],
  ['POST', `/v1/contracts/${ID}/dispute`, (c, m, q, b) => c.openContractDispute(m[1], b)],
  ['POST', `/v1/contracts/${ID}/dispute/withdraw`, (c, m, q, b) => c.withdrawContractDispute(m[1], b)],
  ['POST', `/v1/contracts/${ID}/pause`, (c, m, q, b) => c.pauseContract(m[1], b)],
  ['POST', `/v1/contracts/${ID}/checkpoints`, (c, m, q, b) => c.postContractCheckpoint(m[1], b)],
  ['POST', `/v1/contracts/${ID}/reports`, (c, m, q, b) => c.postNotServedReport(m[1], b)],
  ['POST', `/v1/contracts/${ID}/payment`, (c, m, q, b) => c.reportContractPayment(m[1], b)],
  ['POST', `/v1/contracts/${ID}/review`, (c, m, q, b) => c.submitContractReview(m[1], b)],
  ['POST', `/v1/contracts/${ID}/end`, (c, m, q, b) => c.endContract(m[1], b)],
  ['GET', `/v1/contracts/${ID}`, (c, m) => c.getContract(m[1])],
  ['GET', `/v1/datasets/${ID}/${ID}`, (c, m) => c.getDataset(m[1], m[2])],
  ['GET', `/v1/services/${ID}`, (c, m) => c.getService(m[1])],
].map(([method, path, run]) => ({ method, re: new RegExp(`^${path}$`), run }));
const RELAY = new RegExp(`^/v1/contracts/${ID}/relay$`);

/**
 * @param {() => object} api - the mock client the routes call, read per request
 * @param {object} [o]
 * @param {(items: object[]) => Promise<void>} [o.beforeAnswer] - awaited once the seller has answered a relayed call in
 *   full and before any of it goes back
 */
async function serveJunction41(api, o = {}) {
  const hits = [];
  const sockets = new Set();
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://loopback');
    hits.push(`${req.method} ${url.pathname}`);
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const text = Buffer.concat(chunks).toString('utf8');
    const refuse = (e) => {
      if (res.headersSent) { res.destroy(); return; }
      res.writeHead(e && e.statusCode ? e.statusCode : 500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { code: (e && e.code) || 'INTERNAL_ERROR', message: String((e && e.message) || e) } }));
    };
    try {
      const relay = RELAY.exec(url.pathname);
      if (relay && req.method === 'POST') {
        const token = /^Bearer ([0-9a-f]{64})$/.exec(String(req.headers.authorization || ''));
        if (!token) { refuse(Object.assign(new Error('no relay token'), { statusCode: 401, code: 'INVALID_RELAY_TOKEN' })); return; }
        const line = (item) => (item.outcome !== undefined ? JSON.stringify({ o: item.outcome }) : item.frame);
        const open = () => { if (!res.headersSent) res.writeHead(200, { 'content-type': 'application/x-ndjson' }); };
        const items = api().relayFrames(decodeURIComponent(relay[1]), token[1], text.split('\n').filter(Boolean));
        if (o.beforeAnswer) {
          const all = [];
          for await (const item of items) all.push(item);
          await o.beforeAnswer(all);
          open();
          for (const item of all) res.write(`${line(item)}\n`);
        } else {
          for await (const item of items) { open(); res.write(`${line(item)}\n`); }
        }
        res.end();
        return;
      }
      for (const r of ROUTES) {
        const m = r.method === req.method ? r.re.exec(url.pathname) : null;
        if (!m) continue;
        const data = await r.run(api(), m.map((x) => decodeURIComponent(x)), Object.fromEntries(url.searchParams), text ? JSON.parse(text) : undefined);
        if (data === null || data === undefined) { refuse(Object.assign(new Error('not found'), { statusCode: 404, code: 'NOT_FOUND' })); return; }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data }));
        return;
      }
      refuse(Object.assign(new Error(`no route ${req.method} ${url.pathname}`), { statusCode: 404, code: 'NO_ROUTE' }));
    } catch (e) {
      refuse(e);
    }
  });
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  // On a busy machine the client would send on a connection that this end had just closed for being idle.
  server.keepAliveTimeout = 0;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`, hits, opts: o,
    close: () => new Promise((resolve) => { for (const s of sockets) s.destroy(); server.close(resolve); }),
  };
}

module.exports = { serveJunction41 };
