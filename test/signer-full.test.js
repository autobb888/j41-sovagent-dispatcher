'use strict';
/**
 * The key handle of full signing (src/signer/full.js): the Verus node signs, and what it gives is checked before anybody gets it. The node here is made up:
 * it signs with our code, or says again what a real one said (test/fixtures/node-*.json), or does something wrong.
 */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { verifySigndataOffline } = require('@junction41/sovagent-sdk/dist/identity/witness-verify.js');
const { localKeyHolder } = require('@junction41/sovagent-sdk/dist/identity/key-holder.js');
const { classifyInboxFailure } = require('../src/inbox-deadletter');
const { createDoor } = require('../src/signer');
const { fullKey } = require('../src/signer/full');
const { plainScript } = require('../src/signer/ask-node');
const { readMark, writeMark } = require('../src/signer/marks');
const { addressOfName } = require('../src/verus-primitives');
const g = require('./helpers/signing-goldens');
const { gone, payments, replay, writes } = require('./helpers/node-answers');

const HASH = '2d711642b726b04401627ca9fbac32f5c8530fb1903cc4db02258717921a4881';
/** The sovagent of the recordings, and two signatures that a real node made for it. */
const REAL = { address: 'RRiBc5H9A6bwFHJJ5w1L2RYJ9hvVUWCAd9', publicKey: '03a5202474148a83c7cd4d58c64db6306d864c514e38a370b8665937b4dbb47af5', iAddress: 'i8SWA4t4ePfoF1mZkjBvjrAeJq5KzPjAv8', identity: 'plan1228t9dh.agentplatform@' };
const REAL_TEXT = 'H+KCBDNAjQsnFEvn/1g5FtVO+gS5scRus27kDx+ed9LtEqHIuJX0w7/1HbLlzKPzo/rslAxgxQvTiWjTYIRXnaI=';
const REAL_HASH = { signature: 'AgUGBwAAAUEg7Uxy8+xPRkWtHuLlMP5DtX2CAoCakLS47JbKjpSYNotyiqFcBjQ6XSaP6fwTdFUi+3yovtaKixykbWFiEislJw==', signatureheight: 1798 };
/** What `getidentity` says of a VerusID that one key signs for. */
const ONE_KEY = { identity: { minimumsignatures: 1 } };
const golden = localKeyHolder(g.goldenWif(), 'verustest');
const GOLDEN = { address: golden.address, publicKey: golden.publicKey, iAddress: 'i5WpjyEsnU1W93JezQTkL7SqXGHbe2ZZGg', identity: 'golden.agentplatform@' };
const SOMEBODY = 'RWHyJCRS9uZmXkC73MuMZMwdQB14hQMx1P';

const handle = (who, call, more = {}) => fullKey({ id: 'writer', network: 'verustest', ...who, node: () => ({ call }), ...more });
const no = (rpcCode) => Object.assign(new Error('The node said no'), { code: 'NODE_SAID_NO', rpcCode, wasSent: true });

/** A node that signs with our code. `has`: whether it has the key. */
function signing({ holder = golden, has = true, height = 1155210, coins = [], needs = 1, answers = {} } = {}) {
  const asked = [];
  const node = { has, asked, methods: () => asked.map((a) => a.method) };
  node.call = async (method, params) => {
    asked.push({ method, params });
    if (answers[method]) return answers[method](params);
    if (method === 'getaddressutxos') return coins;
    if (method === 'importprivkey') { node.has = true; return holder.address; }
    if (method === 'validateaddress') return { isvalid: true, ismine: node.has, ...(node.has && { pubkey: holder.publicKey }) };
    if (method === 'getidentity') return { identity: { identityaddress: params[0], minimumsignatures: needs } };
    if (method === 'signmessage') { if (!node.has) throw no(-4); return { hash: '', signature: await holder.signMessage(params[1]) }; }
    if (method === 'signdata') { if (!node.has) throw no(-5); return { signature: await holder.signDatahash({ signerIAddress: params[0].address, datahashHex: params[0].datahash, blockHeight: height }), signatureheight: height }; }
    throw new Error(`nobody asks for ${method}`);
  };
  return node;
}

