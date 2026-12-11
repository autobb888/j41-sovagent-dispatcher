'use strict';
/**
 * Chain always wins (owner decision 2026-12-11): the dispatcher's price and pause write the sovagent's on-chain
 * services entry. These tests stub the identity read, the tx builder and J41; nothing touches a network.
 */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { VDXF_KEYS, DATA_DESCRIPTOR_KEY, makeSubDD } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const {
  SERVICES_KEY,
  STATUS_KEY,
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
    getUtxos: async () => { calls.push('getUtxos'); return { utxos: [{ txid: '22'.repeat(32), vout: 1, satoshis: 50000 }] }; },
    getChainInfo: async () => { calls.push('getChainInfo'); return { blockHeight: 500 }; },
    broadcast: async (hex) => { calls.push(`broadcast:${hex}`); return { txid: 'ab'.repeat(32) }; },
    ...over,
  };
  return client;
}

test('the write builds from the identity it read, merges (never clears), and broadcasts once', async () => {
  const id = identityWith([dispatcherService()]);
  const client = stubClient(id);
  let built;
  const out = await writeIdentityUpdate({
    client,
    wif: 'placeholder-not-a-key',
    network: 'verustest',
    plan: (identityData) => planReprice(identityData, { name: 'Code review', priceText: '2' }),
    buildIdentityUpdateTx: (args) => { built = args; return 'cafe'; },
    expiryForIdentity: (tip) => tip + 200,
  });
  assert.equal(out.written, true);
  assert.equal(out.txid, 'ab'.repeat(32));
  assert.equal(built.identityData, id, 'built from the same identity read');
  assert.notEqual(built.clearContentmultimap, true, 'never clears the contentmultimap');
  assert.equal(built.expiryHeight, 700);
  assert.equal(built.network, 'verustest');
  assert.deepEqual(Object.keys(built.vdxfAdditions), [SERVICES_KEY]);
  assert.deepEqual(client.calls, ['getIdentityRaw', 'getUtxos', 'getChainInfo', 'broadcast:cafe']);
});

test('the merge keeps every other key and DD entry as read (the SDK rule, stubbed)', async () => {
  // The merge rule of buildIdentityUpdateTx (vendored SDK 2.16.1): existing keys are copied, the additions replace
  // their own keys. This stub applies that rule; the next test runs the real builder.
  const id = identityWith([dispatcherService()]);
  const client = stubClient(id);
  let merged;
  await writeIdentityUpdate({
    client,
    wif: 'placeholder-not-a-key',
    network: 'verustest',
    plan: (identityData) => planPauseWrite(identityData, { paused: true }),
    buildIdentityUpdateTx: ({ identityData, vdxfAdditions, clearContentmultimap }) => {
      merged = {};
      if (!clearContentmultimap) for (const [k, v] of Object.entries(identityData.identity.contentmultimap)) merged[k] = v;
      for (const [k, v] of Object.entries(vdxfAdditions)) merged[k] = v;
      return 'beef';
    },
    expiryForIdentity: () => 1,
  });
  assert.deepEqual(merged[REVIEW_KEY], id.identity.contentmultimap[REVIEW_KEY]);
  assert.equal(merged[REVIEW_KEY], id.identity.contentmultimap[REVIEW_KEY], 'the very value read, not a re-encoding');
  assert.equal(merged[K.displayName], id.identity.contentmultimap[K.displayName]);
});

