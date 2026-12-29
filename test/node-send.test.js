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

/** What comes of it, and who was asked how often. `own`, `theirs`: an answer, or an error. `after`: how our node is when it is looked at afterwards. */
async function sent(own, theirs, after = { peers: 8 }) {
  const asked = [];
  const say = (who, x) => async (...a) => { asked.push([who, ...a]); if (x instanceof Error) throw x; return x; };
  const call = say('own', own);
  const answer = await sendThroughNode({ node: { call, look: async () => { if (after instanceof Error) throw after; return after; } }, broadcast: say('Junction41', theirs), rawhex: RAW }).catch((e) => e);
  assert.deepEqual(asked[0].slice(0, 3), ['own', 'sendrawtransaction', [RAW]]);
  assert.deepEqual(asked.slice(1), [['Junction41', RAW]], 'Junction41 is told once, whatever our own one says');
  return answer;
}

test('our node has it: it is sent, whatever Junction41 says to its copy', async () => {
  for (const theirs of [{ txid: TXID }, refused(), unclear(), new Error('no connection')]) assert.deepEqual(await sent(TXID, theirs), { txid: TXID });
  for (const theirs of [{ txid: TXID }, refused()]) {
    assert.deepEqual(await sent(saidNo(-27, 'transaction already in block chain'), theirs), { txid: TXID, status: 'already-in-chain' });
  }
});

test('our node has it, knows no other one, and Junction41 didn\'t take its copy: nobody else has it, so it isn\'t sent', async () => {
  for (const after of [{ peers: 0 }, { peers: null }, null, new Error('gone')]) {
    for (const theirs of [refused(), unclear(), new Error('no connection')]) {
      const e = await sent(TXID, theirs, after);
      assert.deepEqual([e.code, e.broadcastAmbiguous, e.txid], ['NODE_ALONE', true, TXID], String(e));
      assert.ok(!e.isSignerAway);
      assert.match(e.message, /Only your own Verus node has this transaction.*It has to be sent again\./);
    }
    assert.deepEqual(await sent(TXID, { txid: TXID }, after), { txid: TXID }, 'Junction41 has it');
    assert.deepEqual(await sent(saidNo(-27, 'transaction already in block chain'), refused(), after), { txid: TXID, status: 'already-in-chain' }, 'a block has it');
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

test('nothing in src/ sends in another way', () => {
  // The SDK's client sends, and only a signed-in one may: those come from newAgent (test/session-key.test.js says who else makes one, and why).
  const src = path.join(__dirname, '..', 'src');
  const having = (what) => fs.readdirSync(src, { recursive: true }).map(String).filter((f) => f.endsWith('.js') && what.test(fs.readFileSync(path.join(src, f), 'utf8').replace(/^\s*(?:\/\/|\*|\/\*).*$/gm, ''))).map((f) => f.split(path.sep).join('/')).sort();
  assert.deepEqual(having(/tx\/broadcast/), []);
  assert.deepEqual(having(/sendrawtransaction/), ['node/wallet-calls.js', 'signer/send.js']);
});