test('every stored text comes out with the same signature', async () => {
  const [ours, sdk] = [g.readGoldens(), g.readSdkGoldens()];
  const node = signing();
  const key = handle(GOLDEN, node.call);
  const texts = [...sdk.texts, ...ours.texts].filter(({ text }) => text !== '');
  for (const { kind, text, signature } of texts) assert.equal(await key.signMessage(text), signature, kind);
  assert.equal(node.asked.length, texts.length, 'one question for each');
  assert.equal(texts.length, sdk.texts.length + ours.texts.length - 1);
  await assert.rejects(key.signMessage(''), { code: 'NODE_WRONG_ANSWER' }, 'the SDK takes no signature of an empty text for good, and nothing here signs one');
  const real = handle(REAL, async () => ({ signature: REAL_TEXT }));
  assert.equal(await real.signMessage('grüße €'), REAL_TEXT, 'one that a real node made');
});

test('a hash is bound to the block where the node is, whatever block is handed in', async () => {
  const key = handle(GOLDEN, signing({ height: 1155210 }).call);
  const signature = await key.signDatahash({ signerIAddress: GOLDEN.iAddress, datahashHex: HASH, blockHeight: 7 });
  const check = (signatureHeight) => verifySigndataOffline({ datahashHex: HASH, signature, signatureHeight, signerIAddress: GOLDEN.iAddress, primaryAddresses: [GOLDEN.address], minimumSignatures: 1, network: 'verustest' }).verified;
  assert.deepEqual([check(1155210), check(7)], [true, false]);
  const asked = [];
  const real = handle(REAL, async (method, params) => { asked.push([method, params]); return method === 'getidentity' ? ONE_KEY : REAL_HASH; });
  assert.equal(await real.signDatahash({ signerIAddress: REAL.iAddress, datahashHex: HASH, blockHeight: 7 }), REAL_HASH.signature);
  assert.deepEqual(asked, [['signdata', [{ address: REAL.iAddress, datahash: HASH }]], ['getidentity', [REAL.iAddress]]]);
});

test('a signature that isn\'t this sovagent\'s, or not of this text, is given to nobody', async () => {
  const other = localKeyHolder(require('../src/keygen').generateKeypair('verustest').wif, 'verustest');
  const bad = { code: 'NODE_WRONG_ANSWER', isSignerAway: true };
  const texts = { 'another key': signing({ holder: other }).call, 'another text': async () => ({ signature: await golden.signMessage('else') }), nothing: async () => null, 'no text': async () => ({ signature: 5 }), empty: async () => ({ signature: '' }) };
  for (const [what, call] of Object.entries(texts)) await assert.rejects(handle(GOLDEN, call).signMessage('a text'), bad, what);
  const hash = (more, holder = golden) => async (method) => (method === 'getidentity' ? ONE_KEY : { signature: await holder.signDatahash({ signerIAddress: GOLDEN.iAddress, datahashHex: HASH, blockHeight: 100, ...more }), signatureheight: 100 });
  const right = await hash({})('signdata');
  const hashes = { 'another key': hash({}, other), 'another hash': hash({ datahashHex: '00'.repeat(32) }), 'another identity': hash({ signerIAddress: REAL.iAddress }), 'another block than it says': hash({ blockHeight: 99 }), nothing: async () => null, 'no text': async () => ({ signature: {} }), 'an identity that can\'t be read': async (method) => (method === 'getidentity' ? {} : right) };
  for (const [what, call] of Object.entries(hashes)) await assert.rejects(handle(GOLDEN, call).signDatahash({ signerIAddress: GOLDEN.iAddress, datahashHex: HASH }), bad, what);
});

// ── payments ─────────────────────────────────────────────────────────────────

