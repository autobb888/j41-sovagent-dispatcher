'use strict';
// Stage 1C Task 6: the seller runtime the running dispatcher starts per agent that sells by contract. It publishes the
// intake binding at start, answers a contract.requested webhook from the listing on its own identity (the chain wins),
// and the CLI routes every contract.* webhook to it.
// cli.js resolves the dispatcher's folder from the home directory when it loads: sandbox it first, or the runtime test
// would write into the live dispatcher's agents folder.
const TEST_HOME = require('node:fs').mkdtempSync(require('node:path').join(require('node:os').tmpdir(), 'j41-runtime-test-'));
process.env.HOME = TEST_HOME;
require('node:os').homedir = () => TEST_HOME;
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createContractRuntime, sellsByContract, sellerListing } = require('../src/access-contract-runtime');
const { SERVICES_KEY } = require('../src/onchain-listing');
const { termsFromFlags } = require('../src/access-contract-terms');
const { parseContractTerms, termsHash } = require('@junction41/sovagent-sdk/dist/contracts/terms.js');
const { makeSubDD } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const { testKey } = require('./helpers/real-identity');
const { makeContractRequest } = require('./helpers/contract-fixtures');
const kc = require('../src/access-contract-keycheck');

const SELLER = 'iL8d9bavSDDCMTm8UDY2NrkbWCo5DDvvvH';
const BUYER = 'iG711VyeYrRLBWoH88yMQuB6XFrB6TY2Km';
const FEE = 'RFgbPkbeFADR2tMk6sAW9teTKtzTbWnTMT';
const NOW = Math.floor(Date.now() / 1000);

const RAW_TERMS = termsFromFlags({ modes: 'metered_term', unit: 'token', price: '0.0001', terms: '30:1', capacity: '3/2', tokenizer: 'j41-utf8-4', minDeposit: '0.0001' }).raw;
const TERMS = parseContractTerms(RAW_TERMS, 'model');
const ENTRY = { name: 'duskseek', description: 'A model', serviceType: 'api-endpoint', pricing: [{ currency: 'VRSCTEST', price: '0.1' }], status: 'active', contractTerms: RAW_TERMS };
const identityWith = (services) => ({ data: { identity: { name: 'seller', identityaddress: SELLER,
  contentmultimap: { [SERVICES_KEY]: [makeSubDD(SERVICES_KEY, JSON.stringify(services))] } } } });

function fakeClient({ sellerKey, buyerKey }) {
  const records = new Map();
  const calls = { bindings: [], answers: [], lists: 0 };
  const fail = { putKeyBinding: false };
  const entry = (h, primaries, who) => ({ height: h, identity: { primaryaddresses: primaries, minimumsignatures: 1, revocationauthority: who, recoveryauthority: who } });
  return {
    records, calls, fail,
    getChainInfo: async () => ({ blockHeight: 1360000 }),
    getIdentityHistory: async ({ identity }) => ({ data: { history: [entry(1000, [identity === BUYER ? buyerKey.address : sellerKey.address], identity)] } }),
    getService: async (id) => (id === 'svc-1' ? { id, name: 'duskseek' } : null),
    getIdentityRaw: async (iaddr) => (iaddr === SELLER ? identityWith([ENTRY]) : null),
    putKeyBinding: async (b) => { if (fail.putKeyBinding) throw new Error('Junction41 is down'); calls.bindings.push(b); return { ok: true }; },
    listContracts: async (q) => { calls.lists += 1; return [...records.values()].filter((r) => r.state === q.state); },
    getKeyBinding: async () => { throw new Error('not used'); },
    getContract: async (id) => records.get(id),
    acceptContract: async (id, body) => { calls.answers.push({ id, body }); return { id }; },
  };
}

test('sellsByContract: only an identity whose services carry contract terms', () => {
  assert.equal(sellsByContract(identityWith([ENTRY]).data), true);
  const { contractTerms, ...plain } = ENTRY;
  assert.equal(sellsByContract(identityWith([plain]).data), false);
  assert.equal(sellsByContract({ identity: { contentmultimap: {} } }), false);
});

