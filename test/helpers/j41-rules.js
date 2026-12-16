'use strict';
// 2B wiring fix wave (W2): Junction41's own rules over the loopback wiring (j41-http.js), for the buyer's money path.
// The mocks of buyer-world.js answer what a unit test asks of them; these are the platform's: the relay's one call per
// 5 s once a contract has ended (CLOSING_RATE with Retry-After) and 410 CONTRACT_GONE once it is settled or dead
// (backend src/contracts/relay.ts), and the payment route's answers (src/contracts/payment.ts, routes/contracts.ts): a
// 202 for a payment with too few confirmations, recorded only while the contract is alive, and { refundFiled } for late
// money. Everything else goes to the world's mock client, through the real J41Client and cli.js's agentClientProxy.
const http = require('node:http');
const { serveJunction41 } = require('./j41-http');

const E = (statusCode, code, message, retryAfter) => Object.assign(new Error(message || code), { statusCode, code, ...(retryAfter ? { retryAfter } : {}) });
const DEAD = ['ended', 'refused', 'expired_unpaid'];

/**
 * @param {() => object} world - the buyer world (its w.records is Junction41's table, its client the mock), read per request
 * @param {object} [rules]
 *   closingRate: the relay's 5-second rule after the end (default on)
 *   clock: () => ms   the relay's clock (default the world's, so a nap that moves it counts)
 *   payment: (record, body) => { awaiting } | Error | null   what the payment route answers (null: the mock's own)
 *   relay: (record) => Error | null   a refusal before forwarding
 *   hang: { 'POST /v1/contracts': ms }   answers held back after the work is done
 * Returns { url, hits, rules, refunds, relays, close }.
 */
async function junction41(world, rules = {}) {
  const r = { closingRate: true, clock: () => world().clock * 1000, payment: null, relay: null, hang: {}, beforeAnswer: null, ...rules };
  const refunds = [];
  const relays = [];
  const closingAt = new Map();
  const inner = await serveJunction41(() => world().client, { beforeAnswer: null });
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://loopback');
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const json = (status, o, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(o)); };
    const refuse = (e) => json(e.statusCode, { error: { code: e.code, message: e.message } }, e.retryAfter ? { 'retry-after': String(e.retryAfter) } : {});
    const record = (id) => world().w.records.get(id);
    const relay = req.method === 'POST' && /^\/v1\/contracts\/([^/]+)\/relay$/.exec(url.pathname);
    if (relay) {
      const c = record(relay[1]);
      const e = (r.relay && c && r.relay(c)) || null;
      const no = (x) => { relays.push({ refused: x.code, at: r.clock() }); refuse(x); };
      if (e) return no(e);
      if (!c || c.settledAt || ['refused', 'expired_unpaid'].includes(c.state)) return no(E(410, 'CONTRACT_GONE', 'The contract is settled or dead'));
      if (c.state === 'ended' && r.closingRate) {
        const wait = 5000 - (r.clock() - (closingAt.has(c.id) ? closingAt.get(c.id) : -Infinity));
        if (wait > 0) return no(E(429, 'CLOSING_RATE', 'An ended contract is relayed once per 5 s until it settles', Math.ceil(wait / 1000)));
        closingAt.set(c.id, r.clock());
      }
      relays.push({ at: r.clock() });
    }
    const pay = req.method === 'POST' && /^\/v1\/contracts\/([^/]+)\/payment$/.exec(url.pathname);
    if (pay && record(pay[1])) {
      const c = record(pay[1]);
      const b = JSON.parse(body.toString());
      const how = r.payment ? r.payment(c, b) : null;
      if (how) world().reports.push({ id: c.id, body: b });
      if (how instanceof Error) return refuse(how);
      if (how && how.awaiting) return json(202, { status: 'awaiting_confirmations', confirmations: 0, required: 1, data: c });
      if (DEAD.includes(c.state)) {
        if (!how) world().reports.push({ id: c.id, body: b });
        refunds.push({ id: c.id, txid: b.txid, kind: b.kind });
        const { credited, ...data } = c; // the payment route's record names no credited payments (contractRecord)
        return json(200, { refundFiled: true, data });
      }
    }
    // Everything else: the mock client, over the wiring's own server.
    const up = http.request(`${inner.url}${req.url}`, { method: req.method, headers: { ...req.headers, host: 'loopback' } }, async (ur) => {
      const ms = r.hang[`${req.method} ${url.pathname}`];
      if (ms) { delete r.hang[`${req.method} ${url.pathname}`]; await new Promise((x) => setTimeout(x, ms)); }
      if (relay && r.beforeAnswer) {
        const all = [];
        for await (const c of ur) all.push(c);
        await r.beforeAnswer(all);
        if (res.destroyed) return;
        res.writeHead(ur.statusCode, ur.headers);
        res.end(Buffer.concat(all));
        return;
      }
      res.writeHead(ur.statusCode, ur.headers);
      ur.pipe(res);
      ur.on('error', () => res.destroy());
    });
    up.on('error', () => res.destroy());
    up.end(body);
    return undefined;
  });
  const sockets = new Set();
  server.on('connection', (s) => { sockets.add(s); s.on('close', () => sockets.delete(s)); });
  // On a busy machine the client would send on a connection that this end had just closed for being idle.
  server.keepAliveTimeout = 0;
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${server.address().port}`, hits: inner.hits, rules: r, refunds, relays,
    close: async () => { for (const s of sockets) s.destroy(); await new Promise((x) => server.close(x)); await inner.close(); },
  };
}

module.exports = { junction41, E };
