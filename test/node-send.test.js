'use strict';
/** A transaction that is ready goes to our own node first, where that one signs (src/signer/send.js). What Junction41 answers then counts as before. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { sendThroughNode } = require('../src/signer/send');
const { idOf } = require('../src/signer/ask-node');
const { newAgent } = require('../src/signer/session');
const { fullKey } = require('../src/signer/full');
const { lightKey } = require('../src/signer/light');
const { payments, gone } = require('./helpers/node-answers');
const g = require('./helpers/signing-goldens');

const RAW = payments()['one and change'].result.rawhex;
const TXID = idOf(RAW);
const OTHER = 'ab'.repeat(32);

const saidNo = (rpcCode, message) => Object.assign(new Error(`The node said no to sendrawtransaction: ${message}`), { code: 'NODE_SAID_NO', rpcCode, wasSent: true });
const lost = () => Object.assign(new Error('The node didn\'t answer in time.'), { code: 'NODE_TIMEOUT', wasSent: true });
const refused = () => Object.assign(new Error('missing inputs'), { code: 'TX_REJECTED', statusCode: 400 });
const unclear = () => Object.assign(new Error('gone'), { broadcastAmbiguous: true, txid: TXID });

/** What comes of it, and who was asked how often. `own`, `theirs`: an answer, or an error. */
async function sent(own, theirs) {
  const asked = [];
  const say = (who, x) => async (...a) => { asked.push([who, ...a]); if (x instanceof Error) throw x; return x; };
  const call = say('own', own);
  const answer = await sendThroughNode({ node: { call, look: async () => ({ peers: 8 }) }, broadcast: say('Junction41', theirs), rawhex: RAW }).catch((e) => e);
  assert.deepEqual(asked[0].slice(0, 3), ['own', 'sendrawtransaction', [RAW]]);
  assert.deepEqual(asked.slice(1), [['Junction41', RAW]], 'Junction41 is told once, whatever our own one says');
  return answer;
}

test('our node has it, and so has Junction41 or a block: it is sent', async () => {
  assert.deepEqual(await sent(TXID, { txid: TXID }), { txid: TXID });
  for (const theirs of [{ txid: TXID }, refused(), unclear(), new Error('no connection')]) {
    assert.deepEqual(await sent(saidNo(-27, 'transaction already in block chain'), theirs), { txid: TXID, status: 'already-in-chain' });
  }
});

