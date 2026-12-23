'use strict';
/**
 * Chain always wins (owner decision 2026-12-11): the dispatcher's price and pause write the sovagent's on-chain
 * services entry. These tests stub the identity read and J41; identity writes are built and signed for real with a key
 * generated in the test (never stored) and decoded back. Nothing touches a network.
 */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { VDXF_KEYS, DATA_DESCRIPTOR_KEY, makeSubDD } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const {
  readOnChainServices,
  parsePriceText,
  priceRuleError,
  planReprice,
  planPauseWrite,
  writeIdentityUpdate,
  isChainSourcedError,
  registerServiceOrChainListed,
} = require('../src/onchain-listing');

const K = VDXF_KEYS.agent;
const { services: SERVICES_KEY, status: STATUS_KEY } = K;

/** The exact shape the dispatcher's finalize publishes (buildServiceFromOptions + serializeServiceArray). */
function dispatcherService(over = {}) {
  return {
    name: 'Code review',
    status: 'active',
    description: 'Reviews code.',
    category: 'development',
    pricing: [{ currency: 'VRSCTEST', amount: '0.50' }, { currency: 'VRSCTEST', amount: '0.5' }],
    turnaround: '1h',
    paymentTerms: 'prepay',
    privateMode: false,
    sovguard: true,
    resolutionWindow: 60,
    ...over,
  };
}

const REVIEW_KEY = VDXF_KEYS.review.record; // a key this write does not own (reviews, kept as read)
function identityWith(services, extra = {}) {
  const cmm = {
    [K.displayName]: [makeSubDD(K.displayName, 'Tester')],
    [K.status]: [makeSubDD(K.status, 'active')],
    [REVIEW_KEY]: [makeSubDD(REVIEW_KEY, '{"review":"kept"}'), 'deadbeef'],
    ...extra,
  };
  if (services !== undefined) cmm[SERVICES_KEY] = [makeSubDD(SERVICES_KEY, JSON.stringify(services))];
  return {
    identity: { name: 'tester', primaryaddresses: ['RTestOnly'], minimumsignatures: 1, contentmultimap: cmm },
    prevOutput: { txid: '11'.repeat(32), vout: 0, scriptHex: '00', value: 0 },
    blockHeight: 100,
  };
}

function writtenServices(additions) {
  const values = additions[SERVICES_KEY];
  assert.equal(values.length, 1);
  const dd = values[0][DATA_DESCRIPTOR_KEY];
  assert.equal(dd.label, SERVICES_KEY);
  return JSON.parse(dd.objectdata.message);
}

// ── reading ────────────────────────────────────────────────────────────────

test('reads the services entry as the SDK writes it, as hex objectdata, and as raw hex', () => {
  const svc = [dispatcherService()];
  assert.deepEqual(readOnChainServices(identityWith(svc)).services, svc);

  const hexDd = identityWith(undefined, { [SERVICES_KEY]: [{ [DATA_DESCRIPTOR_KEY]: { version: 1, flags: 0, objectdata: Buffer.from(JSON.stringify(svc)).toString('hex') } }] });
  assert.deepEqual(readOnChainServices(hexDd).services, svc);

  const raw = identityWith(undefined, { [SERVICES_KEY]: [Buffer.from(JSON.stringify(svc[0])).toString('hex')] });
  assert.deepEqual(readOnChainServices(raw).services, svc, 'a single object is one service');

  const none = readOnChainServices(identityWith(undefined));
  assert.equal(none.ok, true);
  assert.equal(none.present, false);
  assert.deepEqual(none.services, []);
});

test('the LAST value of the services key is the current one', () => {
  const old = makeSubDD(SERVICES_KEY, JSON.stringify([dispatcherService({ name: 'Old' })]));
  const cur = makeSubDD(SERVICES_KEY, JSON.stringify([dispatcherService({ name: 'Current' })]));
  const id = identityWith(undefined, { [SERVICES_KEY]: [old, cur] });
  assert.deepEqual(readOnChainServices(id).services.map((s) => s.name), ['Current']);
});

test('an unreadable services entry fails closed', () => {
  for (const bad of [makeSubDD(SERVICES_KEY, 'not json'), makeSubDD(SERVICES_KEY, '"text"'), 42]) {
    const r = readOnChainServices(identityWith(undefined, { [SERVICES_KEY]: [bad] }));
    assert.equal(r.ok, false);
    assert.equal(r.code, 'SERVICES_UNREADABLE');
  }
  const r = readOnChainServices({});
  assert.equal(r.ok, false);
  assert.equal(r.code, 'IDENTITY_UNREADABLE');
});

// ── the price rule ─────────────────────────────────────────────────────────

test('a price is a plain decimal of up to 8 places', () => {
  assert.deepEqual(parsePriceText(' 0.50 '), { ok: true, text: '0.50', value: 0.5 });
  assert.deepEqual(parsePriceText(2), { ok: true, text: '2', value: 2 });
  for (const bad of ['', 'abc', '-1', '1e3', '.5', '5.', '01', '0.123456789', null, undefined, NaN, -1]) {
    const r = parsePriceText(bad);
    assert.equal(r.ok, false, `refuses ${String(bad)}`);
    assert.equal(r.code, 'SERVICE_PRICE_INVALID');
  }
});