test('sellerListing reads the terms, hash, SovGuard switch and pay addresses from the seller\'s own identity', async () => {
  const sellerKey = testKey();
  const client = fakeClient({ sellerKey, buyerKey: testKey() });
  const l = await sellerListing({ client, iAddress: SELLER, payAddresses: [SELLER, sellerKey.address], listingId: 'svc-1' });
  assert.equal(l.termsHash, termsHash(TERMS));
  assert.equal(l.terms.capacity.maxContracts, 3);
  assert.deepEqual(l.payAddresses, [SELLER, sellerKey.address]);
  assert.equal(l.sovguard, false);
  assert.equal(await sellerListing({ client, iAddress: SELLER, payAddresses: [SELLER], listingId: 'svc-2' }), null);
  const named = client.getService;
  client.getService = async (id) => ({ id, name: 'not-on-chain' });
  assert.equal(await sellerListing({ client, iAddress: SELLER, payAddresses: [SELLER], listingId: 'svc-1' }), null, 'named, but not on chain');
  client.getService = named;
  client.getIdentityRaw = async () => identityWith([{ ...ENTRY, sovguard: true }]);
  assert.equal((await sellerListing({ client, iAddress: SELLER, payAddresses: [SELLER], listingId: 'svc-1' })).sovguard, true);
  client.getIdentityRaw = async () => identityWith([{ ...ENTRY, contractTerms: undefined }]);
  assert.equal(await sellerListing({ client, iAddress: SELLER, payAddresses: [SELLER], listingId: 'svc-1' }), null);
});

test('the runtime publishes its intake binding at start and answers a request end to end', async () => {
  const sellerKey = testKey();
  const buyerKey = testKey();
  const client = fakeClient({ sellerKey, buyerKey });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-'));
  const rt = createContractRuntime({
    iAddress: SELLER, address: sellerKey.address, wif: sellerKey.wif, network: 'verustest', agentDir: dir,
    keystore: { isUnlocked: () => false }, client, chainvue: kc.j41Source(client), now: () => NOW,
  });
  await rt.first;
  assert.equal(client.calls.bindings.length, 1);
  assert.match(client.calls.bindings[0].binding, new RegExp(`^J41-KEY-V2\\|intake\\|j41-seal-v2\\|${SELLER}\\|-\\|1\\|`));
  const intake = await require('../src/access-contract-intake').currentIntake({ store: rt.intakeStore, seller: SELLER, now: NOW });
  const req = await makeContractRequest({ buyer: BUYER, buyerKey, seller: SELLER, sellerIntakePub: intake.keypair.pub, listing: 'svc-1',
    termsHash: termsHash(TERMS), pay: sellerKey.address, feePay: FEE, ts: NOW });
  client.records.set(req.record.id, req.record);
  assert.deepEqual(await rt.onContractEvent('contract.requested', req.record.id), { ok: true, action: 'accepted' });
  assert.equal(client.calls.answers.length, 1);
  rt.store.update(req.nonce, (r) => { r.counters.calls = 9; });
  rt.stop();
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'contracts', `${req.nonce}.json`), 'utf8'));
  assert.equal(onDisk.state, 'accepted');
  assert.equal(onDisk.counters.calls, 9, 'stop flushes what is pending (R16)');
});

