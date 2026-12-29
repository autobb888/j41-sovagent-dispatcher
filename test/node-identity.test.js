'use strict';
/**
 * A write on an identity that we plan and the Verus node signs (src/signer/node-identity.js). The node says here what a real one said on a private chain, to
 * exactly the same questions (test/fixtures/node-writes.json). What a wrong node would say is that, changed by hand.
 */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { IDENTITY_EXPIRY_DELTA, buildIdentityUpdateTx, decodeIdentityScriptHex, planIdentityWrite } = require('../src/identity-update');
const { writeThroughNode } = require('../src/signer/node-identity');
const { idOf, plainScript } = require('../src/signer/ask-node');
const { isFundingFailure } = require('../src/inbox-deadletter');
const { WALLET_CALLS } = require('../src/node/wallet-calls');
const { Transaction, networks } = require('../src/verus-utxo-lib');
const { IdentityScript } = require('../src/verus-primitives');
const { writes, replay } = require('./helpers/node-answers');
const { testKey, realIdentityData, utxosFor } = require('./helpers/real-identity');

const recorded = writes();
const ONE = 'a status';
const MIXED = 'a coin with another currency';
function again(name, more = {}, o = {}, who = {}) {
  const { params, address, from, calls } = recorded[name];
  const call = replay(calls, o);
  return { call, written: writeThroughNode({ call, address, from, ...who, params: { ...params, ...more } }) };
}
/** The write with something else in it. The node's answers about it are changed with it, or only `hex` would say what it is. */
const outsOf = (hex) => Transaction.fromHex(hex, networks.verustest);

test('the writes that a real node signed are taken, and each says byte for byte what we planned', async () => {
  const done = Object.entries(recorded).filter(([, w]) => w.hex && !w.error);
  assert.ok(done.length >= 7);
  for (const [name, w] of done) {
    const { call, written } = again(name);
    assert.equal(await written, w.hex, name);
    assert.equal(outsOf(w.hex).outs[0].script.toString('hex'), planIdentityWrite(w.params).script.toString('hex'), name);
    assert.ok(!call.methods().includes('sendrawtransaction'), 'it never sends');
    for (const { method, params } of call.asked) assert.doesNotThrow(() => WALLET_CALLS[method]?.check?.(params), `${name}: ${method}`);
  }
  assert.ok(recorded[MIXED].calls.some((c) => c.method === 'decoderawtransaction' && c.answer.vout.some((o) => o.scriptPubKey.reserveoutput)), 'one of them had a coin with another currency, and got it back');
});

test('the plan is what light signs too', () => {
  const key = testKey();
  const data = realIdentityData({}, key);
  const [one] = Object.entries(recorded[ONE].params.vdxfAdditions);
  const params = { identityData: data, utxos: utxosFor(key).utxos, network: 'verustest', vdxfAdditions: Object.fromEntries([one]), expiryHeight: 200 };
  assert.equal(outsOf(buildIdentityUpdateTx({ ...params, wif: key.wif })).outs[0].script.toString('hex'), planIdentityWrite(params).script.toString('hex'));
});

test('a write that is wrong itself is never asked for', async () => {
  const { identityData } = recorded[ONE].params;
  const [key] = Object.keys(recorded[ONE].params.vdxfAdditions);
  const long = { [key]: ['ff'.repeat(5000)] };
  for (const [what, more, who, expected] of [
    ['too large', { vdxfAdditions: long }, {}, { code: 'IDENTITY_TOO_LARGE' }],
    ['a content map that isn\'t whole', { identityData: { ...identityData, identity: { ...identityData.identity, contentmultimap: {} }, prevOutput: undefined } }, {}, /prevOutput|output/],
    ['another identity', { iAddress: 'i5r7rxcWGrJxzfovEg3PGKUaMutvfmWCaz' }, {}, { code: 'IDENTITY_WRITE_REFUSED' }],
    ['somebody else\'s key', {}, { address: 'RXDBoEiXfngB76uS7J2W3kTnZKKjazjmpq' }, { code: 'IDENTITY_WRITE_REFUSED' }],
    ['an address that only Junction41 says is one of it', { identityData: { ...identityData, identity: { ...identityData.identity, primaryaddresses: ['RXDBoEiXfngB76uS7J2W3kTnZKKjazjmpq'] } } }, { address: 'RXDBoEiXfngB76uS7J2W3kTnZKKjazjmpq' }, { code: 'IDENTITY_WRITE_REFUSED' }],
    ['an address that Junction41 says isn\'t', { identityData: { ...identityData, identity: { ...identityData.identity, primaryaddresses: ['RXDBoEiXfngB76uS7J2W3kTnZKKjazjmpq'] } } }, {}, { code: 'IDENTITY_WRITE_REFUSED' }],
    ['no coins at the address that pays', {}, { from: 'RXDBoEiXfngB76uS7J2W3kTnZKKjazjmpq' }, (e) => isFundingFailure(e)],
    ['no coins at all', { utxos: [] }, {}, /UTXO/i],
  ]) {
    const { call, written } = again(ONE, more, { anyQuestion: true }, who);
    await assert.rejects(written, expected, what);
    assert.ok(!call.methods().some((m) => ['updateidentity', 'signrawtransaction'].includes(m)), what);
  }
});