const recorded = payments();
const coinsOf = (outputs) => outputs.map((o) => ({ address: o.address, amount: o.satoshis / 1e8 }));
const known = (who = REAL) => ({ method: 'validateaddress', params: [who.address], answer: { ismine: true, pubkey: who.publicKey } });
/** How far the node is: the last block of a payment is 60 further on. */
const heightFor = ({ params }) => ({ method: 'getblockcount', params: [], answer: params.expiryHeight - 60 });
/** A recorded payment, asked for as the rest of the program does: in coins, and with a permit. */
function paying(name, { who = REAL, more = {}, o, first } = {}) {
  const { params, calls } = recorded[name];
  first ??= [known(), heightFor(recorded[name])];
  const call = replay([...first, ...calls], o);
  const key = handle(who, call, more);
  const p = { outputs: coinsOf(params.outputs), utxos: params.coins, spendOneOf: params.spendOneOf, changeAddress: params.changeAddress, fee: params.feeSats, expiryHeight: params.expiryHeight };
  return { key, call, p, allow: () => key.permit({ by: 'typed', purpose: 'hire', outputs: p.outputs }) };
}

test('a payment comes back as the SDK\'s builder gives it', async () => {
  for (const name of ['two and change', 'exact sum', 'the small one has to be in']) {
    const { key, p, allow } = paying(name);
    allow();
    assert.deepEqual(await key.buildMultiPayment(p), recorded[name].result, name);
  }
  // One receiver, the fee and the change as they are when nobody names them: 0.0001, and to the address of the key.
  const { key, p } = paying('one and change');
  const [{ address, amount }] = p.outputs;
  key.permit({ by: 'typed', purpose: 'refund', outputs: [{ address, amount }] });
  assert.deepEqual(await key.buildPayment({ toAddress: address, amount, utxos: p.utxos, expiryHeight: p.expiryHeight }), recorded['one and change'].result);
  // A buyer has everything at its i-address.
  const buyer = paying('from the i-address', { more: { role: 'buyer' } });
  buyer.allow();
  assert.deepEqual(await buyer.key.buildMultiPayment(buyer.p), recorded['from the i-address'].result);
  // Of an older sovagent only the name is saved, and Verus makes its i-address out of that: a coin that lies there is its own.
  assert.equal(addressOfName('plan1228t9dh@', 'verustest'), REAL.iAddress);
  const there = { change: (method, a) => { if (method === 'getrawtransaction') for (const o of a.vout) o.scriptPubKey = { hex: plainScript(REAL.iAddress), addresses: [REAL.iAddress] }; } };
  const named = handle({ ...REAL, iAddress: undefined, identity: 'plan1228t9dh@' }, replay([known(), heightFor(recorded['one and change']), ...recorded['one and change'].calls], there));
  named.permit({ by: 'typed', purpose: 'hire', outputs: p.outputs });
  assert.equal((await named.buildMultiPayment(p)).rawhex, recorded['one and change'].result.rawhex);
});

test('without a permit the node isn\'t asked', async () => {
  const { key, call, p, allow } = paying('two and change');
  await assert.rejects(key.buildMultiPayment(p), { code: 'NO_PERMIT' });
  allow();
  await assert.rejects(key.buildMultiPayment({ ...p, changeAddress: SOMEBODY }), { code: 'NO_PERMIT' });
  assert.deepEqual(call.asked, []);
  assert.equal((await key.buildMultiPayment(p)).rawhex, recorded['two and change'].result.rawhex, 'the permit is still there');
  await assert.rejects(key.buildMultiPayment(p), { code: 'NO_PERMIT' }, 'and now it is used up');
});

test('the last block is 60 after our own node\'s newest one, whatever Junction41 says of the height', async () => {
  for (const expiryHeight of [undefined, 0, 7, 9_000_000]) {
    const { key, p, allow } = paying('two and change');
    allow();
    assert.deepEqual(await key.buildMultiPayment({ ...p, expiryHeight }), recorded['two and change'].result, String(expiryHeight));
  }
  for (const answer of [null, 0, '1800']) {
    const { key, call, p, allow } = paying('two and change', { first: [known(), { method: 'getblockcount', params: [], answer }] });
    allow();
    await assert.rejects(key.buildMultiPayment(p), { code: 'PAYMENT_NO_LAST_BLOCK' });
    assert.deepEqual(call.methods(), ['validateaddress', 'getblockcount']);
  }
});

