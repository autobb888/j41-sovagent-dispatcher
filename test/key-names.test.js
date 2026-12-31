'use strict';
/**
 * The two names that a key of Junction41 has on testnet, and the one on mainnet. An identity is read under both and written
 * under the ones it has; one with none of our keys gets the new names only from a Junction41 that reads them. The writes are
 * the program's own, from the command's function to the broadcast (test/helpers/write-scenes.js).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { formOf, keyAddress, readKeys } = require('@junction41/sovagent-sdk/dist/keys/index.js');
const { DATA_DESCRIPTOR_KEY, PARENT_KEYS, VDXF_KEYS, buildAgentContentMultimap, makeSubDD, renameKeys } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const { inspectChainSalesStatus } = require('../src/buyer-allowlist');
const { buildIdentityUpdateTx, decodeIdentityScriptHex, identityInTx, verifyIdentityWrite } = require('../src/identity-update');
const { decodeInboxJobRecord } = require('../src/inbox-job-record');
const { hasNewNames, labelOf, namesToWrite, offersJailbox } = require('../src/key-names');
const { readOnChainServices, planPauseWrite, planPublishWrite } = require('../src/onchain-listing');
const { planReputationTallyAdditions, writeReputationTallyAdditions } = require('../src/reputation-tally-inbox');
const { lightKey } = require('../src/signer/light');
const { keyOf } = require('./helpers/key-of');
const { PARENT, realIdentityData, utxosFor } = require('./helpers/real-identity');
const g = require('./helpers/signing-goldens');
const { WRITES, write, HELD } = require('./helpers/write-scenes');

const at = (name, form = 'new', network = 'verustest') => keyAddress(name, network, form);
const inNew = (cmm) => renameKeys(cmm, { network: 'verustest', form: 'new' });
const contentOf = (hex, network = 'verustest') => identityInTx(hex, network).toJson().contentmultimap;
/** Every value of a serialized content map without its label: what it says, under the new name of its key. */
const said = (cmm) => Object.fromEntries(Object.entries(readKeys(cmm, 'verustest')).map(([key, values]) => [key, values.map((v) => {
  const { VdxfUniValue } = require('verus-typescript-primitives');
  const value = new VdxfUniValue();
  value.fromBuffer(Buffer.from(v, 'hex'));
  const dd = value.toJson()[DATA_DESCRIPTOR_KEY];
  if (dd) assert.equal(dd.label, Object.keys(cmm).find((k) => cmm[k].includes(v)), 'a label names the key it stands under');
  return dd ? dd.objectdata : v;
})]));
const spentContent = (data) => decodeIdentityScriptHex(data.prevOutput.scriptHex).toJson().contentmultimap;
const sorted = (o) => Object.fromEntries(Object.entries(o).sort());

for (const kind of WRITES) {
  test(`${kind}: an identity with the new names gets the same content, all of it under the new names`, async () => {
    const stored = g.readGoldens().writes.find((w) => w.kind === kind).sent[0];
    const { sent: [hex], answer } = await write(kind, undefined, inNew(HELD));
    assert.equal(answer && answer.threw, undefined);
    const now = contentOf(hex);
    assert.ok(Object.keys(now).every((key) => formOf({ [key]: now[key] }, 'verustest') === 'new'), 'nothing under an old name');
    assert.deepEqual(sorted(said(now)), sorted(said(contentOf(stored))));
  });
}

test('a dispatcher writes on an identity that has old names and new ones: the new names it is', () => {
  const key = { wif: g.goldenWif(), address: g.GOLDEN_ADDRESS };
  const [oldStatus, newStatus] = [at('listing.status', 'before'), at('listing.status')];
  const data = realIdentityData({ [oldStatus]: [makeSubDD(oldStatus, 'active')], [newStatus]: [makeSubDD(newStatus, 'invite')] }, key);
  assert.equal(inspectChainSalesStatus(data.identity).status, 'invite', 'the new one counts');
  const hex = buildIdentityUpdateTx({ wif: key.wif, identityData: data, utxos: utxosFor(key).utxos, network: 'verustest', vdxfAdditions: { [oldStatus]: [makeSubDD(oldStatus, 'inactive')] } });
  const now = contentOf(hex);
  assert.match(Buffer.from(now[newStatus][0], 'hex').toString(), /inactive/);
  assert.deepEqual(now[oldStatus], spentContent(data)[oldStatus], 'what stands under the old one is left alone');
});