test('0 is a price only for an API endpoint or a dataset; otherwise at least 0.0001', () => {
  assert.equal(priceRuleError(0, 'api-endpoint'), null);
  assert.equal(priceRuleError(0, 'dataset'), null);
  for (const type of ['agent', 'gpu-rental', undefined, null, 'bogus']) {
    assert.equal(priceRuleError(0, type).code, 'SERVICE_PRICE_ZERO_NOT_ALLOWED', `0 refused for ${type}`);
  }
  assert.equal(priceRuleError(0.00009, 'agent').code, 'SERVICE_PRICE_TOO_LOW');
  assert.equal(priceRuleError(0.00009, 'dataset').code, 'SERVICE_PRICE_TOO_LOW');
  assert.equal(priceRuleError(0.0001, 'agent'), null);
});

// ── reprice plan ───────────────────────────────────────────────────────────

test('reprice carries every other field of the entry and every other service; the duplicate price follows', () => {
  const target = dispatcherService({
    serviceType: 'api-endpoint',
    modelPricing: [{ model: 'm', inputTokenRate: 1, outputTokenRate: 2 }],
    refundPolicy: { policy: 'fixed' },
    futureField: { nested: [1, 2] },
    pricing: [
      { currency: 'VRSCTEST', amount: '0.50' },
      { currency: 'VRSCTEST', amount: '0.5' },
      { currency: 'USD', amount: '3' },
      { currency: 'VRSCTEST', amount: '0.7' },
    ],
  });
  const other = dispatcherService({ name: 'Other', pricing: [{ currency: 'VRSCTEST', amount: '0.50' }] });
  const id = identityWith([other, target]);
  const before = JSON.parse(JSON.stringify(id));

  const plan = planReprice(id, { name: 'Code review', priceText: '2' });
  assert.equal(plan.ok, true);
  assert.deepEqual(Object.keys(plan.vdxfAdditions), [SERVICES_KEY], 'only the services key is written');
  const after = writtenServices(plan.vdxfAdditions);
  assert.deepEqual(after[0], other, 'the other service is carried as it is');
  const { pricing, ...rest } = after[1];
  const { pricing: _p, ...restBefore } = target;
  assert.deepEqual(rest, restBefore, 'every non-price field is carried');
  assert.deepEqual(pricing, [
    { currency: 'VRSCTEST', amount: '2' },
    { currency: 'VRSCTEST', amount: '2' },
    { currency: 'USD', amount: '3' },
    { currency: 'VRSCTEST', amount: '0.7' },
  ]);
  assert.deepEqual(id, before, 'the identity read is not mutated');
});

test('a legacy price field follows the edit and keeps its type', () => {
  const legacy = { name: 'Legacy', status: 'active', price: 1, currency: 'VRSCTEST', pricing: [{ currency: 'VRSCTEST', price: 1 }] };
  const plan = planReprice(identityWith([legacy]), { name: 'Legacy', priceText: '1.5' });
  const [svc] = writtenServices(plan.vdxfAdditions);
  assert.equal(svc.price, 1.5);
  assert.deepEqual(svc.pricing, [{ currency: 'VRSCTEST', price: 1.5 }]);
});

test('an entry with no pricing list gets one in the listing currency, or the edit is refused', () => {
  const bare = { name: 'Bare', status: 'active' };
  const ok = planReprice(identityWith([bare]), { name: 'Bare', priceText: '3', listingCurrency: 'VRSCTEST' });
  assert.deepEqual(writtenServices(ok.vdxfAdditions)[0].pricing, [{ currency: 'VRSCTEST', amount: '3' }]);
  const refused = planReprice(identityWith([bare]), { name: 'Bare', priceText: '3' });
  assert.equal(refused.ok, false);
  assert.equal(refused.code, 'SERVICE_CURRENCY_UNKNOWN');
});

test('the same price (as a number) writes nothing', () => {
  const plan = planReprice(identityWith([dispatcherService()]), { name: 'Code review', priceText: '0.5' });
  assert.equal(plan.ok, true);
  assert.equal(plan.vdxfAdditions, null);
  assert.equal(plan.unchanged, true);
});

test('a name the identity does not list is NOT_ON_CHAIN', () => {
  const plan = planReprice(identityWith([dispatcherService()]), { name: 'Missing', priceText: '1' });
  assert.equal(plan.ok, false);
  assert.equal(plan.code, 'NOT_ON_CHAIN');
});

test('reprice applies the zero rule by the entry type, else the listing type, before anything is written', () => {
  const agentSvc = dispatcherService();
  const r = planReprice(identityWith([agentSvc]), { name: 'Code review', priceText: '0' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'SERVICE_PRICE_ZERO_NOT_ALLOWED');

  const byListing = planReprice(identityWith([agentSvc]), { name: 'Code review', priceText: '0', listingType: 'dataset' });
  assert.equal(byListing.ok, true, 'an entry with no serviceType takes the listing type');

  const entryWins = planReprice(identityWith([dispatcherService({ serviceType: 'agent' })]), { name: 'Code review', priceText: '0', listingType: 'dataset' });
  assert.equal(entryWins.code, 'SERVICE_PRICE_ZERO_NOT_ALLOWED', 'the entry type wins over the listing type');

  const api = planReprice(identityWith([dispatcherService({ serviceType: 'api-endpoint' })]), { name: 'Code review', priceText: '0' });
  assert.equal(api.ok, true);
  assert.deepEqual(writtenServices(api.vdxfAdditions)[0].pricing[0], { currency: 'VRSCTEST', amount: '0' });
});

test('an unreadable services entry refuses the reprice', () => {
  const id = identityWith(undefined, { [SERVICES_KEY]: [makeSubDD(SERVICES_KEY, '{broken')] });
  const r = planReprice(id, { name: 'Code review', priceText: '1' });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'SERVICES_UNREADABLE');
});