test('the runtime retires an old intake epoch only once its successor is 2 hours old', async () => {
  const sellerKey = testKey();
  const client = fakeClient({ sellerKey, buyerKey: testKey() });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-'));
  let t = NOW;
  const ticks = [];
  const rt = createContractRuntime({
    iAddress: SELLER, address: sellerKey.address, wif: sellerKey.wif, network: 'verustest', agentDir: dir,
    keystore: { isUnlocked: () => false }, client, chainvue: {}, now: () => t,
    setIntervalFn: (fn, ms) => { ticks.push([fn, ms]); return { unref() {} }; }, clearIntervalFn: () => {},
  });
  await rt.first;
  assert.ok(ticks.some(([, ms]) => ms === 10_000), 'the store flushes every 10 s');
  const intakeTick = ticks.find(([, ms]) => ms === require('../src/access-contract-intake').REFRESH_MS)[0];
  const intakeMod = require('../src/access-contract-intake');
  t += intakeMod.EPOCH_SECONDS;
  await intakeTick();
  assert.deepEqual(rt.intakeStore.epochs().map((e) => e.epoch), [1, 2], 'epoch 1 is kept while requests may still name it');
  t += 2 * 3600 - 1;
  await intakeTick();
  assert.deepEqual(rt.intakeStore.epochs().map((e) => e.epoch), [1, 2]);
  t += 1;
  await intakeTick();
  assert.deepEqual(rt.intakeStore.epochs().map((e) => e.epoch), [2]);
  rt.stop();
});

test('review 9: an epoch is retired 2 hours after its successor was first published, not created', async () => {
  const sellerKey = testKey();
  const client = fakeClient({ sellerKey, buyerKey: testKey() });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-'));
  let t = NOW;
  const ticks = [];
  const rt = createContractRuntime({
    iAddress: SELLER, address: sellerKey.address, wif: sellerKey.wif, network: 'verustest', agentDir: dir,
    keystore: { isUnlocked: () => false }, client, chainvue: {}, now: () => t,
    setIntervalFn: (fn, ms) => { ticks.push([fn, ms]); return { unref() {} }; }, clearIntervalFn: () => {},
    setTimeoutFn: () => ({ unref() {} }),
  });
  await rt.first;
  const intakeMod = require('../src/access-contract-intake');
  const intakeTick = ticks.find(([, ms]) => ms === intakeMod.REFRESH_MS)[0];
  t += intakeMod.EPOCH_SECONDS;
  client.fail.putKeyBinding = true; // epoch 2 is made, but its binding cannot be published
  await intakeTick();
  t += 3 * 3600;
  await intakeTick();
  assert.deepEqual(rt.intakeStore.epochs().map((e) => e.epoch), [1, 2], 'no buyer can know epoch 2 yet: epoch 1 stays');
  client.fail.putKeyBinding = false;
  await intakeTick();
  t += 2 * 3600 - 1;
  await intakeTick();
  assert.deepEqual(rt.intakeStore.epochs().map((e) => e.epoch), [1, 2]);
  t += 1;
  await intakeTick();
  assert.deepEqual(rt.intakeStore.epochs().map((e) => e.epoch), [2]);
  rt.stop();
});

test('review 7: the runtime reconciles at start and every 5 minutes', async () => {
  const sellerKey = testKey();
  const buyerKey = testKey();
  const client = fakeClient({ sellerKey, buyerKey });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-'));
  const ticks = [];
  const rt = createContractRuntime({
    iAddress: SELLER, address: sellerKey.address, wif: sellerKey.wif, network: 'verustest', agentDir: dir,
    keystore: { isUnlocked: () => false }, client, chainvue: kc.j41Source(client), now: () => NOW,
    setIntervalFn: (fn, ms) => { ticks.push([fn, ms]); return { unref() {} }; }, clearIntervalFn: () => {},
    setTimeoutFn: () => ({ unref() {} }),
  });
  await rt.first;
  assert.equal(client.calls.lists, 1, 'one reconcile at start, after the intake binding is published');
  const intake = await require('../src/access-contract-intake').currentIntake({ store: rt.intakeStore, seller: SELLER, now: NOW });
  const req = await makeContractRequest({ buyer: BUYER, buyerKey, seller: SELLER, sellerIntakePub: intake.keypair.pub, listing: 'svc-1',
    termsHash: termsHash(TERMS), pay: sellerKey.address, feePay: FEE, ts: NOW });
  client.records.set(req.record.id, { ...req.record, seller: SELLER });
  const every = ticks.find(([, ms]) => ms === 5 * 60_000);
  assert.ok(every, 'a 5-minute reconcile timer');
  await every[0]();
  assert.equal(client.calls.answers.length, 1, 'the missed request is answered');
  rt.stop();
});