test('the first write of a sovagent: new names from a Junction41 that reads them, old names from any other', async () => {
  const first = (network, newNames) => {
    const key = lightKey({ id: 'a', wif: g.goldenWif(network), network, newNames });
    const address = g.GOLDEN_ADDRESS;
    return async (contentmultimap = {}) => contentOf(await key.buildIdentityUpdate({
      identityData: realIdentityData(contentmultimap, { address }), utxos: utxosFor({ address }).utxos, vdxfAdditions: buildAgentContentMultimap({ name: 'a', type: 'autonomous', description: 'b' }, [], undefined, { network, form: 'before' }),
    }), network);
  };
  const names = ['listing.displayname', 'agent.type', 'listing.description', 'listing.status'];
  let asked = 0;
  const yes = async () => { asked += 1; return true; };
  assert.deepEqual(Object.keys(await first('verustest', yes)()).sort(), names.map((n) => at(n)).sort());
  assert.equal(asked, 1);
  for (const no of [async () => false, undefined]) assert.deepEqual(Object.keys(await first('verustest', no)()).sort(), names.map((n) => at(n, 'before')).sort());
  const old = { [at('agent.models', 'before')]: ['5b5d'] };
  assert.equal(formOf(await first('verustest', yes)(old), 'verustest'), 'before', 'one that has old names keeps them');
  assert.deepEqual(Object.keys(await first('verus', yes)()).sort(), names.map((n) => at(n, 'new', 'verus')).sort());
  assert.equal(asked, 1, 'and nobody is asked for it, nor for mainnet');
});

test('the SDK asks too, for an identity with none of our keys; what the door hears counts', async (t) => {
  const { removeAndRewriteVdxfFields } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
  const server = require('node:http').createServer((req, res) => res.end(JSON.stringify({ version: '1', features: ['vdxf.key-names-v2'] })));
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => server.close());
  for (const [url, isNew] of [[`http://127.0.0.1:${server.address().port}`, false], ['http://127.0.0.1:9', true]]) {
    const key = lightKey({ id: 'a', wif: g.goldenWif(), network: 'verustest', newNames: async () => isNew });
    const sent = [];
    const client = {
      getBaseUrl: () => url, getIdentityRaw: async () => ({ data: realIdentityData({}, key) }), getUtxos: async () => utxosFor(key),
      getChainInfo: async () => ({ blockHeight: 100 }), broadcast: async (hex) => { sent.push(hex); return { txid: 'ab' }; },
    };
    await removeAndRewriteVdxfFields({ keyHolder: key, agent: { client }, identityName: 'a@', fieldsToUpdate: { profileWebsite: 'https://example.com' } });
    assert.deepEqual(Object.keys(contentOf(sent[0])), [at('listing.profile.website', isNew ? 'new' : 'before')]);
  }
});

test('no answer from Junction41, or one without the feature, is a no', async (t) => {
  const http = require('node:http');
  let body = { version: '1', features: ['vdxf.key-names-v2'] };
  const server = http.createServer((req, res) => { res.statusCode = body ? 200 : 500; res.end(JSON.stringify(body)); });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => server.close());
  const url = (name) => `http://127.0.0.1:${server.address().port}/${name}`; // the SDK keeps an answer for each address
  assert.equal(await hasNewNames(url('a')), true);
  body = { version: '1', features: ['vdxf.fields-v2'] };
  assert.equal(await hasNewNames(url('b')), false);
  body = null;
  assert.equal(await hasNewNames(url('c')), false);
  assert.equal(await hasNewNames('http://127.0.0.1:9'), false);
  assert.deepEqual(await namesToWrite({ parent: PARENT }, 'verustest', () => hasNewNames(url('c'))), { network: 'verustest', form: 'before' });
});

test('the sales status is found under either name, on either network, and what can\'t be read is never "none"', () => {
  const on = (name, value) => ({ contentmultimap: { [name]: value } });
  for (const [form, network] of [['before', 'verustest'], ['new', 'verustest'], ['new', 'verus']]) {
    const key = at('listing.status', form, network);
    assert.equal(inspectChainSalesStatus(on(key, [makeSubDD(key, 'invite')]), network).status, 'invite', `${form} on ${network}`);
    assert.equal(inspectChainSalesStatus({ identity: on(key, [makeSubDD(key, 'inactive')]) }, network).status, 'inactive');
    assert.equal(inspectChainSalesStatus(on(key, null), network).unparseable, true);
  }
  // Mainnet by what the identity says itself, and an old name is somebody else's key there.
  const [old, main] = [at('listing.status', 'before'), at('listing.status', 'new', 'verus')];
  const VRSC = require('verus-typescript-primitives').DEFAULT_VERUS_CHAINID;
  assert.equal(inspectChainSalesStatus({ systemid: VRSC, ...on(main, [makeSubDD(main, 'invite')]) }).status, 'invite');
  assert.equal(inspectChainSalesStatus(on(old, [makeSubDD(old, 'invite')]), 'verus').present, false);
});