// ── pause plan ─────────────────────────────────────────────────────────────

test('pause writes the agent status and every active service inactive, in ONE set of additions', () => {
  const svcs = [
    dispatcherService({ name: 'A' }),
    dispatcherService({ name: 'B', status: 'deprecated' }),
    dispatcherService({ name: 'C', status: undefined }),
  ];
  delete svcs[2].status;
  const plan = planPauseWrite(identityWith(svcs), { paused: true });
  assert.equal(plan.ok, true);
  assert.deepEqual(Object.keys(plan.vdxfAdditions).sort(), [SERVICES_KEY, STATUS_KEY].sort());
  assert.equal(plan.vdxfAdditions[STATUS_KEY][0][DATA_DESCRIPTOR_KEY].objectdata.message, 'inactive');
  const after = writtenServices(plan.vdxfAdditions);
  assert.deepEqual(after.map((s) => s.status), ['inactive', 'deprecated', 'inactive']);
  assert.deepEqual(plan.changed, ['A', 'C']);
  assert.deepEqual([...plan.onChainNames].sort(), ['A', 'B', 'C']);
  const { status: _s, ...restA } = after[0];
  const { status: _s2, ...restBefore } = svcs[0];
  assert.deepEqual(restA, restBefore, 'pause carries every other field');
});

test('unpause sets inactive services active, never a retired one', () => {
  const svcs = [dispatcherService({ name: 'A', status: 'inactive' }), dispatcherService({ name: 'B', status: 'deprecated' })];
  const plan = planPauseWrite(identityWith(svcs, { [K.status]: [makeSubDD(K.status, 'inactive')] }), { paused: false, writeStatus: true });
  assert.equal(plan.vdxfAdditions[STATUS_KEY][0][DATA_DESCRIPTOR_KEY].objectdata.message, 'active');
  assert.deepEqual(writtenServices(plan.vdxfAdditions).map((s) => s.status), ['active', 'deprecated']);
});

test('unpause with writeStatus false writes only the services; keepServices writes only the status', () => {
  const svcs = [dispatcherService({ name: 'A', status: 'inactive' })];
  const servicesOnly = planPauseWrite(identityWith(svcs), { paused: false, writeStatus: false });
  assert.deepEqual(Object.keys(servicesOnly.vdxfAdditions), [SERVICES_KEY]);
  const statusOnly = planPauseWrite(identityWith(svcs), { paused: true, keepServices: true });
  assert.deepEqual(Object.keys(statusOnly.vdxfAdditions), [STATUS_KEY]);
});

test('nothing to change writes nothing', () => {
  const plan = planPauseWrite(identityWith([dispatcherService({ status: 'active' })]), { paused: false, writeStatus: false });
  assert.equal(plan.ok, true);
  assert.equal(plan.vdxfAdditions, null);
});

test('pause with an unreadable services entry fails closed unless the services are kept', () => {
  const id = identityWith(undefined, { [SERVICES_KEY]: [makeSubDD(SERVICES_KEY, '{broken')] });
  assert.equal(planPauseWrite(id, { paused: true }).code, 'SERVICES_UNREADABLE');
  assert.equal(planPauseWrite(id, { paused: true, keepServices: true }).ok, true);
});

// ── the write ──────────────────────────────────────────────────────────────

function stubClient(identityData, over = {}) {
  const calls = [];
  const client = {
    calls,
    getIdentityRaw: async () => { calls.push('getIdentityRaw'); return { data: identityData }; },
    getUtxos: async () => { calls.push('getUtxos'); return { utxos: [{ txid: '22'.repeat(32), vout: 1, satoshis: 5_000_000 }] }; },
    getChainInfo: async () => { calls.push('getChainInfo'); return { blockHeight: 500 }; },
    broadcast: async (hex) => { calls.push(`broadcast:${hex}`); return { txid: 'ab'.repeat(32) }; },
    ...over,
  };
  return client;
}

const { testKey, randomZAddress, realIdentityData, identityOfTx, utxosFor } = require('./helpers/real-identity');
const { keyOf } = require('./helpers/key-of');
const idUpdate = require('../src/identity-update');
const noBuild = keyOf({ wif: 'x' }, { buildIdentityUpdate: async () => { throw new Error('must not build'); } });

/** identityWith's contentmultimap on a real identity (generated key), optionally with a private address. */
function realWith(services, opts = {}) {
  const key = testKey();
  const data = realIdentityData(identityWith(services).identity.contentmultimap, key, opts);
  return { key, data };
}

function realClient(data, key, over = {}) {
  const client = stubClient(data, { getUtxos: async () => { client.calls.push('getUtxos'); return utxosFor(key); }, ...over });
  client.broadcast = async (hex) => { client.calls.push('broadcast'); client.hex = hex; return { txid: 'ab'.repeat(32) }; };
  return client;
}

