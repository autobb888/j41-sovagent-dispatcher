'use strict';
/**
 * Every write on a sovagent's identity goes through its key handle (src/signer): a listing, a price, a removal, terms, a
 * pause, a dataset, a tally, and the profile fields that the SDK writes. What each sends is what it sent before there was a
 * handle, and what the handle refuses is never sent.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const idUpdate = require('../src/identity-update');
const { newAgent } = require('../src/signer/session');
const { VDXF_KEYS, makeSubDD } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const { keyOf } = require('./helpers/key-of');
const { testKey, randomZAddress, realIdentityData, altered, identityOfTx, utxosFor } = require('./helpers/real-identity');
const g = require('./helpers/signing-goldens');
const { WRITES, write } = require('./helpers/write-scenes');

const STATUS = VDXF_KEYS.agent.status;
const REVIEW = VDXF_KEYS.review.record;
const golden = (over) => keyOf({ wif: g.goldenWif() }, over);
const refused = (message) => Object.assign(new Error(message), { code: 'IDENTITY_WRITE_REFUSED' });

test('each write gives the stored transaction', async () => {
  const { writes } = g.readGoldens();
  assert.deepEqual(writes.map((w) => w.kind), WRITES);
  for (const { kind, sent } of writes) {
    assert.equal(sent.length, 1, kind);
    assert.deepEqual((await write(kind, golden())).sent, sent, kind);
  }
});

test('a write that is refused broadcasts nothing', async () => {
  for (const kind of WRITES) {
    let asked = 0;
    const key = golden({ buildIdentityUpdate: async () => { asked += 1; await new Promise(setImmediate); throw refused(`no to ${kind}`); } });
    const { sent, answer } = await write(kind, key);
    assert.ok(asked > 0, `${kind} asks the handle`);
    assert.deepEqual(sent, [], kind);
    assert.match(JSON.stringify([answer, String(answer.threw)]), new RegExp(`no to ${kind}`), 'and says why');
  }
});

test('a handle that would change what the write does not own is refused by the writer too', async () => {
  // A builder that isn't the guarded one: a node, later. The tally and the SDK's own writes have the guard inside the light handle only.
  for (const kind of WRITES.filter((k) => k !== 'a tally' && !k.endsWith('by the SDK'))) {
    const key = golden({
      buildIdentityUpdate: async (p) => {
        const identityData = altered(p.identityData, (identity) => { identity.recoveryauthority = 'iLbUN8TFvMZR9uaZYY1qBmL99bJE2uYdad'; });
        return idUpdate.sdkBuildIdentityUpdateTx({ ...p, wif: g.goldenWif(), network: 'verustest', identityData });
      },
    });
    const { sent, answer } = await write(kind, key);
    assert.deepEqual(sent, [], kind);
    assert.match(JSON.stringify([answer, String(answer.threw)]), /would change what it does not own/, kind);
    const elsewhere = await write(kind, keyOf({ wif: g.goldenWif(), iAddress: 'iLbUN8TFvMZR9uaZYY1qBmL99bJE2uYdad' }, { buildIdentityUpdate: (p) => golden().buildIdentityUpdate(p) }));
    assert.deepEqual(elsewhere.sent, [], kind);
    assert.match(JSON.stringify([elsewhere.answer, String(elsewhere.answer.threw)]), /this one is iLbUN8TFvMZR9uaZYY1qBmL99bJE2uYdad/, kind);
  }
});

test('one key on two identities: only the one that the handle is for is written, also when Junction41 leaves out the name', async () => {
  const idOf = (name) => idUpdate.decodeIdentityScriptHex(realIdentityData({}, { address: g.GOLDEN_ADDRESS }, { name }).prevOutput.scriptHex).getIdentityAddress();
  const says = (change) => (data) => { change(data.identity); return data; };
  const lies = {
    'names it rightly': says(() => {}), 'names ours': says((i) => { i.name = 'my-other-one'; }),
    'no name': says((i) => { delete i.name; }), 'no parent': says((i) => { delete i.parent; }), 'no name and no parent': says((i) => { delete i.name; delete i.parent; }),
  };
  for (const { kind, sent } of g.readGoldens().writes) {
    for (const [lie, answers] of Object.entries(lies)) {
      const other = await write(kind, keyOf({ wif: g.goldenWif(), iAddress: idOf('my-other-one') }), undefined, answers);
      assert.deepEqual(other.sent, [], `${kind}, ${lie}: the output is of the other identity`);
      assert.match(JSON.stringify([other.answer, String(other.answer.threw)]), new RegExp(lie.includes('no parent') ? `${idOf('golden')}|NO_PARENT` : idOf('golden')), 'and says which one it is');
      if (lie === 'names it rightly') continue;
      assert.deepEqual((await write(kind, golden(), undefined, answers)).sent, [], `${kind}, ${lie}: nobody knows whose it is`);
    }
    assert.deepEqual((await write(kind, keyOf({ wif: g.goldenWif(), iAddress: idOf('golden') }))).sent, sent, `${kind}: its own identity`);
  }
});

test('a sovagent whose i-address isn\'t saved: its name says which identity is its own', async () => {
  for (const { kind, sent } of g.readGoldens().writes) {
    const other = await write(kind, keyOf({ wif: g.goldenWif(), identity: 'my-other-one@' }));
    assert.deepEqual(other.sent, [], kind);
    assert.match(JSON.stringify([other.answer, String(other.answer.threw)]), /Junction41 gave the output of the identity/, kind);
    assert.deepEqual((await write(kind, keyOf({ wif: g.goldenWif(), identity: 'Golden.VRSCTEST@' }))).sent, sent, `${kind}: its own identity`);
  }
});

test('the SDK\'s own writes and a transaction that was built elsewhere: the other identity of the key is refused too', async () => {
  const mine = testKey();
  const data = realIdentityData({ [STATUS]: [makeSubDD(STATUS, 'active')] }, mine, { name: 'my-other-one' });
  delete data.identity.name;
  const iAddress = idUpdate.decodeIdentityScriptHex(realIdentityData({}, mine).prevOutput.scriptHex).getIdentityAddress();
  const sent = [];
  const agent = newAgent(keyOf({ ...mine, iAddress }), { apiUrl: 'https://j41.invalid' });
  Object.assign(agent, { login: async () => {}, _client: { getIdentityRaw: async () => ({ data }), getUtxos: async () => utxosFor(mine), getChainInfo: async () => ({ blockHeight: 10 }), refreshAgent: async () => ({}), broadcast: async (hex) => { sent.push(hex); return { txid: 'ab'.repeat(32) }; } } });
  await agent.setOnChainStatus('inactive').catch((e) => e);
  assert.deepEqual(sent, []);

  const named = realIdentityData({ [STATUS]: [makeSubDD(STATUS, 'active')] }, mine, { name: 'my-other-one' });
  const vdxfAdditions = { [STATUS]: [makeSubDD(STATUS, 'inactive')] };
  const built = { identityData: named, vdxfAdditions, network: 'verustest' };
  const txHex = await keyOf(mine).buildIdentityUpdate({ identityData: named, utxos: utxosFor(mine).utxos, vdxfAdditions, expiryHeight: 200 });
  assert.doesNotThrow(() => idUpdate.verifyIdentityWrite({ ...built, txHex }));
  assert.throws(() => idUpdate.verifyIdentityWrite({ ...built, txHex, iAddress }), { code: 'IDENTITY_WRITE_REFUSED' });
});

test('the guard still refuses', async () => {
  const mine = testKey();
  const key = keyOf(mine);
  const data = realIdentityData({ [REVIEW]: [makeSubDD(REVIEW, '{"r":1}')], [idUpdate.MULTIMAPREMOVE_KEY]: ['00'] }, mine, { privateaddress: randomZAddress() });
  const params = { identityData: data, utxos: utxosFor(mine).utxos, vdxfAdditions: { [STATUS]: [makeSubDD(STATUS, 'inactive')] }, expiryHeight: 200 };

  const before = idUpdate.decodeIdentityScriptHex(data.prevOutput.scriptHex).toJson();
  const after = identityOfTx(await key.buildIdentityUpdate(params));
  for (const field of ['privateaddress', 'timelock', 'contentmap', 'flags', 'minimumsignatures', 'primaryaddresses', 'revocationauthority', 'recoveryauthority', 'name', 'parent']) {
    assert.deepEqual(after[field], before[field], `${field} is carried`);
  }
  assert.deepEqual(Object.keys(after.contentmultimap).sort(), [STATUS, REVIEW].sort(), 'a removal is not carried forward');
  assert.deepEqual(after.contentmultimap[REVIEW], before.contentmultimap[REVIEW]);
  const asked = 'iLbUN8TFvMZR9uaZYY1qBmL99bJE2uYdad';
  assert.equal(identityOfTx(await key.buildIdentityUpdate({ ...params, revocationauthority: asked })).revocationauthority, asked);

  const cases = {
    'to clear': [{ clearContentmultimap: true }, /never clears/],
    'another identity than the output': [{ identityData: { ...data, identity: { ...data.identity, name: 'someoneelse' } } }, /do not match/],
    'an output that can\'t be read': [{ identityData: { ...data, prevOutput: { ...data.prevOutput, scriptHex: '00' } } }, (e) => e.code === 'IDENTITY_UNREADABLE'],
    'an identity of another key': [{ identityData: realIdentityData({}, testKey()) }, /not a primary address/],
    'another key in its place': [{ wif: testKey().wif }, null],
  };
  for (const [what, [change, how]] of Object.entries(cases)) {
    const building = key.buildIdentityUpdate({ ...params, ...change });
    if (how) await assert.rejects(building, how, what);
    else assert.equal(await building, await key.buildIdentityUpdate(params), `${what} is not looked at`);
  }
});
