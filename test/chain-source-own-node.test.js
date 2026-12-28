'use strict';
/** Where our own node signs, it also says what is on the chain (chainSourceFromConfig), unless the person has named another one. A node never vouches for itself. */
const test = require('node:test');
const assert = require('node:assert/strict');
const { chainSourceFromConfig } = require('../src/access-contract-keycheck');
const { nodeCalled } = require('../src/chain-rpc');
const { partsOf } = require('../src/node/parts');
const { judge, compare } = require('../src/node/state');

const WHO = 'i5WpjyEsnU1W93JezQTkL7SqXGHbe2ZZGg';
const TXID = 'ab'.repeat(32);
const READY = { code: 'NODE_READY', isReady: true, isUp: true, line: 'The node is ready.' };
const SYNCING = { code: 'NODE_SYNCING', isReady: false, isUp: true, line: 'The node catches up: 40 blocks are missing.' };
const NOT_LOOKED = { code: 'NODE_NOT_LOOKED', isReady: false, isUp: false, line: 'The node hasn\'t been looked at yet.' };
const saidNo = (rpcCode, message) => Object.assign(new Error(`The node said no: ${message}`), { code: 'NODE_SAID_NO', rpcCode, wasSent: true });
const identity = { identityaddress: WHO, primaryaddresses: ['RKZoTNUUFqWHRuiCaeQAgdWTBFHgnY7KGP'], minimumsignatures: 1, flags: 0, revocationauthority: WHO, recoveryauthority: WHO };

/** A source by these settings, our own node with these answers, and what each of the two nodes was asked. `state` is how our own is, or each look after the other. */
function source({ mode = 'full', chain = {}, network = 'verustest', mainnet = false, state = [READY], on = {} } = {}) {
  const asked = { own: [], other: [] };
  const answers = { getblockcount: () => 700, getidentity: () => ({ identity, blockheight: 600, status: 'active' }), getrawtransaction: () => ({ txid: TXID }), ...on };
  const node = {
    state: () => state[0],
    look: async () => { if (state.length > 1) state.shift(); return state[0]; },
    call: async (method, params) => { asked.own.push([method, params]); return answers[method](...params); },
  };
  const fetchImpl = async (url, { body }) => { asked.other.push([String(url), JSON.parse(body).method]); throw new Error('nobody there'); };
  const src = chainSourceFromConfig({ platform: { network }, chain, signing: { mode } }, { mainnet, fetchImpl, ownNode: () => node });
  return { src, asked };
}

test('our own node is asked, and nobody else', async () => {
  const { src, asked } = source();
  assert.equal(await src.getHeight(), 700);
  assert.deepEqual((await src.getIdentityAt(WHO, 650)).primaryaddresses, identity.primaryaddresses);
  assert.deepEqual(await src.getTransaction(TXID), { txid: TXID });
  assert.deepEqual(asked.own.slice(0, 2), [['getblockcount', []], ['getidentity', [WHO, 650]]]);
  assert.deepEqual(asked.other, []);
  const is = src.describe();
  assert.deepEqual([is.state, is.isOwn, is.network, is.expect, nodeCalled(src)], ['configured', true, 'verustest', 'VRSCTEST', 'your Verus node']);
  // Mainnet has no public default, so without a node of their own nobody was asked there.
  const main = source({ network: 'verus', mainnet: true });
  assert.equal(await main.src.getHeight(), 700);
  assert.deepEqual([main.src.describe().expect, main.asked.other], ['VRSC', []]);
});

test('the one that the person has named goes first, and where our own code signs all is as before', async () => {
  for (const [o, url] of [[{ chain: { rpc_url: 'http://127.0.0.1:18843' } }, 'http://127.0.0.1:18843/'], [{ mode: 'light' }, 'https://api.verustest.net/'], [{ mode: null }, 'https://api.verustest.net/']]) {
    const { src, asked } = source(o);
    await assert.rejects(src.getHeight(), { code: 'CHAIN_RPC_UNREACHABLE' });
    assert.deepEqual([asked.own, asked.other], [[], [[url, 'getinfo']]]);
  }
  // A mistake in the person's own settings is said, and not passed over.
  const { src, asked } = source({ chain: { rpc_user: 'somebody' } });
  await assert.rejects(src.getHeight(), { code: 'CHAIN_RPC_CONFIG' });
  assert.deepEqual(asked.own, []);
});

test('while it isn\'t ready, nothing is known', async () => {
  // It would answer: with what was so before the blocks that it lacks.
  const { src, asked } = source({ state: [SYNCING] });
  for (const ask of [() => src.getHeight(), () => src.getIdentityNow(WHO), () => src.getTransaction(TXID)]) {
    await assert.rejects(ask, (e) => e.code === 'CHAIN_RPC_UNREACHABLE' && /40 blocks are missing.*node status/.test(e.message));
  }
  assert.deepEqual([asked.own, asked.other], [[], []]);
  assert.match(src.describe().lastError.message, /40 blocks/);
  // A command has only just started and hasn't looked yet.
  const fresh = source({ state: [NOT_LOOKED, READY] });
  assert.equal(await fresh.src.getHeight(), 700);
  assert.equal(fresh.src.describe().lastError, null);
});

test('a no of the node is an answer, and everything else isn\'t', async () => {
  const no = (e) => source({ on: { getidentity: () => { throw e; }, getrawtransaction: () => { throw e; } } }).src;
  assert.equal(await no(saidNo(-5, 'Identity not found')).getIdentityNow(WHO), null);
  assert.equal(await no(saidNo(-5, 'No information available')).getTransaction(TXID), null);
  await assert.rejects(no(saidNo(-8, 'x')).getIdentityNow(WHO), { code: 'CHAIN_RPC_ERROR', rpcCode: -8 });
  for (const code of ['NODE_TIMEOUT', 'NODE_AWAY', 'NODE_STARTING']) {
    await assert.rejects(no(Object.assign(new Error('gone'), { code })).getIdentityNow(WHO), { code: 'CHAIN_RPC_UNREACHABLE' });
  }
});

test('whether our own node follows the right chain, it is never asked itself', async (t) => {
  const urls = [];
  t.mock.method(globalThis, 'fetch', async (url) => { urls.push(String(url)); throw new Error('nobody there'); });
  const parts = partsOf({
    dir: '/nowhere', network: 'verustest', mainnet: false, client: () => ({ getChainInfo: async () => { throw new Error('nobody there'); } }),
    loadConfig: () => ({ platform: { network: 'verustest' }, chain: {}, signing: { mode: 'full' } }),
  });
  const own = [];
  const compared = await compare({ blocks: 5000, hashAt: async (h) => { own.push(h); return 'a'.repeat(64); }, junction41: parts.junction41, ask: parts.ask });
  assert.equal(compared, null, 'both others are silent');
  assert.deepEqual(new Set(urls), new Set(['https://api.verustest.net/']));
  const info = { name: 'VRSCTEST', testnet: true, chainid: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq', blocks: 5000, longestchain: 5000, connections: 8, tiptime: Date.now() / 1000 };
  const is = judge({ network: 'verustest', isWanted: true, info, compared });
  assert.deepEqual([is.code, is.isReady, is.comparedWith], ['NODE_UNCOMPARED', false, []]);
});