test('the write builds from the identity it read, merges (never clears), and broadcasts once', async () => {
  const { key, data } = realWith([dispatcherService()]);
  const client = realClient(data, key);
  let built;
  const out = await writeIdentityUpdate({
    client,
    key: keyOf(key, { buildIdentityUpdate: (args) => { built = args; return keyOf(key).buildIdentityUpdate(args); } }),
    plan: (identityData) => planReprice(identityData, { name: 'Code review', priceText: '2' }),
    expiryForIdentity: (tip) => tip + 200,
  });
  assert.equal(out.written, true);
  assert.equal(out.txid, 'ab'.repeat(32));
  assert.equal(built.identityData, data, 'built from the same identity read');
  assert.notEqual(built.clearContentmultimap, true, 'never clears the contentmultimap');
  assert.equal(built.expiryHeight, 700);
  assert.deepEqual(Object.keys(built).sort(), ['expiryHeight', 'identityData', 'utxos', 'vdxfAdditions'], 'the handle has the key and the network');
  assert.deepEqual(Object.keys(built.vdxfAdditions), [SERVICES_KEY]);
  assert.deepEqual(client.calls, ['getIdentityRaw', 'getUtxos', 'getChainInfo', 'broadcast']);
});

test('the default builder is the guarded one, and the SDK module now hands it out', () => {
  const sdkUpdate = require('@junction41/sovagent-sdk/dist/identity/update.js');
  const sdkIndex = require('@junction41/sovagent-sdk/dist/index.js');
  assert.equal(sdkUpdate.buildIdentityUpdateTx, idUpdate.buildIdentityUpdateTx, 'SDK-internal writes go through the guard');
  assert.equal(sdkIndex.buildIdentityUpdateTx, idUpdate.buildIdentityUpdateTx);
  assert.equal(typeof idUpdate.sdkBuildIdentityUpdateTx, 'function');
  assert.notEqual(idUpdate.sdkBuildIdentityUpdateTx, idUpdate.buildIdentityUpdateTx);
});

test('every write path keeps the private address and every other key byte-for-byte (real builder)', async () => {
  // A key generated here (never stored), a random z-address belonging to no one. Price and pause plans both run.
  const z = randomZAddress();
  for (const plan of [
    (d) => planPauseWrite(d, { paused: true }),
    (d) => planPauseWrite(d, { paused: false }),
    (d) => planReprice(d, { name: 'Alpha', priceText: '3' }),
  ]) {
    const { key, data } = realWith([dispatcherService({ name: 'Alpha', status: 'inactive' }), dispatcherService({ name: 'Bravo', modelPricing: [{ model: 'm' }] })], { privateaddress: z });
    const client = realClient(data, key);
    const out = await writeIdentityUpdate({ client, key: keyOf(key), plan, expiryForIdentity: (tip) => tip + 200 });
    assert.equal(out.written, true);
    const after = identityOfTx(client.hex);
    const before = idUpdate.decodeIdentityScriptHex(data.prevOutput.scriptHex).toJson();
    assert.equal(after.privateaddress, z, 'the private address survives');
    for (const f of ['primaryaddresses', 'minimumsignatures', 'revocationauthority', 'recoveryauthority', 'flags', 'timelock', 'parent', 'name']) {
      assert.deepEqual(after[f], before[f], `${f} carried`);
    }
    const owned = new Set(Object.keys(out.planned.vdxfAdditions));
    assert.deepEqual(Object.keys(after.contentmultimap).sort(), Object.keys(before.contentmultimap).sort(), 'no key dropped, none added');
    for (const k of Object.keys(before.contentmultimap)) {
      if (!owned.has(k)) assert.deepEqual(after.contentmultimap[k], before.contentmultimap[k], `${k} carried byte-for-byte`);
    }
    const svcText = Buffer.from(after.contentmultimap[SERVICES_KEY][0], 'hex').toString('utf8');
    assert.match(svcText, /"modelPricing":\[\{"model":"m"\}\]/);
  }
});

// SDK 2.16.1's builder dropped the private address and the guard refused it. SDK 2.18's carries it, so the guard (which
// compares the identity spent with the one built) lets the write through, private address kept.
test('the vendored SDK builder keeps a private address, and the guard lets that write through', async () => {
  const { key, data } = realWith([dispatcherService()], { privateaddress: randomZAddress() });
  const client = realClient(data, key);
  const r = await writeIdentityUpdate({
    client, key: keyOf(key, { buildIdentityUpdate: async (args) => idUpdate.sdkBuildIdentityUpdateTx({ ...args, wif: key.wif, network: 'verustest' }) }),
    plan: (d) => planPauseWrite(d, { paused: true }),
    expiryForIdentity: (tip) => tip + 200,
  });
  assert.equal(r.written, true);
  assert.equal(client.calls.includes('broadcast'), true);
});