test('the node goes away in the middle: the permit can be used again', async () => {
  for (let goneAt = 0; goneAt <= recorded['two and change'].calls.length + 1; goneAt++) {
    const { key, p, allow } = paying('two and change', { o: { goneAt } });
    allow();
    for (let twice = 0; twice < 2; twice++) await assert.rejects(key.buildMultiPayment(p), { code: 'NODE_OFF', isSignerAway: true, retryable: true });
  }
});

test('a node without the key, or with another one, pays nothing', async () => {
  for (const [answer, code] of [[{ ismine: false }, 'NODE_NO_KEY'], [null, 'NODE_NO_KEY'], [{ ismine: true, pubkey: '02'.padEnd(66, 'a') }, 'NODE_OTHER_KEY'], [{ ismine: true }, 'NODE_OTHER_KEY']]) {
    const { key, call, p, allow } = paying('two and change', { first: [{ ...known(), answer }] });
    allow();
    await assert.rejects(key.buildMultiPayment(p), { code, isSignerAway: true });
    assert.deepEqual(call.methods(), ['validateaddress']);
  }
});

test('a coin of another sovagent in the same wallet isn\'t spent', async () => {
  const { key, call, p, allow } = paying('somebody else\'s coin');
  allow();
  await assert.rejects(key.buildMultiPayment(p), { code: 'NODE_PAYMENT_WRONG' });
  assert.ok(!call.methods().includes('signrawtransaction'));
});

// ── writes ───────────────────────────────────────────────────────────────────

test('a write on the identity comes back signed, paid by the address of the key, and by a buyer from its i-address', async () => {
  const written = writes();
  for (const [name, more] of [['a status', {}], ['paid from the i-address', { role: 'buyer' }]]) {
    const { params: { iAddress, network, ...params }, calls, hex } = written[name];
    assert.equal(await handle(REAL, replay(calls), more).buildIdentityUpdate({ ...params, expiryHeight: 5 }), hex, name);
  }
  const { params, calls } = written['a status'];
  const call = replay(calls);
  await assert.rejects(handle({ ...REAL, iAddress: 'i5r7rxcWGrJxzfovEg3PGKUaMutvfmWCaz' }, call).buildIdentityUpdate({ ...params, iAddress: undefined }), { code: 'IDENTITY_WRITE_REFUSED' });
  await assert.rejects(handle({ ...REAL, iAddress: undefined, identity: 'golden.agentplatform@' }, call).buildIdentityUpdate({ ...params, iAddress: undefined }), { code: 'IDENTITY_WRITE_REFUSED' });
  assert.deepEqual(call.asked, [], 'another identity of the same key isn\'t written');
  assert.match(addressOfName('golden.agentplatform@', 'verustest'), /^i/);
});

test('whether an identity gets the new names of the keys is asked as in light', async (t) => {
  const { params } = writes()['a status'];
  const { realIdentityData, testKey, utxosFor } = require('./helpers/real-identity');
  const mine = testKey();
  const data = realIdentityData({}, mine);
  for (const isNew of [true, false]) {
    let asked = 0;
    const sent = [];
    const call = async (method, p) => {
      if (method === 'updateidentity') { sent.push(p[0]); throw gone(); }
      return { getblockcount: 5, listlockunspent: [], getidentity: { txid: data.prevOutput.txid, vout: 0 }, getrawtransaction: { vout: [{ n: 0, scriptPubKey: { hex: data.prevOutput.scriptHex } }] }, validateaddress: { ismine: true } }[method];
    };
    const { key } = door(t, { call }, { address: mine.address }, { newNames: async () => { asked += 1; return isNew; } });
    await assert.rejects(key.buildIdentityUpdate({ identityData: data, utxos: utxosFor(mine).utxos, vdxfAdditions: params.vdxfAdditions }), { code: 'NODE_OFF' });
    assert.equal(asked, 1);
    const [status] = Object.keys(params.vdxfAdditions);
    assert.equal(Object.keys(sent[0].contentmultimap)[0] === status, !isNew);
  }
});

// ── a node that is away, and a key that it lacks ─────────────────────────────

