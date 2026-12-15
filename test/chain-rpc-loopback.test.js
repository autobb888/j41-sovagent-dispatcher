'use strict';
// Side task CS, fix round 1: the chain source through the REAL fetch against a node on loopback (http.createServer on
// 127.0.0.1): basic auth goes over loopback http, a redirect is not followed, a stalled body times out, a gzip answer is
// read and a gzip bomb is refused. No traffic leaves this machine.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const zlib = require('node:zlib');

const kc = require('../src/access-contract-keycheck');

const USER = 'loop-user';
const PASS = 'loop-SECRET-77';
const TESTNET_INFO = { name: 'VRSCTEST', testnet: true, chainid: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq' };
const TIP = 1361778;

/** A node on 127.0.0.1. `mode` picks how it answers getblockcount; getinfo always answers testnet. */
async function loopbackNode() {
  const seen = [];
  let mode = 'ok';
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      seen.push({ path: req.url, auth: req.headers.authorization || null, method: req.method });
      if (req.url === '/elsewhere') {
        res.end(JSON.stringify({ result: 999, id: 1 }));
        return;
      }
      if (req.headers.authorization !== `Basic ${Buffer.from(`${USER}:${PASS}`).toString('base64')}`) {
        res.writeHead(401);
        res.end();
        return;
      }
      const b = JSON.parse(raw);
      const json = (obj) => res.end(JSON.stringify({ ...obj, id: b.id }));
      if (b.method === 'getinfo') return json({ result: TESTNET_INFO });
      if (mode === 'redirect') {
        res.writeHead(307, { location: '/elsewhere' });
        res.end();
        return;
      }
      if (mode === 'stall') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"result":');
        return; // never ends
      }
      if (mode === 'gzip') {
        const body = zlib.gzipSync(JSON.stringify({ result: TIP, id: b.id }));
        res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': body.length });
        res.end(body);
        return;
      }
      if (mode === 'bomb') {
        // ~2 MB of JSON once decoded, a few KB on the wire (its declared length is the compressed size)
        const body = zlib.gzipSync(`{"result":"${'0'.repeat(2 * 1024 * 1024)}","id":${b.id}}`);
        res.writeHead(200, { 'content-encoding': 'gzip', 'content-length': body.length });
        res.end(body);
        return;
      }
      return json({ result: TIP });
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  return {
    url, seen,
    set mode(m) { mode = m; },
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
}

const source = (node, over = {}) => kc.rpcChainSource({ url: node.url, user: USER, password: PASS, network: 'verustest', ...over });

test('real fetch over loopback http: basic auth is sent, and the height is read', async () => {
  const node = await loopbackNode();
  try {
    assert.equal(await source(node).getHeight(), TIP);
    assert.ok(node.seen.length >= 2);
    for (const s of node.seen) assert.equal(s.auth, `Basic ${Buffer.from(`${USER}:${PASS}`).toString('base64')}`);
    // without the credentials the node answers 401, and that fails closed
    const bare = kc.rpcChainSource({ url: node.url, network: 'verustest' });
    await assert.rejects(bare.getHeight(), (e) => e.code === 'CHAIN_RPC_HTTP' && /rpc_user/.test(e.message) && !e.message.includes(PASS));
  } finally {
    await node.close();
  }
});

test('real fetch: a 307 is not followed (the redirect target is never asked)', async () => {
  const node = await loopbackNode();
  try {
    node.mode = 'redirect';
    await assert.rejects(source(node).getHeight(), (e) => ['CHAIN_RPC_UNREACHABLE', 'CHAIN_RPC_HTTP'].includes(e.code));
    assert.ok(!node.seen.some((s) => s.path === '/elsewhere'), JSON.stringify(node.seen));
  } finally {
    await node.close();
  }
});

test('real fetch: a stalled body times out', async () => {
  const node = await loopbackNode();
  try {
    node.mode = 'stall';
    const t0 = Date.now();
    await assert.rejects(source(node, { timeoutMs: 300 }).getHeight(), (e) => e.code === 'CHAIN_RPC_UNREACHABLE');
    assert.ok(Date.now() - t0 < 3000, `${Date.now() - t0} ms`);
  } finally {
    await node.close();
  }
});

test('real fetch: a gzip answer is read; a gzip bomb is refused by the decoded size', async () => {
  const node = await loopbackNode();
  try {
    node.mode = 'gzip';
    assert.equal(await source(node).getHeight(), TIP);
    node.mode = 'bomb';
    await assert.rejects(source(node).getHeight(), (e) => e.code === 'CHAIN_RPC_TOO_LARGE');
  } finally {
    await node.close();
  }
});