test('the node has to stand where Junction41 stands, and to have the key', async () => {
  for (const change of [(a) => { a.txid = '00'.repeat(32); }, (a) => { a.vout = 1; }]) {
    const { call, written } = again(ONE, {}, { change: (m, a) => { if (m === 'getidentity') change(a); } });
    await assert.rejects(written, { code: 'NODE_IDENTITY_BEHIND', isSignerAway: true, retryable: true });
    assert.ok(!call.methods().includes('updateidentity'));
  }
  const { call, written } = again('a node without the key');
  await assert.rejects(written, { code: 'NODE_NO_KEY', isSignerAway: true });
  assert.ok(!call.methods().includes('updateidentity'));
  // The key is there, but the node doesn't know the identity as its own: a buyer pays from there.
  await assert.rejects(again('paid from the i-address', {}, { change: (m, a, n) => (m === 'validateaddress' && n === 1 ? { ...a, ismine: false } : undefined) }).written, { code: 'NODE_NO_KEY' });
});

test('a write that nobody pays for is a lack of money, and not a fault of what is written', async () => {
  await assert.rejects(again('no coins there any more').written, (e) => isFundingFailure(e) && e.code === undefined);
});

// ── a node that builds something else ────────────────────────────────────────

const MINE = recorded[ONE].from;
const other = 'RXDBoEiXfngB76uS7J2W3kTnZKKjazjmpq';
const isId = (i) => i.txid === recorded[ONE].params.identityData.prevOutput.txid;
const [PARTS, BLOCK, STATE, ID, COINS, WHERE, CURRENCY, FEE] = [/parts that nobody/, /last block/, /another state/, /isn't as it was planned/, /somebody else's coins/, /goes to somebody else/, /another currency/, /its fee is/];
const WRONG = {
  'a private output': [PARTS, (tx) => { tx.vShieldedOutput = [{}]; }],
  'a time before which it can\'t be mined': [PARTS, (tx) => { tx.locktime = 5; }],
  'no last block': [BLOCK, (tx) => { tx.expiryheight = 0; }],
  'a last block that is far away': [BLOCK, (tx, height) => { tx.expiryheight = height + IDENTITY_EXPIRY_DELTA + 1; }],
  'a last block that is over': [BLOCK, (tx, height) => { tx.expiryheight = height; }],
  'another state of the identity': [STATE, (tx) => { tx.vin.find(isId).txid = '00'.repeat(32); }],
  'another output of the same transaction': [STATE, (tx) => { tx.vin.find(isId).vout += 1; }],
  'the identity isn\'t output 0': [ID, (tx) => { tx.vout.reverse(); }],
  'the identity holds money': [ID, (tx) => { tx.vout[0].value = 1; }],
  'a second identity': [WHERE, (tx) => { tx.vout.push({ ...structuredClone(tx.vout[0]), n: 2 }); }],
  'change to somebody else': [WHERE, (tx) => { tx.vout[1].scriptPubKey = { hex: plainScript(other), type: 'pubkeyhash', addresses: [other] }; }],
  'an output more': [WHERE, (tx) => { tx.vout.push({ n: 2, value: 0, scriptPubKey: { hex: plainScript(other), type: 'pubkeyhash', addresses: [other] } }); }],
  'less change': [FEE, (tx) => { tx.vout[1].value -= 0.00001001; }],
  'more change': [FEE, (tx) => { tx.vout[1].value += 1e-8; }],
};

