'use strict';
/**
 * A Verus node that gives no answer: where it is the dispatcher's own, a person hears how to look at it and start it. `rpc_url` in config.toml is for whoever
 * named another one there.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createKeyChecker, rpcChainSource } = require('../src/access-contract-keycheck');
const { proveAuthority } = require('../src/buying/authority');
const { emptyBuyer } = require('../src/buying/empty');
const { ownNodeRpc } = require('../src/node/chain-source');
const { keepSeller, ownNode, payeeOf } = require('../src/seller-address');

const ME = 'iMeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee';
const SELLER = 'iSe11erAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const OWN = /j41-dispatcher node status\. If it is off, start it: j41-dispatcher node start/;
const NAMED = /look at rpc_url under \[chain\] in config\.toml/;

const off = { state: () => ({ code: 'NODE_OFF', isReady: false, line: 'your Verus node doesn\'t run' }), look: async () => ({}), call: async () => assert.fail('asked') };
const own = rpcChainSource({ rpc: ownNodeRpc({ node: () => off, network: 'verustest' }), network: 'verustest' });
const named = rpcChainSource({ url: 'http://127.0.0.1:1', network: 'verustest', fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });

/** What a person reads when this node is away, at each place that sends them somewhere. */
async function words(t, chain) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'away-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  keepSeller(dir, 'job-1', { who: SELLER, name: 'shop@', amount: 2 });
  const why = (e) => e.message;
  const client = { getMyJobs: async () => ({ data: [] }), getUtxos: async () => ({ utxos: [{ address: ME, satoshis: 5e8 }] }) };
  const buyer = {
    dir, network: 'verustest', coin: 'VRSCTEST', say() {}, unlock() {}, hold: async () => ({ release() {} }), chain,
    door: { list: () => ['newbie'], facts: () => ({ role: 'buyer' }), load: () => ({ iAddress: ME, address: 'RMe' }) }, sessionOf: () => ({ client, authenticate() {}, stop() {} }),
  };
  return {
    'whose the address of a payment is': (await payeeOf({ dir, jobId: 'job-1', job: { id: 'job-1', sellerVerusId: SELLER, amount: 2, currency: 'VRSCTEST', payment: { address: 'RSomebody' } }, chain, height: async () => 1000 })).message,
    'the last block of a payment': ownNode({}, chain).lookAt,
    'the seller of data': createKeyChecker({ j41: {}, chainvue: chain, client: {}, state: {}, network: 'verustest' }).lookAt,
    'what is left on a buyer': await emptyBuyer('newbie', { yes: true }, buyer).catch(why),
    'who can take a buyer back': await proveAuthority('bob@', { iAddress: ME }, { chain, door: buyer.door, network: 'verustest', now: Date.now, say() {}, client }).catch(why),
  };
}

test('our own node is away: each place names the command that starts it, and none sends anybody to config.toml', async (t) => {
  for (const [where, says] of Object.entries(await words(t, own))) assert.deepEqual([OWN.test(says), /rpc_url/.test(says)], [true, false], `${where}: ${says}`);
});

test('a node that somebody named is away: there it is rpc_url', async (t) => {
  for (const [where, says] of Object.entries(await words(t, named))) assert.deepEqual([NAMED.test(says), /node start/.test(says)], [true, false], `${where}: ${says}`);
});