test('a builder that changes anything the write does not own is refused (mutant builders)', async () => {
  // Each mutant feeds the SDK builder (which builds from the identity JSON) an altered JSON; the guard compares the
  // signed output with the output being spent, so every alteration is caught.
  const mutants = {
    'drops a key it does not own': (j) => { delete j.contentmultimap[REVIEW_KEY]; },
    'rewrites a key it does not own': (j) => { j.contentmultimap[K.displayName] = [makeSubDD(K.displayName, 'Other')]; },
    'changes the revocation authority': (j) => { j.revocationauthority = 'iLbUN8TFvMZR9uaZYY1qBmL99bJE2uYdad'; },
    'changes the recovery authority': (j) => { j.recoveryauthority = 'iLbUN8TFvMZR9uaZYY1qBmL99bJE2uYdad'; },
    'changes the flags': (j) => { j.flags = 2; },
    'changes the minimum signatures': (j) => { j.minimumsignatures = 2; j.primaryaddresses = [...j.primaryaddresses, j.primaryaddresses[0]]; },
  };
  for (const [label, mutate] of Object.entries(mutants)) {
    const { key, data } = realWith([dispatcherService()]);
    const client = realClient(data, key);
    const mutantBuilder = async (args) => {
      const identity = JSON.parse(JSON.stringify(args.identityData.identity));
      mutate(identity);
      return idUpdate.sdkBuildIdentityUpdateTx({ ...args, wif: key.wif, network: 'verustest', identityData: { ...args.identityData, identity } });
    };
    await assert.rejects(
      writeIdentityUpdate({
        client, key: keyOf(key, { buildIdentityUpdate: mutantBuilder }),
        plan: (d) => planPauseWrite(d, { paused: true }),
        expiryForIdentity: (tip) => tip + 200,
      }),
      (err) => err.code === 'IDENTITY_WRITE_REFUSED',
      label,
    );
    assert.equal(client.calls.includes('broadcast'), false, `${label}: nothing broadcast`);
  }
});

test('the guarded builder refuses to clear, a non-primary key, and an identity JSON that is not the output spent', () => {
  const { key, data } = realWith([dispatcherService()]);
  const args = { wif: key.wif, identityData: data, utxos: utxosFor(key).utxos, network: 'verustest', vdxfAdditions: {} };
  assert.throws(() => idUpdate.buildIdentityUpdateTx({ ...args, clearContentmultimap: true }), (e) => e.code === 'IDENTITY_WRITE_REFUSED');
  assert.throws(() => idUpdate.buildIdentityUpdateTx({ ...args, wif: testKey().wif }), /not a primary address/);
  const other = { ...data, identity: { ...data.identity, name: 'someoneelse' } };
  assert.throws(() => idUpdate.buildIdentityUpdateTx({ ...args, identityData: other }), /do not match/);
  assert.throws(() => idUpdate.buildIdentityUpdateTx({ ...args, identityData: { ...data, prevOutput: { ...data.prevOutput, scriptHex: '00' } } }),
    (e) => e.code === 'IDENTITY_UNREADABLE');
});

test('the guarded builder owns only the keys given, and the authorities only when given', () => {
  const { key, data } = realWith([dispatcherService()], { privateaddress: randomZAddress() });
  const args = { wif: key.wif, identityData: data, utxos: utxosFor(key).utxos, network: 'verustest' };
  const newAuth = 'iLbUN8TFvMZR9uaZYY1qBmL99bJE2uYdad';
  const hex = idUpdate.buildIdentityUpdateTx({ ...args, vdxfAdditions: { [STATUS_KEY]: [makeSubDD(STATUS_KEY, 'inactive')] }, revocationauthority: newAuth });
  const after = identityOfTx(hex);
  assert.equal(after.revocationauthority, newAuth);
  assert.equal(after.recoveryauthority, data.identity.recoveryauthority);
  assert.equal(after.privateaddress, data.identity.privateaddress);
  // A new key (one the identity did not have) sorts into place and is owned by the write.
  const NEW_KEY = VDXF_KEYS.agent.description;
  const hex2 = idUpdate.buildIdentityUpdateTx({ ...args, vdxfAdditions: { [NEW_KEY]: [makeSubDD(NEW_KEY, 'new')] } });
  assert.ok(identityOfTx(hex2).contentmultimap[NEW_KEY]);
});

test('a refused plan reads no UTXOs and broadcasts nothing', async () => {
  const client = stubClient(identityWith([dispatcherService()]));
  await assert.rejects(
    writeIdentityUpdate({
      client, key: noBuild,
      plan: (d) => planReprice(d, { name: 'Code review', priceText: '0' }),
      expiryForIdentity: () => 1,
    }),
    (err) => err.code === 'SERVICE_PRICE_ZERO_NOT_ALLOWED',
  );
  assert.deepEqual(client.calls, ['getIdentityRaw']);
});

test('no UTXOs is an error with nothing broadcast', async () => {
  const client = stubClient(identityWith([dispatcherService()]), { getUtxos: async () => ({ utxos: [] }) });
  await assert.rejects(
    writeIdentityUpdate({
      client, key: noBuild,
      plan: (d) => planReprice(d, { name: 'Code review', priceText: '2' }),
      expiryForIdentity: () => 1,
    }),
    (err) => err.code === 'NO_UTXOS',
  );
  assert.equal(client.calls.some((c) => c.startsWith('broadcast')), false);
});

test('nothing to write broadcasts nothing', async () => {
  const client = stubClient(identityWith([dispatcherService()]));
  const out = await writeIdentityUpdate({
    client, key: noBuild,
    plan: (d) => planReprice(d, { name: 'Code review', priceText: '0.50' }),
    expiryForIdentity: () => 1,
  });
  assert.equal(out.written, false);
  assert.deepEqual(client.calls, ['getIdentityRaw']);
});

