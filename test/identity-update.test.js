'use strict';
/**
 * Every dispatcher identity write keeps the identity's private (Sapling) address and everything else it does not own
 * (Task 3 review I-1). The guarded builder replaces the vendored SDK's, so the SDK's own writes (status at start/stop,
 * sales-mode, inbox, removeAndRewriteVdxfFields) go through it too. Keys and z-addresses are generated here, never
 * stored; J41 is stubbed.
 */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const utxolib = require('@bitgo/utxo-lib');
const idUpdate = require('../src/identity-update');
const { keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { VDXF_KEYS, makeSubDD } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const { testKey, randomZAddress, realIdentityData, identityOfTx, utxosFor, PARENT } = require('./helpers/real-identity');

const STATUS = VDXF_KEYS.agent.status;
const REVIEW = VDXF_KEYS.review.record;

function stubClient(data, key) {
  const c = {
    hex: null,
    getIdentityRaw: async () => ({ data }),
    getUtxos: async () => utxosFor(key),
    getChainInfo: async () => ({ blockHeight: 10 }),
    broadcast: async (h) => { c.hex = h; return { txid: 'ab'.repeat(32) }; },
    refreshAgent: async () => ({}),
  };
  return c;
}

test('the SDK\'s own status write (start/stop, sales-mode) keeps the private address', async () => {
  const { J41Agent } = require('@junction41/sovagent-sdk/dist/index.js');
  const key = testKey();
  const z = randomZAddress();
  const data = realIdentityData({ [STATUS]: [makeSubDD(STATUS, 'active')], [REVIEW]: [makeSubDD(REVIEW, '{"r":1}')] }, key, { privateaddress: z });
  const agent = new J41Agent({ apiUrl: 'https://j41.invalid', wif: key.wif, identityName: 'tester@', iAddress: idUpdate.decodeIdentityScriptHex(data.prevOutput.scriptHex).getIdentityAddress(), network: 'verustest' });
  agent.login = async () => {};
  const client = stubClient(data, key);
  agent._client = client;
  await agent.setOnChainStatus('inactive');
  const after = identityOfTx(client.hex);
  assert.equal(after.privateaddress, z);
  assert.match(Buffer.from(after.contentmultimap[STATUS][0], 'hex').toString('utf8'), /inactive/);
  assert.deepEqual(after.contentmultimap[REVIEW], idUpdate.decodeIdentityScriptHex(data.prevOutput.scriptHex).toJson().contentmultimap[REVIEW]);
});

test('the SDK\'s removeAndRewriteVdxfFields (tunnel setup, profile edits) keeps the private address', async () => {
  const { removeAndRewriteVdxfFields } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
  const key = testKey();
  const z = randomZAddress();
  const W = VDXF_KEYS.agent.profileWebsite;
  const data = realIdentityData({ [W]: [makeSubDD(W, 'https://old.example')], [REVIEW]: [makeSubDD(REVIEW, '{"r":1}')] }, key, { privateaddress: z });
  const client = stubClient(data, key);
  await removeAndRewriteVdxfFields({
    agent: { client, _client: client }, identityName: 'tester@', fieldsToUpdate: { profileWebsite: 'https://new.example' }, chain: 'verustest', wif: key.wif,
  });
  assert.ok(client.hex, 'a write was broadcast');
  assert.equal(identityOfTx(client.hex).privateaddress, z);
});

test('the broker job-record executor and the reputation tally use the guarded builder', () => {
  const src = (f) => fs.readFileSync(path.join(__dirname, '../src', f), 'utf8');
  // The executor builds with the key handle it is given, whose builder is the guarded one (test/signer-door.test.js, test/sign-broker-door.test.js).
  assert.match(src('broker-executors.js'), /await ctx\.key\.buildIdentityUpdate\(\{/);
  assert.match(src('signer/light.js'), /async buildIdentityUpdate\(p\) \{[\s\S]+?return identityUpdate\.buildIdentityUpdateTx\(/);
  assert.equal(src('reputation-tally-inbox.js').match(/await opts\.key\.buildIdentityUpdate\(\{/g).length, 2);
});

test('the job\'s own process writes nothing to the identity: the dispatcher does, from the inbox, one write at a time', () => {
  // Two writers at the same time spend the same output, and the network refuses one of them. test/whole/ordinary.test.js runs it.
  assert.doesNotMatch(fs.readFileSync(path.join(__dirname, '../src/job-agent.js'), 'utf8'), /IdentityUpdateTx|buildJobCompletionAdditions|\.broadcast\(|jobCompletionUpdate/);
});

test('no dispatcher source takes the vendored SDK builder directly; the entry points install the guard first', () => {
  const dir = path.join(__dirname, '../src');
  const direct = [
    /\{\s*buildIdentityUpdateTx\s*\}\s*=\s*require\('@junction41\/sovagent-sdk[^']*'\)/,
    /require\('@junction41\/sovagent-sdk[^']*'\)\.buildIdentityUpdateTx/,
    /sdk\s*&&\s*sdk\.buildIdentityUpdateTx/,
  ];
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.js') && n !== 'identity-update.js')) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    for (const re of direct) assert.doesNotMatch(text, re, `${f} must use ./identity-update.js`);
  }
  for (const f of ['cli.js', 'dashboard.js']) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    const install = text.indexOf("\nrequire('./identity-update.js');");
    assert.ok(install > 0, `${f} installs the guard`);
    assert.ok(install < text.indexOf("require('@junction41/sovagent-sdk"), `${f} installs it before anything loads the SDK`);
  }
});

test('the guard compares serialized values: a re-encoded key it does not own is refused', () => {
  const key = testKey();
  const data = realIdentityData({ [REVIEW]: [makeSubDD(REVIEW, '{"r":1}'), 'deadbeef'] }, key);
  const prev = idUpdate.decodeIdentityScriptHex(data.prevOutput.scriptHex);
  const json = prev.toJson();
  delete json.identityaddress;
  json.contentmultimap[REVIEW] = [json.contentmultimap[REVIEW][1], json.contentmultimap[REVIEW][0]]; // same values, order changed
  const { Identity } = require('verus-typescript-primitives');
  assert.throws(() => idUpdate.assertIdentityCarried(prev, Identity.fromJson(json), { ownedKeys: [STATUS] }), /contentmultimap:/);
  assert.doesNotThrow(() => idUpdate.assertIdentityCarried(prev, Identity.fromJson(json), { ownedKeys: [REVIEW] }));
});

test('what comes back signed is looked at again: a signer that writes something else is refused', (t) => {
  const { openLight } = require('../src/signer/light-package');
  const real = (of) => openLight().signerOf(of);
  t.after(() => idUpdate.signWith(real));
  const key = testKey();
  const build = () => idUpdate.buildIdentityUpdateTx({ wif: key.wif, identityData: realIdentityData({}, key), utxos: utxosFor(key).utxos, network: 'verustest', vdxfAdditions: { [STATUS]: [makeSubDD(STATUS, 'active')] } });
  assert.ok(build());
  const other = Buffer.from(realIdentityData({ [REVIEW]: [makeSubDD(REVIEW, '{"r":1}')] }, key).prevOutput.scriptHex, 'hex');
  idUpdate.signWith((of) => ({ address: real(of).address, signIdentityWrite: (p) => real(of).signIdentityWrite({ ...p, script: other }) }));
  assert.throws(build, { code: 'IDENTITY_WRITE_REFUSED' });
});

// ── fix round 2: the guard, field by field, on crafted identities (m-a) ──────

function craft(mutate, { prevCmm } = {}) {
  const { Identity } = require('verus-typescript-primitives');
  const key = testKey();
  const data = realIdentityData(prevCmm || { [REVIEW]: [makeSubDD(REVIEW, '{"r":1}')] }, key);
  const prev = idUpdate.decodeIdentityScriptHex(data.prevOutput.scriptHex);
  const json = prev.toJson();
  delete json.identityaddress;
  mutate(json);
  return { prev, next: Identity.fromJson(json) };
}

test('the guard refuses each change it does not own: timelock, content map, an added key, a removal carried forward', () => {
  const MMR = idUpdate.MULTIMAPREMOVE_KEY;
  const cases = {
    timelock: [(j) => { j.timelock = 5; }, /timelock/],
    contentmap: [(j) => { j.contentmap = { ['a'.repeat(40)]: 'b'.repeat(64) }; }, /contentmap/],
    'an added key it does not own': [(j) => { j.contentmultimap[VDXF_KEYS.agent.description] = [makeSubDD(VDXF_KEYS.agent.description, 'x')]; }, /\(added\)/],
  };
  for (const [label, [mutate, re]] of Object.entries(cases)) {
    const { prev, next } = craft(mutate);
    assert.throws(() => idUpdate.assertIdentityCarried(prev, next, { ownedKeys: [STATUS] }), (e) => e.code === 'IDENTITY_WRITE_REFUSED' && re.test(e.message), label);
  }
  // A removal instruction in the spent output is never carried forward, and is refused if a builder carries it.
  const withRemoval = { [REVIEW]: [makeSubDD(REVIEW, '{"r":1}')], [MMR]: ['00'] };
  const carried = craft(() => {}, { prevCmm: withRemoval });
  assert.throws(() => idUpdate.assertIdentityCarried(carried.prev, carried.next, { ownedKeys: [STATUS] }), /removal instruction carried forward/);
  const dropped = craft((j) => { delete j.contentmultimap[MMR]; }, { prevCmm: withRemoval });
  assert.doesNotThrow(() => idUpdate.assertIdentityCarried(dropped.prev, dropped.next, { ownedKeys: [STATUS] }));
  // The guarded builder drops it from what it carries.
  const key = testKey();
  const data = realIdentityData(withRemoval, key);
  const hex = idUpdate.buildIdentityUpdateTx({ wif: key.wif, identityData: data, utxos: utxosFor(key).utxos, network: 'verustest', vdxfAdditions: { [STATUS]: [makeSubDD(STATUS, 'active')] } });
  assert.equal(identityOfTx(hex).contentmultimap[MMR], undefined);
});

test('of somebody who hasn\'t moved, what only the history has isn\'t written again, and all else is', () => {
  const [PAGE, JOB, WORD] = ['account.page', 'record.job', 'account.sovguard'].map((name) => keyAddress(name, 'verustest'));
  const held = { [PAGE]: ['7b7d'], [JOB]: ['7b7d'], [WORD]: ['6e6f6e65'] };
  const key = testKey();
  const hex = idUpdate.buildIdentityUpdateTx({ wif: key.wif, identityData: realIdentityData(held, key), utxos: utxosFor(key).utxos, network: 'verustest', vdxfAdditions: { [keyAddress('brand.link', 'verustest')]: ['00'] } });
  assert.deepEqual(Object.keys(identityOfTx(hex).contentmultimap).sort(), [JOB, WORD, keyAddress('brand.link', 'verustest')].sort());
  const again = craft(() => {}, { prevCmm: held });
  assert.throws(() => idUpdate.assertIdentityCarried(again.prev, again.next, { ownedKeys: [STATUS] }), /written again/);
  const dropped = craft((j) => { delete j.contentmultimap[JOB]; delete j.contentmultimap[PAGE]; }, { prevCmm: held });
  assert.throws(() => idUpdate.assertIdentityCarried(dropped.prev, dropped.next, { ownedKeys: [STATUS] }), new RegExp(JOB));
});

test('another block from which offers count ends each offer that isn\'t written with it, whoever writes it; and a key without a value goes', () => {
  const [SINCE, OFFER, STATE, HOST, KIND] = ['listing.since', 'listing.offer', 'listing.status', 'listing.host', 'listing.kind'].map((name) => keyAddress(name, 'verustest'));
  const hex = (text) => Buffer.from(text).toString('hex');
  const held = { [SINCE]: [hex('100')], [KIND]: [hex('agent')], [OFFER]: [hex('{"id":"from-a-thief"}')], [STATE]: [hex('active')], [HOST]: [hex('{"by":"somebody"}')] };
  const key = testKey();
  const parts = (cmm, more) => ({ wif: key.wif, identityData: { ...realIdentityData(cmm, key), ...more }, utxos: utxosFor(key).utxos, network: 'verustest' });
  const written = (vdxfAdditions, cmm = held, more = {}) => identityOfTx(idUpdate.buildIdentityUpdateTx({ ...parts(cmm, more), vdxfAdditions })).contentmultimap;
  const { [OFFER]: gone, ...others } = written({ [SINCE]: [hex('300')] });
  assert.deepEqual([gone, others[SINCE], others[STATE], others[HOST]], [undefined, [hex('300')], held[STATE], held[HOST]]);
  assert.deepEqual(written({ [SINCE]: [hex('300')], [OFFER]: [hex('{"id":"mine"}')] })[OFFER], [hex('{"id":"mine"}')], 'those that are written with it stay');
  const { [SINCE]: _left, ...without } = held; // a later update left the block out, and it counts all the same
  assert.equal(written({ [SINCE]: [hex('300')] }, without, { content: { since: 100, block: 200, updates: 2, refused: null, values: [] } })[OFFER], undefined);
  assert.equal(Object.hasOwn(written({ [HOST]: [] }), HOST), false);
  const kept = craft((j) => j, { prevCmm: held });
  assert.throws(() => idUpdate.assertIdentityCarried(kept.prev, kept.next, { ownedKeys: [HOST, OFFER, SINCE], gone: [HOST], addsUp: 'verustest' }), new RegExp(`${HOST} \\(still there\\)`));
});

test('a passed authority must be written as passed', () => {
  const asked = 'iLbUN8TFvMZR9uaZYY1qBmL99bJE2uYdad';
  for (const f of ['revocationauthority', 'recoveryauthority']) {
    const wrong = craft((j) => { j[f] = 'i5Zkx5Z7tEfh42xtKfwbJ5LgEWE9rEgpFY'; });
    assert.throws(() => idUpdate.assertIdentityCarried(wrong.prev, wrong.next, { ownedKeys: [], [f]: asked }), new RegExp(f));
    const right = craft((j) => { j[f] = asked; });
    assert.doesNotThrow(() => idUpdate.assertIdentityCarried(right.prev, right.next, { ownedKeys: [], [f]: asked }));
  }
});

test('daemon-written bytes (21-key fixture): decode, re-encode and carry are byte-identical (m-g)', () => {
  const { Identity, IdentityScript } = require('verus-typescript-primitives');
  const { scriptHex } = require('./fixtures/identity-output-21-keys.json');
  const prev = idUpdate.decodeIdentityScriptHex(scriptHex);
  const json = prev.toJson();
  assert.equal(Object.keys(json.contentmultimap).length, 21);
  delete json.identityaddress;
  assert.equal(IdentityScript.fromIdentity(Identity.fromJson(json)).toBuffer().toString('hex'), scriptHex);
  // A write of one key over those bytes passes the guard, and every other key is unchanged.
  json.contentmultimap[STATUS] = [Buffer.from('replaced').toString('hex')];
  assert.doesNotThrow(() => idUpdate.assertIdentityCarried(prev, Identity.fromJson(json), { ownedKeys: [STATUS] }));
  assert.throws(() => idUpdate.assertIdentityCarried(prev, Identity.fromJson(json), { ownedKeys: [] }), /contentmultimap:/);
});

test('an update pays 0.0001 for each 128 bytes of content that begin: verusd takes no less since 1.3.0', () => {
  const key = testKey();
  const plain = realIdentityData({}, key);
  const { Identity, IdentityScript } = require('verus-typescript-primitives');
  const size = (json) => { const j = { ...json }; delete j.identityaddress; return Identity.fromJson(j).toBuffer().length; };
  const coins = (...satoshis) => satoshis.map((n, i) => ({ txid: `${i + 2}${i + 2}`.repeat(32), vout: 0, satoshis: n, address: key.address }));
  const build = (utxos, more = {}) => idUpdate.buildIdentityUpdateTx({
    wif: key.wif, identityData: realIdentityData({ [REVIEW]: [makeSubDD(REVIEW, 'r'.repeat(1200))] }, key), utxos, network: 'verustest', vdxfAdditions: { [STATUS]: [makeSubDD(STATUS, 'inactive')] }, ...more,
  });
  const tx = utxolib.Transaction.fromHex(build(coins(60_000, 90_000, 30_000)), utxolib.networks.verustest);
  const written = new IdentityScript(); written.fromBuffer(tx.outs[0].script);
  const content = size(written.getIdentity().toJson()) - size(plain.identity);
  assert.ok(content > 1280 && content <= 1408, `${content} bytes`);
  assert.equal(tx.ins.length, 3, 'two coins and the identity');
  assert.equal(150_000 - tx.outs[1].value, 110_000);
  assert.throws(() => build(coins(109_999)), /0\.0011.*0\.00109999/);
  assert.throws(() => build([{ ...coins(50_000)[0], address: PARENT }]), /at least 0\.0011 VRSCTEST/);
  const other = utxolib.Transaction.fromHex(build(coins(150_000), { fee: 130_000 }), utxolib.networks.verustest);
  assert.equal(150_000 - other.outs[1].value, 130_000, 'a fee that is given');
});

test('the whole identity is measured before a write is signed, whoever asks for it; one that is over it can still get smaller', async () => {
  const { MAX_IDENTITY_BYTES, removeAndRewriteVdxfFields } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
  const DESCRIPTION = VDXF_KEYS.agent.description;
  const key = testKey();
  const sizeOf = (contentmultimap) => idUpdate.decodeIdentityScriptHex(realIdentityData(contentmultimap, key).prevOutput.scriptHex).toBuffer().length;
  const text = (n) => ({ [DESCRIPTION]: [makeSubDD(DESCRIPTION, 'd'.repeat(n))] });
  const build = (contentmultimap, vdxfAdditions) => idUpdate.buildIdentityUpdateTx({
    wif: key.wif, identityData: realIdentityData(contentmultimap, key), utxos: utxosFor(key).utxos, vdxfAdditions, network: 'verustest',
  });
  // What stands there and what is added are both small enough for themselves.
  const held = { [REVIEW]: [makeSubDD(REVIEW, 'r'.repeat(4000))] };
  const room = MAX_IDENTITY_BYTES - sizeOf({ ...held, ...text(1000) });
  assert.equal(idUpdate.identityInTx(build(held, text(1000 + room)), 'verustest').toBuffer().length, MAX_IDENTITY_BYTES);
  assert.throws(() => build(held, text(1001 + room)), (e) => e.code === 'IDENTITY_TOO_LARGE'
    && e.message.includes(`${MAX_IDENTITY_BYTES + 1} bytes`) && e.message.includes(`${sizeOf(held)} now`) && e.message.includes(`holds ${MAX_IDENTITY_BYTES}`));
  const client = stubClient(realIdentityData(held, key), key);
  await assert.rejects(removeAndRewriteVdxfFields({
    agent: { client, _client: client }, identityName: 'tester@', fieldsToUpdate: { description: 'd'.repeat(1001 + room) }, chain: 'verustest', wif: key.wif,
  }), { code: 'IDENTITY_TOO_LARGE' });
  assert.equal(client.hex, null, 'nothing was sent');
  const over = { [REVIEW]: [makeSubDD(REVIEW, 'r'.repeat(5800))], [STATUS]: [makeSubDD(STATUS, 'inactive')] };
  assert.ok(build(over, { [STATUS]: [makeSubDD(STATUS, 'active')] }));
  assert.throws(() => build(over, { [STATUS]: [makeSubDD(STATUS, 'inactive now')] }), { code: 'IDENTITY_TOO_LARGE' });
});