test('our node has it, and Junction41 didn\'t take its copy: nobody else says that it is there, however many others our node knows', async () => {
  for (const theirs of [refused(), unclear(), new Error('no connection')]) {
    const e = await sent(TXID, theirs);
    assert.deepEqual([e.code, e.broadcastAmbiguous, e.txid], ['NODE_ALONE', true, TXID], String(e));
    assert.ok(!e.isSignerAway);
    assert.match(e.message, /Your own Verus node has this transaction, and Junction41 didn't take it.*It has to be sent again\./);
    assert.equal(require('../src/inbox-deadletter').classifyInboxFailure(e), 'contention', 'a write that waits for its block is no fault of what was to be written');
  }
});

test('our node refuses it, or wasn\'t asked: Junction41\'s answer counts as it is', async () => {
  // Shortly before its last block, or when its outputs are spent, a transaction that was mined long ago is refused too. The SDK looks for it at Junction41.
  for (const own of [saidNo(-26, 'tx-expiring-soon'), saidNo(-25, 'Missing inputs'), gone()]) {
    const known = { txid: TXID, status: 'already-in-chain' };
    assert.deepEqual(await sent(own, known), known);
    const no = refused();
    assert.equal(await sent(own, no), no);
    assert.equal(no.broadcastAmbiguous, undefined, 'a plain no: nothing left');
    const open = unclear();
    assert.equal(await sent(own, open), open);
  }
});

test('our node may have it and didn\'t say so: a no of Junction41 doesn\'t mean that nothing left', async () => {
  for (const own of [lost(), new Error('something else'), OTHER, null]) { // it names another one, or nothing
    assert.deepEqual(await sent(own, { txid: TXID }), { txid: TXID });
    const e = await sent(own, refused());
    assert.deepEqual([e.code, e.broadcastAmbiguous, e.txid], ['TX_REJECTED', true, TXID]);
    const open = unclear();
    assert.equal(await sent(own, open), open);
  }
});

test('every session of a sovagent whose node signs sends through it, and no other one does', async () => {
  const asked = [];
  const node = { call: async (method, params) => { asked.push([method, params]); return TXID; } };
  const names = { id: 'writer', address: g.GOLDEN_ADDRESS, network: 'verustest', iAddress: 'i5WpjyEsnU1W93JezQTkL7SqXGHbe2ZZGg' };
  const session = (key) => {
    const agent = newAgent(key, { apiUrl: 'https://api.example.test', network: 'verustest' });
    const requests = [];
    agent.client.request = async (method, at) => { requests.push(`${method} ${at}`); return { data: { txid: TXID } }; };
    return { agent, requests };
  };
  const full = session(fullKey({ ...names, publicKey: '02aa', node: () => node }));
  assert.deepEqual(await full.agent.client.broadcast(RAW), { txid: TXID });
  assert.deepEqual([asked, full.requests], [[['sendrawtransaction', [RAW]]], ['POST /v1/tx/broadcast']]);
  for (const key of [lightKey({ ...names, wif: g.goldenWif() }), null]) {
    const { agent, requests } = session(key);
    assert.deepEqual(await agent.client.broadcast(RAW), { txid: TXID });
    assert.equal(requests.length, 1);
  }
  assert.equal(asked.length, 1);
});

test('the updates of a sovagent\'s own VerusID come from its own node, where that signs, and Junction41 isn\'t asked for them', async () => {
  const own = 'i5WpjyEsnU1W93JezQTkL7SqXGHbe2ZZGg';
  const update = (height, more = {}) => ({ identity: { identityaddress: own, contentmultimap: {} }, height, output: { txid: TXID, voutnum: 0 }, ...more });
  let says = { history: [update(5), update(9)] };
  const asked = [];
  const node = { call: async (method, params) => { asked.push([method, params]); if (says instanceof Error) throw says; return says; } };
  const facts = { id: 'writer', address: g.GOLDEN_ADDRESS, publicKey: '02aa', network: 'verustest' };
  const session = (key, options = {}) => {
    const { client } = newAgent(key, { apiUrl: 'https://api.example.test', network: 'verustest', ...options });
    const requests = [];
    client.request = async (method, at) => { requests.push(at); return { data: { history: [] } }; };
    return { client, requests };
  };
  const { client, requests } = session(fullKey({ ...facts, iAddress: own, node: () => node }));
  assert.deepEqual((await client.getIdentityHistory({ heightStart: 0 })).data.history, says.history);
  assert.deepEqual([asked, requests], [[['getidentityhistory', [own, 0, 0]]], []]);
  await client.getIdentityHistory({ identity: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq', heightStart: 0 });
  assert.deepEqual([asked.length, requests], [1, ['/v1/identity/iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq/history?heightStart=0']], 'somebody else\'s is asked for as before');

  for (const [what, bad] of Object.entries({
    nothing: null, 'no list': {}, 'an empty list': { history: [] }, 'another VerusID': { history: [update(5), update(9, { identity: { identityaddress: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq' } })] },
    'no block': { history: [update(undefined)] },
  })) { says = bad; await assert.rejects(client.getIdentityHistory(), { code: 'NODE_NO_HISTORY', message: /Your Verus node gave no updates.*Nothing was signed\./ }, what); }
  says = gone();
  await assert.rejects(client.getIdentityHistory(), { code: 'NODE_OFF', isSignerAway: true });
  assert.equal(requests.length, 1, 'Junction41 isn\'t asked instead');

  const light = session(lightKey({ ...facts, iAddress: own, wif: g.goldenWif() }));
  await light.client.getIdentityHistory({ heightStart: 0 });
  assert.deepEqual(light.requests, ['/v1/me/identity/history?heightStart=0']);
});

test('nothing in src/ sends in another way', () => {
  // The SDK's client sends, and only a signed-in one may: those come from newAgent (test/session-key.test.js says who else makes one, and why).
  const src = path.join(__dirname, '..', 'src');
  const having = (what) => fs.readdirSync(src, { recursive: true }).map(String).filter((f) => f.endsWith('.js') && what.test(fs.readFileSync(path.join(src, f), 'utf8').replace(/^\s*(?:\/\/|\*|\/\*).*$/gm, ''))).map((f) => f.split(path.sep).join('/')).sort();
  assert.deepEqual(having(/tx\/broadcast/), []);
  assert.deepEqual(having(/sendrawtransaction/), ['node/wallet-calls.js', 'signer/send.js']);
});
