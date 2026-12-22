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
const { VDXF_KEYS, makeSubDD } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const { keyOf } = require('./helpers/key-of');
const { testKey, randomZAddress, realIdentityData, identityOfTx, utxosFor } = require('./helpers/real-identity');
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
        const identity = structuredClone(p.identityData.identity);
        identity.recoveryauthority = 'iLbUN8TFvMZR9uaZYY1qBmL99bJE2uYdad';
        return idUpdate.sdkBuildIdentityUpdateTx({ ...p, wif: g.goldenWif(), network: 'verustest', identityData: { ...p.identityData, identity } });
      },
    });
    const { sent, answer } = await write(kind, key);
    assert.deepEqual(sent, [], kind);
    assert.match(JSON.stringify([answer, String(answer.threw)]), /would change what it does not own/, kind);
  }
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
