'use strict';
// Wiring fix wave (R3): the seller's own look at a contract payment, through the dispatcher's chain source.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createTxCheck, createNodeLag } = require('../src/contract-tx-check.js');
const { chainSourceFromConfig } = require('../src/access-contract-keycheck.js');

const TX = 'ab'.repeat(32);
const PAY = 'iPayTo';
const want = { pay: PAY, amount: '0.5', currency: 'VRSCTEST' };
const P2ID = `050403000000cc1b04030001011504${'1'.repeat(40)}75`;
const P2PKH = `76a914${'1'.repeat(40)}88ac`;
const out = (sats, over = {}) => ({ value: sats / 1e8, valueSat: sats, scriptPubKey: { hex: P2ID, addresses: [PAY], ...over } });
const tx = (vout, over = {}) => ({ txid: TX, vout, ...over });

function checker(answer) {
  const lines = [];
  const check = createTxCheck({ source: { getTransaction: async (id) => (typeof answer === 'function' ? answer(id) : answer) }, log: (l) => lines.push(l) });
  return { check: (w = want) => check(TX, w), lines };
}

test('a payment is confirmed when the node holds it and it gives the address at least the amount', async () => {
  assert.equal(await checker(tx([out(50_000_000)])).check(), true, 'in the mempool (Junction41 decides how many confirmations an amount needs)');
  assert.equal(await checker(tx([out(20_000_000), out(30_000_000, { hex: P2PKH })])).check(), true, 'over two outputs');
  assert.equal(await checker(tx([out(50_000_000)], { blockhash: 'b', confirmations: 3 })).check(), true);
  assert.equal(await checker(tx([{ value: 0.5, scriptPubKey: { hex: P2PKH, addresses: [PAY] } }])).check(), true, 'a node that gives no valueSat');
});

test('anything else is not: too little, another address, a shared or unknown script, an orphaned block, another transaction, not seen, another currency', async () => {
  const no = async (answer, why, w, is = false) => {
    const c = checker(answer);
    assert.equal(await c.check(w), is, why);
    assert.equal(c.lines.length, 1, `${why}: the log says why`);
  };
  await no(tx([out(49_999_999)]), 'one satoshi short');
  await no(tx([out(50_000_000, { addresses: ['iOther'] })]), 'another address');
  await no(tx([out(50_000_000, { addresses: [PAY, 'iOther'] })]), 'an output two can spend');
  await no(tx([out(50_000_000, { hex: `050403000000cc1a04030001021504${'1'.repeat(40)}75` })]), 'a script that is not one destination\'s');
  await no(tx([out(50_000_000)], { blockhash: 'b', confirmations: 0 }), 'orphaned');
  await no(tx([out(50_000_000)], { blockhash: 'b', confirmations: -1 }), 'orphaned');
  await no({ ...tx([out(50_000_000)]), txid: 'cd'.repeat(32) }, 'another transaction');
  await no({ txid: TX }, 'no outputs');
  await no(null, 'not seen');
  await no(() => { throw Object.assign(new Error('no answer'), { code: 'CHAIN_RPC_UNREACHABLE' }); }, 'unreachable: no answer either way', want, null);
  await no(tx([out(50_000_000)]), 'another currency', { ...want, currency: 'iToken' });
});

test('a node that does not look up transactions leaves Junction41\'s word, said once; no chain source, no check', async () => {
  const c = checker(() => { throw Object.assign(new Error('x'), { code: 'CHAIN_RPC_ERROR', rpcCode: -32601 }); });
  assert.equal(await c.check(), true);
  assert.equal(await c.check(), true);
  assert.equal(c.lines.length, 1);
  assert.match(c.lines[0], /Junction41's word/);
  assert.equal(createTxCheck({ source: chainSourceFromConfig({ platform: { network: 'verus' }, chain: {} }, { mainnet: true }) }), null, 'mainnet with no rpc_url');
  const refused = createTxCheck({ source: chainSourceFromConfig({ platform: { network: 'verustest' }, chain: { rpc_url: 'http://example.com' } }) });
  assert.equal(await refused(TX, want), null, 'a refused chain source checks nothing, so nothing is credited');
});

test('the chain source reads a transaction with getrawtransaction, and null for one it has not got', async () => {
  const asked = [];
  const node = http.createServer((req, res) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => {
      const q = JSON.parse(b);
      asked.push([q.method, q.params]);
      const send = (result, error = null, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify({ id: q.id, result, error })); };
      if (q.method === 'getinfo') return send({ name: 'VRSCTEST', testnet: true, chainid: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq' });
      return q.params[0] === TX ? send(tx([out(50_000_000)])) : send(null, { code: -5, message: 'No information available about transaction' }, 500);
    });
  });
  await new Promise((r) => node.listen(0, '127.0.0.1', r));
  try {
    const src = chainSourceFromConfig({ platform: { network: 'verustest' }, chain: { rpc_url: `http://127.0.0.1:${node.address().port}` } });
    assert.equal((await src.getTransaction(TX)).txid, TX);
    assert.deepEqual(asked.at(-1), ['getrawtransaction', [TX, 1]]);
    assert.equal(await src.getTransaction('cd'.repeat(32)), null);
  } finally {
    node.closeAllConnections();
    node.close();
  }
});

test('how far the node is behind Junction41\'s: in blocks, asked once a minute, and not known while either gives no height in time', async () => {
  const h = { theirs: 1000, ours: 988 };
  const asked = [];
  let at = 5000;
  const of = (who) => ({ getHeight: async () => { asked.push(who); if (h[who] instanceof Error) throw h[who]; return h[who]; } });
  const lag = createNodeLag({ source: of('ours'), j41: of('theirs'), now: () => at, waitMs: 20 });
  assert.deepEqual(await Promise.all([lag(), lag()]), [12, 12]);
  h.ours = 1000;
  at += 59;
  assert.equal(await lag(), 12);
  assert.deepEqual(asked, ['theirs', 'ours']);
  at += 1;
  assert.equal(await lag(), 0);
  for (const [ours, theirs, want] of [[1005, 1000, 0], [new Error('x'), 1000, null], [900, new Error('x'), null], [new Promise(() => {}), 1000, null], [900, new Promise(() => {}), null], [900, 1000, 100]]) {
    Object.assign(h, { ours, theirs });
    at += 60;
    assert.equal(await lag(), want);
  }
  assert.equal(await createNodeLag({ source: {}, j41: of('theirs'), now: () => at })(), null, 'a source without heights');
});