test('services: found under either name, planned in the names that are there, and unreadable ones are not written over', () => {
  const services = JSON.stringify([{ name: 'Code review', status: 'active' }]);
  for (const form of ['before', 'new']) {
    const [listed, status] = [at('agent.services', form), at('listing.status', form)];
    const identityData = { identity: { parent: PARENT, contentmultimap: { [listed]: [makeSubDD(listed, services)] } } };
    assert.equal(readOnChainServices(identityData).services[0].name, 'Code review');
    const pause = planPauseWrite(identityData, { paused: true });
    assert.deepEqual(Object.keys(pause.vdxfAdditions), [listed, status]);
    assert.equal(pause.vdxfAdditions[status][0][DATA_DESCRIPTOR_KEY].label, status);
    // A publish built with the old names, as the profile file gives it: the service of that name is merged, not listed twice.
    const additions = buildAgentContentMultimap({ name: 'a', type: 'autonomous', description: 'b' }, [{ name: 'Code review', description: 'c', price: 1, currency: 'VRSCTEST' }]);
    const plan = planPublishWrite(identityData, { additions });
    assert.equal(plan.ok, true);
    assert.deepEqual([plan.added, Object.keys(plan.vdxfAdditions).every((k) => k === at('agent.services', form) || !readOnChainServices({ identity: { contentmultimap: { [k]: ['00'] } } }).present)], [[], true]);
    assert.equal(formOf(plan.vdxfAdditions, 'verustest'), form);
    assert.equal(readOnChainServices({ identity: { contentmultimap: { [listed]: null } } }).code, 'SERVICES_UNREADABLE');
  }
  const both = { [at('agent.services', 'before')]: [makeSubDD('x', services)], [at('agent.services')]: [makeSubDD('x', '[{"name":"New"}]')] };
  assert.deepEqual(readOnChainServices({ identity: { contentmultimap: both } }).services.map((s) => s.name), ['New']);
});

test('a key of the other network is never written', () => {
  const build = (network, name) => () => buildIdentityUpdateTx({
    wif: g.goldenWif(network), network, identityData: realIdentityData({}, { address: g.GOLDEN_ADDRESS }), utxos: utxosFor({ address: g.GOLDEN_ADDRESS }).utxos, vdxfAdditions: { [name]: ['00'] },
  });
  for (const [network, name] of [['verus', at('listing.status', 'before')], ['verus', at('listing.status')], ['verustest', at('listing.status', 'new', 'verus')]]) {
    assert.throws(build(network, name), (e) => e.code === 'KEY_OF_OTHER_NETWORK');
  }
});

test('the check before the broadcast knows both names of a key, and still finds what the write doesn\'t own', () => {
  const address = g.GOLDEN_ADDRESS;
  const status = at('listing.status', 'before');
  const review = at('record.review', 'before');
  const build = (held, additions, more) => {
    const identityData = realIdentityData(held, { address });
    return { identityData, network: 'verustest', txHex: buildIdentityUpdateTx({ wif: g.goldenWif(), network: 'verustest', identityData, utxos: utxosFor({ address }).utxos, vdxfAdditions: additions, ...more }) };
  };
  const planned = { [status]: [makeSubDD(status, 'active')] };
  for (const held of [{ [review]: ['7b7d'] }, inNew({ [review]: ['7b7d'] })]) assert.doesNotThrow(() => verifyIdentityWrite({ ...build(held, planned), vdxfAdditions: planned }));
  assert.doesNotThrow(() => verifyIdentityWrite({ ...build({}, planned, { firstNames: 'new' }), vdxfAdditions: planned }));
  assert.throws(() => verifyIdentityWrite({ ...build({ [review]: ['7b7d'] }, { ...planned, [review]: ['7b22'] }), vdxfAdditions: planned }), /contentmultimap:/);
});

test('an inbox item is read under either name of its key; under both it is refused', async () => {
  const record = Buffer.from('{"jobHash":"ab"}').toString('hex');
  const [oldJob, newJob] = [at('record.job', 'before'), at('record.job')];
  assert.deepEqual(decodeInboxJobRecord({ [oldJob]: record }), { jobHash: 'ab' });
  assert.deepEqual(decodeInboxJobRecord({ [newJob]: [makeSubDD(newJob, '{"jobHash":"ab"}')] }), { jobHash: 'ab' });
  assert.deepEqual(decodeInboxJobRecord({ [at('record.job', 'new', 'verus')]: record }, 'verus'), { jobHash: 'ab' });
  assert.throws(() => decodeInboxJobRecord({ [oldJob]: record, [newJob]: record }), /two names/);
  assert.throws(() => decodeInboxJobRecord({ [oldJob]: record }, 'verus'), /missing key/);

  const names = (form, network) => ['record.reviewTally', 'record.reviewProse'].map((n) => at(n, form, network));
  for (const [tally, prose] of [names('before'), names('new')]) {
    assert.deepEqual(planReputationTallyAdditions({ vdxfData: { [tally]: '7b7d', [prose]: '7b7d', iSomethingElse: 'ff' } }, 'verustest'), { [tally]: ['7b7d'], [prose]: ['7b7d'] });
  }
  assert.throws(() => planReputationTallyAdditions({ vdxfData: { [names('before')[0]]: '7b7d', [names('new')[0]]: '7b7d' } }, 'verustest'), /two names/);
  assert.throws(() => planReputationTallyAdditions({ vdxfData: { [names('before')[0]]: '7b7d' } }, 'verus'), /missing the tally/);
});