test('the CLI starts a runtime for a selling agent, through its session client, and routes every contract webhook to it', async () => {
  process.env.NODE_ENV = 'test';
  const { handleWebhookEvent, ensureContractRuntime } = require('../src/cli.js');
  const sellerKey = testKey();
  const client = fakeClient({ sellerKey, buyerKey: testKey() });
  const state = { agents: [], _testAgentSession: { client }, emitEvent: () => {} };
  const agentInfo = { id: `rt-test-${process.pid}`, wif: sellerKey.wif, iAddress: SELLER, address: sellerKey.address };
  fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher', 'agents', agentInfo.id), { recursive: true });
  const { contractTerms, ...plain } = ENTRY;
  assert.equal(ensureContractRuntime(state, agentInfo, identityWith([plain])), false, 'no terms on chain: no runtime');
  assert.equal(ensureContractRuntime(state, agentInfo, identityWith([ENTRY])), true);
  assert.equal(ensureContractRuntime(state, agentInfo, identityWith([ENTRY])), false, 'once per agent');
  const rt = state.contractRuntimes.get(agentInfo.id);
  await rt.first;
  assert.equal(client.calls.bindings.length, 1, 'the intake binding went out through the session client');
  rt.stop();
  const seen = [];
  state.agents.push(agentInfo);
  state.contractRuntimes.set(agentInfo.id, { onContractEvent: async (ev, id) => { seen.push([ev, id]); return { ok: true }; } });
  const events = ['contract.requested', 'contract.topup', 'contract.accepted', 'contract.refused', 'contract.active', 'contract.paused',
    'contract.suspended', 'contract.expired_unpaid', 'contract.extended', 'contract.ended', 'contract.settled'];
  for (const ev of events) await handleWebhookEvent(state, agentInfo.id, { event: ev, data: { contractId: 'c-1', nonce: 'n', state: 'x' } });
  assert.deepEqual(seen, events.map((ev) => [ev, 'c-1']));
  await handleWebhookEvent(state, agentInfo.id, { event: 'contract.requested', data: {} });
  assert.equal(seen.length, events.length, 'no contract id, no call');
});

test('the start command starts the runtimes, the profile sync starts new ones, and shutdown flushes them', () => {
  const cli = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8');
  const afterServer = cli.slice(cli.indexOf('state._webhookServer = startWebhookServer('), cli.indexOf('state._webhookServer = startWebhookServer(') + 600);
  assert.match(afterServer, /startContractRuntimes\(state\)/);
  const sync = cli.slice(cli.indexOf('// ── Profile sync'), cli.indexOf("'ProfileSync'"));
  assert.match(sync, /ensureContractRuntime\(state, agentInfo, idRaw\)/);
  const shutdown = cli.slice(cli.indexOf('async function gracefulShutdown(signal) {'), cli.indexOf('// Watchdog: shutdown MUST terminate the process.'));
  assert.match(shutdown, /for \(const rt of \(state\.contractRuntimes \|\| new Map\(\)\)\.values\(\)\)[\s\S]*rt\.stop\(\)/);
});

test('task 8: the runtime serves sealed calls through its store; an unknown nonce is 404', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-'));
  const sellerKey = testKey();
  const rt = createContractRuntime({ iAddress: SELLER, address: sellerKey.address, wif: sellerKey.wif, network: 'verustest', agentDir: dir,
    keystore: { isUnlocked: () => false }, client: new Proxy({}, { get: (_, k) => (k === 'then' ? undefined : async () => []) }),
    upstreamConfig: () => ({ endpointUrl: 'https://model.example/v1' }),
    setIntervalFn: () => ({ unref() {} }), clearIntervalFn: () => {}, setTimeoutFn: () => ({ unref() {} }), clearTimeoutFn: () => {} });
  assert.equal(typeof rt.serve, 'function');
  const res = { status: null, writeHead(s) { this.status = s; }, end() {}, write() {} };
  await rt.serve('ab'.repeat(32), 'x\n', res);
  assert.equal(res.status, 404);
  rt.stop();
});