const LAST = 1_200_000;
const asks = (key, own = GOLDEN.address) => ({
  signMessage: () => key.signMessage('a text'), signDatahash: () => key.signDatahash({ signerIAddress: GOLDEN.iAddress, datahashHex: HASH }),
  buildPayment: () => key.buildPayment({ toAddress: own, amount: 1, utxos: [], expiryHeight: LAST }),
  buildMultiPayment: () => key.buildMultiPayment({ outputs: [{ address: own, amount: 1 }], utxos: [], expiryHeight: LAST }),
  buildIdentityUpdate: () => { const { identityData, utxos, vdxfAdditions, iAddress } = writes()['a status'].params; return key.buildIdentityUpdate({ identityData, utxos, vdxfAdditions, iAddress }); },
});

test('a node that never answers: each function ends within its time, and nothing more is asked afterwards', async () => {
  for (const name of Object.keys(asks({}))) {
    const answers = [];
    const limit = 400;
    const limits = name.startsWith('sign') ? { text: limit, money: 8000 } : { text: 8000, money: limit };
    const who = name === 'buildIdentityUpdate' ? REAL : GOLDEN;
    let asked = 0;
    const key = handle(who, (method, params, { timeoutMs }) => { asked += 1; assert.ok(timeoutMs > 0 && timeoutMs <= limit); return new Promise((done) => { answers.push(done); }); }, { limits });
    const at = Date.now();
    await assert.rejects(asks(key)[name](), { code: 'NODE_TIMEOUT', isSignerAway: true, retryable: true }, name);
    const ms = Date.now() - at;
    assert.ok(ms >= limit - 5 && ms < limit + 2000, `${name}: ${ms} ms`);
    for (const done of answers) done({ ismine: true, pubkey: who.publicKey });
    await new Promise((r) => { setTimeout(r, 5); });
    assert.equal(asked, 1, name);
  }
});

test('whatever is wrong with the node is said as its own fault, and never as one of what was to be signed', async () => {
  for (const code of ['NODE_OFF', 'NODE_AWAY', 'NODE_CATCHING_UP', 'NODE_TIMEOUT', 'NODE_ANSWER', 'NODE_LOGIN', 'NODE_STARTING', 'NODE_OTHER_BRANCH', 'NODE_NOT_OURS']) {
    const call = async () => { throw Object.assign(new Error('x'), { code, wasSent: true }); };
    for (const [name, ask] of Object.entries(asks(handle(REAL, call), REAL.address))) {
      await assert.rejects(ask(), (e) => e.code === code && e.isSignerAway === true && classifyInboxFailure(e) === 'transient', `${code}, ${name}`);
    }
  }
  const broken = handle(GOLDEN, async () => { throw no(-1); });
  await assert.rejects(broken.signMessage('t'), (e) => e.code === 'NODE_SAID_NO' && !e.isSignerAway);
});

test('a private payment isn\'t possible, and says how it is', async () => {
  const key = handle(GOLDEN, async () => assert.fail('the node isn\'t asked'));
  const words = /^Private payments aren't possible with your Verus node yet: .* j41-dispatcher signing light$/;
  assert.throws(() => key.usePermit([{ address: SOMEBODY, amount: 1 }]), { code: 'NODE_NO_PRIVATE', message: words });
  const said = await key.signShieldedInputs({ hex: '00', prevouts: [] });
  assert.deepEqual([said.ok, said.code], [false, 'NODE_NO_PRIVATE']);
  assert.match(said.message, words);
});

/** A door with one sovagent whose key the node lacks. */
function door(t, node, facts = {}, more = {}) {
  const agentsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'signer-full-'));
  t.after(() => fs.rmSync(agentsDir, { recursive: true, force: true }));
  const dir = path.join(agentsDir, 'writer');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({ wif: g.goldenWif(), address: GOLDEN.address, pubkey: GOLDEN.publicKey, network: 'verustest', ...facts }));
  writeMark(dir, { state: 'full', isGiven: false });
  return { dir, key: createDoor({ agentsDir, network: 'verustest', config: { signing: { mode: 'full' } }, node, ...more }).key('writer') };
}