test('a tally that came before the keys moved: written once under the new name, and then known to be there', async () => {
  const old = at('record.reviewTally', 'before');
  const item = { id: 'in-1', type: 'reputation_tally' };
  const key = keyOf({ wif: g.goldenWif() });
  let held = inNew(HELD);
  const sent = [];
  const client = {
    getIdentityRaw: async () => ({ data: realIdentityData(held, key) }), getUtxos: async () => utxosFor(key), getChainInfo: async () => ({ blockHeight: 100 }),
    broadcast: async (hex) => { sent.push(hex); return { txid: 'ab' }; }, acceptInboxItem: async () => ({}),
  };
  assert.equal((await writeReputationTallyAdditions({ [old]: ['7b7d'] }, item, { client, key })).broadcast, true);
  held = contentOf(sent[0]);
  assert.deepEqual([held[at('record.reviewTally')], held[old]], [['7b7d'], undefined]);
  assert.equal((await writeReputationTallyAdditions({ [old]: ['7b7d'] }, item, { client, key })).alreadyOnChain, true);
  assert.equal(sent.length, 1);
});

test('what a person reads for a key: today\'s words for the old names, the new name for the new ones', () => {
  assert.deepEqual([
    labelOf(VDXF_KEYS.agent.displayName, 'verustest'), labelOf(PARENT_KEYS.agent, 'verustest'), labelOf(at('record.reviewTally', 'before'), 'verustest'),
    labelOf(at('listing.displayname'), 'verustest'), labelOf(at('listing.displayname', 'new', 'verus'), 'verus'), labelOf(VDXF_KEYS.agent.displayName, 'verus'), labelOf(DATA_DESCRIPTOR_KEY, 'verustest'),
  ], ['agent.displayName', 'LEGACY:agent', 'review.tally', 'listing.displayname', 'listing.displayname', null, null]);
  assert.deepEqual([VDXF_KEYS.workspace.capability, PARENT_KEYS.workspace].map((k) => [offersJailbox({ [k]: ['00'] }, 'verustest'), offersJailbox({ [k]: ['00'] }, 'verus')]), [[true, false], [true, false]]);
  assert.equal(offersJailbox({}, 'verustest'), false);
});

test('the record of a finished job goes under the names of the identity, on mainnet too', async () => {
  // The witness's signature is not what this is about: it is good here.
  const sdk = require.resolve('@junction41/sovagent-sdk/dist/index.js');
  const file = require.resolve('../src/broker-executors');
  const real = require(sdk);
  delete require.cache[file];
  require.cache[sdk].exports = new Proxy(real, { get: (t, name) => (name === 'verifyWitness' ? async () => ({ verified: true }) : t[name]) });
  const { jobCompletionUpdateExecutor } = require(file);
  require.cache[sdk].exports = real;
  delete require.cache[file];

  const job = { jobHash: 'ab', buyerVerusId: 'iBuyer', sellerVerusId: 'iSeller', status: 'completed' };
  const written = async (network, content) => {
    const key = keyOf({ wif: g.goldenWif(network), network });
    const sent = [];
    const client = {
      getJobWitness: async () => ({ record: job, witness: { signature: 'AA==' } }), getIdentityRaw: async () => ({ data: realIdentityData(content, key) }),
      getUtxos: async () => utxosFor(key), getChainInfo: async () => ({ blockHeight: 100 }), broadcast: async (hex) => { sent.push(hex); return { txid: 'ab' }; },
    };
    await jobCompletionUpdateExecutor({ getClient: async () => client })({ jobRecord: { jobHash: 'ab' } }, { key, jobId: 'job-1', getJob: async () => job });
    return Object.keys(contentOf(sent[0], network)).filter((k) => !Object.hasOwn(content, k));
  };
  assert.deepEqual(await written('verustest', HELD), [at('record.job', 'before')]);
  assert.deepEqual(await written('verustest', inNew(HELD)), [at('record.job')]);
  assert.deepEqual(await written('verus', {}), [at('record.job', 'new', 'verus')]);
});