// ── J41's 409 ──────────────────────────────────────────────────────────────

test('CHAIN_SOURCED is recognised from the SDK error', () => {
  assert.equal(isChainSourcedError({ statusCode: 409, code: 'CHAIN_SOURCED' }), true);
  assert.equal(isChainSourcedError({ statusCode: 409, code: 'CONFLICT' }), false);
  assert.equal(isChainSourcedError({ statusCode: 400, code: 'CHAIN_SOURCED' }), false);
  assert.equal(isChainSourcedError(null), false);
});

test('finalize: a 409 CHAIN_SOURCED on POST /v1/me/services is "already listed"', async () => {
  const conflict = Object.assign(new Error('chain'), { statusCode: 409, code: 'CHAIN_SOURCED' });
  const agent = { registerService: async () => { throw conflict; } };
  assert.deepEqual(await registerServiceOrChainListed(agent, { name: 'A' }), { listed: 'chain' });

  const ok = { registerService: async () => ({ id: 's1' }) };
  assert.deepEqual(await registerServiceOrChainListed(ok, { name: 'A' }), { listed: 'api', result: { id: 's1' } });

  const other = Object.assign(new Error('boom'), { statusCode: 500, code: 'INTERNAL' });
  await assert.rejects(registerServiceOrChainListed({ registerService: async () => { throw other; } }, { name: 'A' }), /boom/);
});