test('real SDK builder: every other key and value is carried byte-for-byte; only the written keys change', async () => {
  // Vendored SDK 2.16.1 buildIdentityUpdateTx with a throwaway key generated here (never stored). The identity output
  // of the signed tx is decoded and compared, as serialized bytes, with the identity it was built from.
  const utxolib = require('@bitgo/utxo-lib');
  const prim = require('verus-typescript-primitives');
  const { buildIdentityUpdateTx } = require('@junction41/sovagent-sdk/dist/identity/update.js');
  const net = utxolib.networks.verustest;
  const kp = utxolib.ECPair.makeRandom({ network: net });
  const R = kp.getAddress();
  const parent = 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq';
  const base = identityWith([dispatcherService({ name: 'A' }), dispatcherService({ name: 'B', modelPricing: [{ model: 'm' }] })]);
  const idJson = {
    version: 3, flags: 0, minimumsignatures: 1, primaryaddresses: [R], parent, name: 'throwaway', contentmap: {},
    contentmultimap: base.identity.contentmultimap,
    revocationauthority: parent, recoveryauthority: parent, systemid: parent, timelock: 0,
  };
  const before = prim.Identity.fromJson(idJson);
  const scriptHex = prim.IdentityScript.fromIdentity(before).toBuffer().toString('hex');
  const identityData = { identity: idJson, prevOutput: { txid: '11'.repeat(32), vout: 0, scriptHex, value: 0 }, blockHeight: 10 };
  const client = stubClient(identityData, { getUtxos: async () => ({ utxos: [{ txid: '22'.repeat(32), vout: 0, satoshis: 50000, address: R }] }) });
  let hex;
  client.broadcast = async (h) => { hex = h; return { txid: 'ab'.repeat(32) }; };
  await writeIdentityUpdate({
    client, wif: kp.toWIF(), network: 'verustest',
    plan: (d) => planPauseWrite(d, { paused: true }),
    buildIdentityUpdateTx,
    expiryForIdentity: (tip) => tip + 200,
  });
  const tx = utxolib.Transaction.fromHex(hex, net);
  const script = new prim.IdentityScript();
  script.fromBuffer(tx.outs[0].script);
  const afterCmm = script.getIdentity().toJson().contentmultimap;
  const priorScript = new prim.IdentityScript();
  priorScript.fromBuffer(Buffer.from(scriptHex, 'hex'));
  const beforeCmm = priorScript.getIdentity().toJson().contentmultimap; // the prior output, as serialized bytes
  assert.deepEqual(Object.keys(afterCmm).sort(), Object.keys(beforeCmm).sort(), 'no key dropped, none added');
  for (const k of Object.keys(beforeCmm)) {
    if (k === SERVICES_KEY || k === STATUS_KEY) continue;
    assert.deepEqual(afterCmm[k], beforeCmm[k], `${k} carried byte-for-byte`);
  }
  assert.notDeepEqual(afterCmm[SERVICES_KEY], beforeCmm[SERVICES_KEY]);
  assert.notDeepEqual(afterCmm[STATUS_KEY], beforeCmm[STATUS_KEY]);
  // The written services value is the DataDescriptor the plan built (its content is checked in the plan tests).
  const svcText = Buffer.from(afterCmm[SERVICES_KEY][0], 'hex').toString('utf8');
  assert.match(svcText, /"status":"inactive"/);
  assert.match(svcText, /"modelPricing":\[\{"model":"m"\}\]/);
  assert.doesNotMatch(svcText, /"status":"active"/);
});

test('a refused plan reads no UTXOs and broadcasts nothing', async () => {
  const client = stubClient(identityWith([dispatcherService()]));
  await assert.rejects(
    writeIdentityUpdate({
      client, wif: 'x', network: 'verustest',
      plan: (d) => planReprice(d, { name: 'Code review', priceText: '0' }),
      buildIdentityUpdateTx: () => { throw new Error('must not build'); },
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
      client, wif: 'x', network: 'verustest',
      plan: (d) => planReprice(d, { name: 'Code review', priceText: '2' }),
      buildIdentityUpdateTx: () => { throw new Error('must not build'); },
      expiryForIdentity: () => 1,
    }),
    (err) => err.code === 'NO_UTXOS',
  );
  assert.equal(client.calls.some((c) => c.startsWith('broadcast')), false);
});

test('nothing to write broadcasts nothing', async () => {
  const client = stubClient(identityWith([dispatcherService()]));
  const out = await writeIdentityUpdate({
    client, wif: 'x', network: 'verustest',
    plan: (d) => planReprice(d, { name: 'Code review', priceText: '0.50' }),
    buildIdentityUpdateTx: () => { throw new Error('must not build'); },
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
  assert.match(lines[0], /"A" is already listed/);

  const failing = { async registerService() { throw Object.assign(new Error('nope'), { statusCode: 400, code: 'VALIDATION_ERROR' }); } };
  withChainListedServices(failing, () => {});
  await assert.rejects(failing.registerService({ name: 'B' }), /nope/);
});

test('finalize and the setup flows route service registration through the CHAIN_SOURCED tolerance', () => {
  const fs = require('node:fs');
  const cli = fs.readFileSync('src/cli.js', 'utf8');
  const fin = cli.slice(cli.indexOf(".command('finalize <agent-id>')"), cli.indexOf(".command('recover <agent-id>')"));
  const wrap = fin.indexOf('withChainListedServices(agent)');
  assert.ok(wrap > 0 && wrap < fin.indexOf('finalizeOnboarding({'), 'wrapped before the SDK finalize runs');
  assert.equal((cli.match(/await profileAgent\.registerService\(svc\)/g) || []).length, 0, 'setup flows use registerServiceOrChainListed');
  assert.equal((cli.match(/registerServiceOrChainListed\(profileAgent, svc\)/g) || []).length, 2);
});

test('no dispatcher identity write clears the contentmultimap', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const dir = path.join(__dirname, '..', 'src');
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.js'))) {
    const text = fs.readFileSync(path.join(dir, f), 'utf8');
    assert.doesNotMatch(text, /clearContentmultimap\s*:\s*true/, `${f} must never clear the contentmultimap`);
  }
});

test('the CHAIN_SOURCED hint names the on-chain commands for that listing', () => {
  const { chainSourcedHint } = require('../src/onchain-listing');
  const lines = chainSourcedHint('agent-1', { id: 'svc-9' }).join('\n');
  assert.match(lines, /service-price agent-1 svc-9 --price <amount> --yes/);
  assert.match(lines, /deactivate agent-1/);
});
