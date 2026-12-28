'use strict';
/** Answers like verusd over JSON-RPC, for the tests of src/node. `on`: {method: value | (params) => value}. An Error with rpcCode is a no. */
const http = require('node:http');

async function daemon({ user = 'j41', password, on, port = 0 }) {
  const is = { on, asked: [], logins: 0, slowMs: 0, raw: null };
  const server = http.createServer((req, res) => {
    let s = '';
    req.on('data', (d) => { s += d; });
    req.on('end', async () => {
      const { id, method, params } = JSON.parse(s);
      is.asked.push([method, params]);
      if (is.slowMs) await new Promise((r) => { setTimeout(r, is.slowMs); });
      if (req.headers.authorization !== `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`) return res.writeHead(401).end();
      is.logins += 1;
      if (is.raw !== null) return res.writeHead(200).end(is.raw);
      const say = (status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify({ id, ...body }));
      try {
        if (!(method in is.on)) throw Object.assign(new Error('Method not found'), { rpcCode: -32601 });
        const f = is.on[method];
        return say(200, { result: typeof f === 'function' ? f(...params) : f, error: null });
      } catch (e) { return say(500, { result: null, error: { code: e.rpcCode ?? -1, message: e.message } }); }
    });
  });
  server.on('connection', () => { is.connections = (is.connections ?? 0) + 1; });
  await new Promise((r) => { server.listen(port, '127.0.0.1', r); });
  is.port = server.address().port;
  is.close = () => { server.closeAllConnections(); return new Promise((r) => { server.close(r); }); };
  return is;
}

module.exports = { daemon };