test('finalize: the agent handed to the SDK treats CHAIN_SOURCED as already listed', async () => {
  const { withChainListedServices } = require('../src/onchain-listing');
  const lines = [];
  const conflict = Object.assign(new Error('chain'), { statusCode: 409, code: 'CHAIN_SOURCED' });
  const agent = { calls: 0, async registerService() { this.calls++; throw conflict; } };
  withChainListedServices(agent, (l) => lines.push(l));
  assert.deepEqual(await agent.registerService({ name: 'A' }), { alreadyListed: true });
  assert.equal(agent.calls, 1, 'the original POST ran once, with the agent as this');
  assert.match(lines[0], /already listed from your identity's on-chain services: A/);

  // The step before this one registered it: J41 answers this for the seller's own listings only.
  const twice = { async registerService() { throw Object.assign(new Error('twice'), { statusCode: 409, code: 'DUPLICATE_LISTING_NAME' }); } };
  assert.deepEqual(await withChainListedServices(twice, () => {}).registerService({ name: 'A' }), { alreadyListed: true });

  const failing = { async registerService() { throw Object.assign(new Error('nope'), { statusCode: 400, code: 'VALIDATION_ERROR' }); } };
  withChainListedServices(failing, () => {});
  await assert.rejects(failing.registerService({ name: 'B' }), /nope/);
});

test('finalize and the setup flows route service registration through the CHAIN_SOURCED tolerance', () => {
  const fs = require('node:fs');
  const cli = fs.readFileSync('src/cli.js', 'utf8');
  // Each agent that the SDK's finalize gets is wrapped: `agent` of the finalize command where it is made, the others in place.
  assert.match(cli, /const agent = withChainListedServices\(sessionOf\(keys\)\);/);
  const given = [...cli.matchAll(/finalizeOnboarding\(\{\s*agent(?:: ([^\n]*))?,/g)].map((m) => m[1] || 'agent');
  assert.deepEqual(given.map((g) => g.split('(')[0]).sort(), ['agent', 'withChainListedServices', 'withChainListedServices']);
  assert.equal((cli.match(/await profileAgent\.registerService\(svc\)/g) || []).length, 0, 'setup flows use registerServiceOrChainListed');
  assert.equal((cli.match(/registerServiceOrChainListed\(profileAgent, svc\)/g) || []).length, 2);
});

test('no dispatcher identity write clears the contentmultimap, but `keys move`, which the builder checks', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = path.join(__dirname, '..', 'src');
  const clears = fs.readdirSync(dir, { recursive: true }).filter((n) => n.endsWith('.js') && /clearContentmultimap\s*:\s*true/.test(fs.readFileSync(path.join(dir, n), 'utf8')));
  assert.deepEqual(clears, ['keys-move.js']);
});

test('the CHAIN_SOURCED hint names the on-chain commands for that listing', () => {
  const { chainSourcedHint } = require('../src/onchain-listing');
  const lines = chainSourcedHint('agent-1', { id: 'svc-9' }).join('\n');
  assert.match(lines, /service-price agent-1 svc-9 --price <amount> --yes/);
  assert.match(lines, /deactivate agent-1/);
});

// ── owner-decisions round, final review B-I3 ───────────────────────────────

test('B-I3 / owner 12-12: the price ceiling: 1,000,000 is the highest price written; 400 digits is refused', () => {
  const { MAX_SERVICE_PRICE } = require('../src/onchain-listing');
  assert.equal(MAX_SERVICE_PRICE, 1000000);
  assert.ok(Number.isSafeInteger(MAX_SERVICE_PRICE * 1e8), 'the ceiling is an exact number of satoshis');
  assert.equal(parsePriceText('1000000').ok, true);
  assert.equal(parsePriceText('1000000.00000000').ok, true);
  assert.equal(parsePriceText('999999.99999999').ok, true);
  for (const bad of ['1000000.00000001', '1000001', '90000000', '9'.repeat(400), 1e30]) {
    const r = parsePriceText(bad);
    assert.equal(r.ok, false, String(bad).slice(0, 20));
    assert.equal(r.code, typeof bad === 'number' ? 'SERVICE_PRICE_INVALID' : 'SERVICE_PRICE_TOO_HIGH');
    if (typeof bad !== 'number') assert.equal(r.message, 'The price must be at most 1,000,000.');
  }
});

test('B-I3: reprice refuses a price above the ceiling, and an entry J41 would not list, before anything is written', () => {
  const ok = dispatcherService();
  assert.equal(planReprice(identityWith([ok]), { name: ok.name, priceText: '9'.repeat(400) }).code, 'SERVICE_PRICE_TOO_HIGH');
  assert.equal(planReprice(identityWith([ok]), { name: ok.name, priceText: '1000001' }).code, 'SERVICE_PRICE_TOO_HIGH');
  assert.equal(planReprice(identityWith([ok]), { name: ok.name, priceText: '1000000' }).ok, true);
  const long = dispatcherService({ name: 'Long one', description: 'd'.repeat(2001) });
  const r = planReprice(identityWith([long]), { name: 'Long one', priceText: '2' });
  assert.equal(r.code, 'SERVICE_OUTSIDE_LIMITS');
  assert.match(r.message, /description must be at most 2000 characters/);
  const nul = dispatcherService({ name: 'Nul one', category: 'dev\u0000' });
  assert.equal(planReprice(identityWith([nul]), { name: 'Nul one', priceText: '2' }).code, 'SERVICE_TEXT_NUL');
  // Another service being outside the limits does not block this one's reprice.
  assert.equal(planReprice(identityWith([ok, long]), { name: ok.name, priceText: '2' }).ok, true);
});

test('B-I3: the dispatcher\'s limits are J41\'s (wt-j41-ar src/indexer/service-limits.ts)', () => {
  const { SERVICE_TEXT_LIMITS, serviceLimitsError } = require('../src/onchain-listing');
  assert.deepEqual(SERVICE_TEXT_LIMITS, {
    name: { min: 3, max: 100 }, description: { min: 0, max: 2000 }, category: { min: 0, max: 50 },
    turnaround: { min: 0, max: 50 }, currency: { min: 0, max: 20 },
  });
  // The primary currency is the first pricing entry's, as J41 reads it; a second currency is not limited.
  assert.equal(serviceLimitsError({ name: 'abc', pricing: [{ currency: 'C'.repeat(21), amount: '1' }] }).field, 'currency');
  assert.equal(serviceLimitsError({ name: 'abc', pricing: [{ currency: 'VRSC', amount: '1' }, { currency: 'C'.repeat(34), amount: '1' }] }), null);
  assert.equal(serviceLimitsError({ name: 'abc', currency: 'C'.repeat(21) }).field, 'currency');
  // A NUL anywhere in the entry (a nested field or a key), which J41's jsonb columns cannot store either.
  assert.equal(serviceLimitsError({ name: 'abc', modelPricing: [{ model: 'm\u0000' }] }).code, 'SERVICE_TEXT_NUL');
  assert.equal(serviceLimitsError({ name: 'abc', ['k\u0000']: 1 }).code, 'SERVICE_TEXT_NUL');
  assert.equal(serviceLimitsError({ name: 'abc', description: '', category: null }), null);
});

// ── final fix wave (owner-decisions round): lane B minors ───────────────────

test('B-m1: a pricing entry that holds both price and amount gets both; the price is read as J41 reads it (price first)', () => {
  const both = dispatcherService({ name: 'Both fields', pricing: [{ currency: 'VRSCTEST', price: '1', amount: '9' }] });
  const r = planReprice(identityWith([both]), { name: 'Both fields', priceText: '3' });
  assert.equal(r.ok, true);
  assert.deepEqual(writtenServices(r.vdxfAdditions)[0].pricing, [{ currency: 'VRSCTEST', price: '3', amount: '3' }]);
  // J41 lists `price` (1), so repricing to 1 changes nothing even though `amount` says 9.
  const same = planReprice(identityWith([both]), { name: 'Both fields', priceText: '1' });
  assert.equal(same.vdxfAdditions, null);
  // The usual shapes are written as before.
  const amountOnly = planReprice(identityWith([dispatcherService({ pricing: [{ currency: 'VRSCTEST', amount: '0.5' }] })]), { name: 'Code review', priceText: '3' });
  assert.deepEqual(writtenServices(amountOnly.vdxfAdditions)[0].pricing, [{ currency: 'VRSCTEST', amount: '3' }]);
  const priceOnly = planReprice(identityWith([dispatcherService({ pricing: [{ currency: 'VRSCTEST', price: 0.5 }] })]), { name: 'Code review', priceText: '3' });
  assert.deepEqual(writtenServices(priceOnly.vdxfAdditions)[0].pricing, [{ currency: 'VRSCTEST', price: 3 }]);
});

test('B-m3: a status is read as J41 reads it: any case, trimmed; activate brings back "Inactive"', () => {
  const svcs = [dispatcherService({ name: 'Mixed case', status: 'Inactive' }), dispatcherService({ name: 'Spaced', status: ' INACTIVE ' }), dispatcherService({ name: 'Retired', status: 'Deprecated' })];
  const up = planPauseWrite(identityWith(svcs), { paused: false });
  assert.deepEqual(up.changed, ['Mixed case', 'Spaced']);
  assert.deepEqual(writtenServices(up.vdxfAdditions).map((s) => s.status), ['active', 'active', 'Deprecated']);
  const down = planPauseWrite(identityWith([dispatcherService({ name: 'Shouting', status: 'ACTIVE' }), dispatcherService({ name: 'Empty', status: '' })]), { paused: true });
  assert.deepEqual(down.changed, ['Shouting', 'Empty']);
});

test('B-m4: the CHAIN_SOURCED hint names service-remove, says deactivate pauses the whole sovagent, and points to My Services', () => {
  const { chainSourcedHint } = require('../src/onchain-listing');
  const lines = chainSourcedHint('agent-1', { id: 'svc-9', name: 'Code review' }).join('\n');
  assert.match(lines, /service-remove agent-1 "Code review" --yes/);
  assert.match(lines, /pause the whole sovagent and every service: j41-dispatcher deactivate agent-1/);
  assert.match(lines, /My Services page \("Edit on chain"\)/);
  assert.doesNotMatch(lines, /Profile page/);
});

test('B-m5 and lane C M-7: the planned-command file warns before the command; the menu retires, it does not delete', () => {
  const fs = require('fs');
  const path = require('path');
  const cli = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
  assert.match(cli, /fs\.writeFileSync\(cmdPath, `\$\{VDXF_CMD_WARNING\}\$\{commandStr\}\\n`\);/);
  const warning = /const VDXF_CMD_WARNING = \[([\s\S]*?)\]\.join/.exec(cli)[1];
  assert.match(warning, /# WARNING: do not run this by hand/);
  assert.match(warning, /REPLACES the identity\\'s whole content map/);
  for (const line of warning.split('\n').map((l) => l.trim()).filter((l) => l.startsWith("'") && l !== "'',")) assert.match(line, /^'#/, 'every warning line is a shell comment');
  const tui = fs.readFileSync(path.join(__dirname, '../src/dashboard.js'), 'utf8');
  assert.doesNotMatch(tui, /Service deleted|Delete "\$\{svc\.name\}"|Select service to delete|Delete a service/);
  assert.match(tui, /Service retired \(J41 keeps the listing as deprecated; it is never deleted\)/);
});

// ── owner change 12-12, fix round 1 (I-2): the ceiling on the dashboard's API listing paths ─────────────────────────

test('I-2: priceCeilingError refuses a price above 1,000,000 (text or number, or not finite) and lets the rest through', () => {
  const { priceCeilingError } = require('../src/onchain-listing');
  for (const ok of ['1000000', '0.5', 1000000, ' 999999.99999999 ', '0', 'abc', '']) assert.equal(priceCeilingError(ok), null, String(ok));
  for (const bad of ['1000001', '1000000.00000001', 1e7, '9'.repeat(400), Infinity]) {
    const r = priceCeilingError(bad);
    assert.equal(r && r.code, 'SERVICE_PRICE_TOO_HIGH', String(bad).slice(0, 20));
    assert.equal(r.message, 'The price must be at most 1,000,000.');
  }
});

test('I-2 wiring: the dashboard\'s "Add" and "Edit" service paths refuse a price above the ceiling before any write', () => {
  const src = require('fs').readFileSync(require('path').join(__dirname, '../src/dashboard.js'), 'utf8');
  const add = src.indexOf("message: 'Price:', default: '0.5'");
  const addWrite = src.indexOf('await agent.registerService({', add);
  const addCheck = src.indexOf('priceCeilingError(svcPrice)', add);
  assert.ok(add > -1 && addCheck > add && addCheck < addWrite, 'add: the check sits between the price prompt and registerService');
  const edit = src.indexOf("name: 'newPrice', message: 'Price:'");
  const editWrite = src.indexOf('await agent.client.updateService(svc.id, updatePayload);', edit);
  const editCheck = src.indexOf('priceCeilingError(newPrice)', edit);
  assert.ok(edit > -1 && editCheck > edit && editCheck < editWrite, 'edit: the check sits between the price prompt and updateService');
});

test('fix round 2 (N-3): one reading of a pricing entry, `price` first then `amount` (as J41): the ceiling follows `price`', () => {
  const { everyPriceError } = require('../src/onchain-listing');
  const err = everyPriceError({ name: 'Both', pricing: [{ currency: 'VRSC', amount: '5', price: '2000000' }] });
  assert.equal(err && err.code, 'SERVICE_PRICE_TOO_HIGH');
  assert.equal(everyPriceError({ name: 'Both', pricing: [{ currency: 'VRSC', amount: '2000000', price: '5' }] }), null);
});

test('fix round 2 (review note): priceCeilingError reads the text as the dashboard sends it (parseFloat)', () => {
  const { priceCeilingError } = require('../src/onchain-listing');
  assert.equal(priceCeilingError('1000001abc') && priceCeilingError('1000001abc').code, 'SERVICE_PRICE_TOO_HIGH');
  assert.equal(priceCeilingError(' 1000000 '), null);
});