test('a write that isn\'t the one that was asked for is refused', async () => {
  for (const [what, [message, change]] of Object.entries(WRONG)) {
    const { call, written } = again(ONE, {}, { change: (m, a) => { if (m === 'decoderawtransaction') change(a, recorded[ONE].calls[0].answer); }, anyQuestion: true });
    await assert.rejects(written, { code: 'IDENTITY_WRITE_REFUSED', message }, what);
    assert.ok(!call.methods().includes('sendrawtransaction'));
  }
});

test('the fee comes from the address that was named, and never from another one in the same wallet', async () => {
  const swap = (scriptPubKey) => ({ change: (m, a) => { if (m === 'getrawtransaction' && !isId(a)) for (const o of a.vout) o.scriptPubKey = scriptPubKey; } });
  for (const address of [other, 'i8SWA4t4ePfoF1mZkjBvjrAeJq5KzPjAv8']) {
    await assert.rejects(again(ONE, {}, swap({ hex: plainScript(address), type: 'x', addresses: [address] })).written, { code: 'IDENTITY_WRITE_REFUSED', message: COINS });
  }
  // Another identity that our address holds is not a coin.
  await assert.rejects(again(ONE, {}, swap({ hex: recorded[ONE].params.identityData.prevOutput.scriptHex, type: 'cryptocondition', addresses: [MINE] })).written, { code: 'IDENTITY_WRITE_REFUSED', message: COINS });
});

test('another currency in the coin for the fee comes back whole', async () => {
  const [hub] = Object.keys(recorded[MIXED].calls.find((c) => c.method === 'decoderawtransaction').answer.vout[1].scriptPubKey.reserveoutput.currencyvalues);
  for (const change of [(o) => { o.scriptPubKey.reserveoutput.currencyvalues[hub] = 4.9; }, (o) => { o.scriptPubKey.reserveoutput.currencyvalues = {}; }]) {
    await assert.rejects(again(MIXED, {}, { change: (m, a) => { if (m === 'decoderawtransaction') change(a.vout[1]); } }).written, { code: 'IDENTITY_WRITE_REFUSED', message: CURRENCY });
  }
});

/** The write with another identity in it, by a node that reads out what we want to hear: only the bytes say it. */
function withIdentity(change) {
  const tx = outsOf(recorded[ONE].hex);
  const json = decodeIdentityScriptHex(tx.outs[0].script.toString('hex')).toJson();
  change(json);
  const { Identity } = require('../src/verus-primitives');
  tx.outs[0].script = IdentityScript.fromIdentity(Identity.fromJson(json)).toBuffer();
  return tx.toHex();
}

test('what the node reads out isn\'t believed alone: the bytes are read by us as well', async () => {
  const [key] = Object.keys(recorded[ONE].params.identityData.identity.contentmultimap);
  for (const [what, change] of Object.entries({
    'a value is missing': (id) => { delete id.contentmultimap[key]; }, 'another primary address': (id) => { id.primaryaddresses = [other]; },
    'another authority': (id) => { id.recoveryauthority = 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq'; },
  })) {
    const hex = withIdentity(change);
    const o = { anyQuestion: true, change: (m, a) => { if (m === 'updateidentity') return hex; if (m === 'decoderawtransaction') a.txid = idOf(hex); return undefined; } };
    await assert.rejects(again(ONE, {}, o).written, { code: 'IDENTITY_WRITE_REFUSED' }, what);
    // Read out honestly it is refused by the planned bytes already.
    const honest = { ...o, change: (m, a) => { const said = o.change(m, a); if (m === 'decoderawtransaction') a.vout[0].scriptPubKey.hex = outsOf(hex).outs[0].script.toString('hex'); return said; } };
    await assert.rejects(again(ONE, {}, honest).written, { code: 'IDENTITY_WRITE_REFUSED', message: ID }, what);
  }
  await assert.rejects(again(ONE, {}, { change: (m, a) => { if (m === 'decoderawtransaction') a.txid = '00'.repeat(32); } }).written, { code: 'IDENTITY_WRITE_REFUSED', message: /can't be read/ });
});

test('signed in part isn\'t signed', async () => {
  for (const complete of [false, undefined, 'true']) await assert.rejects(again(ONE, {}, { change: (m, a) => (m === 'signrawtransaction' ? { ...a, complete } : undefined) }).written, { code: 'NODE_CANNOT_SIGN' });
});

test('the node goes away after any of its answers: it says so, and nothing was given out', async () => {
  for (let n = 0; n < recorded[ONE].calls.length; n++) await assert.rejects(again(ONE, {}, { goneAt: n }).written, { code: 'NODE_OFF', isSignerAway: true, retryable: true }, `call ${n}`);
});