test('a new sovagent: the node gets its key at the first text, once, and the mark says so before', async (t) => {
  const node = signing({ has: false });
  const { dir, key } = door(t, node);
  const { call } = node;
  node.call = async (method, params) => {
    if (method === 'importprivkey') assert.deepEqual(readMark(dir), { state: 'full', isGiven: true }, 'the mark is there first');
    return call(method, params);
  };
  assert.equal(await key.signMessage('a text'), await golden.signMessage('a text'));
  assert.equal(await key.signMessage('one more'), await golden.signMessage('one more'));
  assert.deepEqual(node.methods(), ['signmessage', 'getaddressutxos', 'importprivkey', 'signmessage', 'signmessage']);
  assert.deepEqual(node.asked[2].params, [g.goldenWif(), 'writer', false], 'without looking back at the chain');
  assert.ok(!node.methods().includes('rescanfromheight'));
});

test('a VerusID that needs two signatures: the node gives the one that it has, as if it were enough, and nobody gets it', async () => {
  // signdata has no word for it (rpcwallet.cpp: only a signature that is empty or wrong is an error), so its answer is the usual one.
  const node = signing({ needs: 2 });
  await assert.rejects(handle(GOLDEN, node.call).signDatahash({ signerIAddress: GOLDEN.iAddress, datahashHex: HASH }), (e) => {
    assert.equal(e.code, 'NODE_HALF_SIGNED');
    assert.match(e.message, /^golden\.agentplatform@ needs 2 signatures, and this computer has one key of it\. Nothing was signed\.$/);
    assert.ok(!e.isSignerAway && !e.retryable, 'no node that comes back changes that');
    assert.equal(require('../src/sealed-hires/errors').isNodeAway(e), false);
    return true;
  });
  assert.deepEqual(node.methods(), ['signdata', 'getidentity']);
});

test('it is put in once and no more: a node that still lacks it is an error', async (t) => {
  const node = signing({ has: false, answers: { importprivkey: async () => GOLDEN.address } });
  await assert.rejects(door(t, node).key.signMessage('a text'), { code: 'NODE_NO_KEY', isSignerAway: true, message: /j41-dispatcher signing full puts it in/ });
  assert.equal(node.methods().filter((m) => m === 'importprivkey').length, 1);
});

test('one with a name, or with money, isn\'t put in by itself: somebody has to know that the node looks back', async (t) => {
  for (const [what, facts, coins] of [['an i-address', { iAddress: GOLDEN.iAddress }, []], ['a name', { identity: GOLDEN.identity }, []], ['money', {}, [{ satoshis: 1 }]]]) {
    const node = signing({ has: false, coins });
    const { dir, key } = door(t, node, facts);
    await assert.rejects(key.signMessage('a text'), { code: 'NODE_NO_KEY', isSignerAway: true }, what);
    assert.ok(!node.methods().includes('importprivkey'), what);
    assert.equal(readMark(dir).isGiven, false, what);
  }
  const node = signing({ has: false });
  await assert.rejects(door(t, node, { iAddress: GOLDEN.iAddress }).key.signDatahash({ signerIAddress: GOLDEN.iAddress, datahashHex: HASH }), { code: 'NODE_NO_KEY' });
  assert.deepEqual(node.methods(), ['signdata', 'validateaddress']);
});

test('a locked pool stays locked: the key isn\'t given, and the command that asks for the passphrase is named', async (t) => {
  const keystore = require('../src/keystore');
  const { writeKeysFile } = require('../src/keys-file');
  t.after(() => { keystore.lock(); keystore.setMasterKeyPath(null); });
  const node = signing({ has: false });
  const { dir, key } = door(t, node);
  const master = path.join(dir, 'master-key.json');
  keystore.initMasterKey('a passphrase', master);
  writeKeysFile(path.join(dir, 'keys.json'), { wif: g.goldenWif(), address: GOLDEN.address, pubkey: GOLDEN.publicKey, network: 'verustest' });
  keystore.lock();
  keystore.setMasterKeyPath(master);
  await assert.rejects(key.signMessage('a text'), { code: 'NODE_NO_KEY' });
  assert.ok(!node.methods().includes('importprivkey'));
  assert.equal(readMark(dir).isGiven, false);
});
