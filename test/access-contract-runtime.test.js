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
  // 1F: the owner's dispute commands reach the runtime's engine.
  assert.deepEqual(rt.disputes(), []);
  await assert.rejects(rt.answerDispute('c-none', 'accept'), (e) => e.code === 'unknown_contract');
  rt.stop();
  const seen = [];
  state.agents.push(agentInfo);
  state.contractRuntimes.set(agentInfo.id, { onContractEvent: async (ev, id) => { seen.push([ev, id]); return { ok: true }; } });
  const events = ['contract.requested', 'contract.topup', 'contract.accepted', 'contract.refused', 'contract.active', 'contract.paused',
    'contract.suspended', 'contract.expired_unpaid', 'contract.extended', 'contract.ended', 'contract.settled',
    'contract.disputed', 'contract.dispute_resolved']; // 1F
  for (const ev of events) await handleWebhookEvent(state, agentInfo.id, { event: ev, data: { contractId: 'c-1', nonce: 'n', state: 'x' } });
  assert.deepEqual(seen, events.map((ev) => [ev, 'c-1']));
  await handleWebhookEvent(state, agentInfo.id, { event: 'contract.requested', data: {} });
  assert.equal(seen.length, events.length, 'no contract id, no call');
});

test('the CLI gives each agent one contract store, shared by its seller runtime and its buyer engine; contract webhooks reach both sides', async () => {
  process.env.NODE_ENV = 'test';
  const cli = require('../src/cli.js');
  const sellerKey = testKey();
  const client = fakeClient({ sellerKey, buyerKey: testKey() });
  const agentInfo = { id: `fd-test-${process.pid}`, wif: sellerKey.wif, iAddress: SELLER, address: sellerKey.address };
  const state = { agents: [agentInfo, { id: 'no-key' }], _testAgentSession: { client }, emitEvent: () => {} };
  fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher', 'agents', agentInfo.id), { recursive: true });
  const fd = cli.createHarnessFrontDoor(state, () => {});
  assert.equal(cli.ensureContractRuntime(state, agentInfo, identityWith([ENTRY])), true);
  const rt = state.contractRuntimes.get(agentInfo.id);
  await rt.first;
  const cx = state.contractContexts.for(agentInfo.id);
  assert.equal(rt.store, cx.store, 'the seller runtime uses the agent\'s one store');
  assert.equal(fd.fleet.engine('no-key'), null, 'an agent without a key cannot buy');
  assert.deepEqual(fd.agentIds(), [agentInfo.id], 'nor counts as the only agent a harness can buy as');
  assert.ok(fd.fleet.engine(agentInfo.id), 'an agent with a key can');
  const nonce = 'ab'.repeat(32);
  cx.store.create(nonce, { role: 'buyer', step: 'done', outcome: 'active', state: 'active', seller: 'iSeller', listing: 'svc-1', mode: 'pass', budget: '1' });
  assert.deepEqual(fd.fleet.listContracts().map((r) => [r.agentId, r.nonce]), [[agentInfo.id, nonce]], 'the buyer engine reads the same store');
  // Owner round: the engine reads the owner's public-reviews setting from config.toml.
  const cfgDir = path.join(TEST_HOME, '.j41', 'dispatcher');
  fs.writeFileSync(path.join(cfgDir, 'config.toml'), '[contracts]\npublic_reviews = false\n');
  require('../src/config-loader.js').invalidateConfigCache();
  const ended = 'cd'.repeat(32);
  cx.store.create(ended, { role: 'buyer', step: 'done', outcome: 'active', state: 'ended', endedAt: 1, id: 'c-ended', seller: 'iSeller', listing: 'svc-1', mode: 'metered_term', budget: '1' });
  await fd.fleet.sendReviewsDue();
  assert.equal(cx.store.get(ended).review.optedOut, true, 'off in config.toml: the review is not sent');
  fs.rmSync(path.join(cfgDir, 'config.toml'));
  require('../src/config-loader.js').invalidateConfigCache();
  let stops = 0;
  const realStop = cx.store.stop;
  cx.store.stop = () => { stops += 1; return realStop.call(cx.store); };
  // An event the front door makes itself reaches the harness's log once (cli.js hands it the bus, not its own path back in).
  const { harness } = await fd.registry.addHarness({ name: `wired-${process.pid}` });
  // 2B Task 5: data is bought now (with its datasetId); compute is not, so it is refused at once.
  await fd.approvals.submit(harness.id, { kind: 'compute', seller: SELLER, listingId: 'svc-1', mode: 'pass', term: 30, budget: '1' });
  assert.deepEqual(fd.events.list(harness.id).map((e) => e.type), ['request.refused']);
  rt.stop();
  assert.equal(stops, 0, 'the seller runtime does not stop the shared store (its 10 s flush goes on for the buyer side)');
  assert.ok(cx.store.get(nonce), 'stopping the seller runtime leaves the shared store working');
  cx.store.stop = realStop;
  state.contractContexts.stop();

  const seen = [];
  state._frontDoor = { onContractEvent: async (agentId, ev, id) => { seen.push([agentId, ev, id]); return { ok: true }; } };
  state.contractRuntimes.set(agentInfo.id, { onContractEvent: async () => ({ ok: true }) });
  await cli.handleWebhookEvent(state, agentInfo.id, { event: 'contract.active', data: { contractId: 'c-9', nonce: 'n', state: 'active' } });
  assert.deepEqual(seen, [[agentInfo.id, 'contract.active', 'c-9']]);
  await cli.handleWebhookEvent(state, agentInfo.id, { event: 'contract.active', data: {} });
  assert.equal(seen.length, 1, 'no contract id, no call');
});

test('an agent\'s contract wallet pays through its session and holds new sends while the change is unconfirmed', async () => {
  process.env.NODE_ENV = 'test';
  const cli = require('../src/cli.js');
  const agentInfo = { id: `wallet-test-${process.pid}` };
  const sent = [];
  const state = { agents: [agentInfo], _testAgentSession: { sendMultiPayment: async (outputs) => { sent.push(outputs); return 'f'.repeat(64); } } };
  const w = cli.agentContractWallet(state, agentInfo);
  assert.equal(w.pending(), null, 'nothing pending: free to send');
  await assert.rejects(w.send([{ address: 'not-an-address', amount: 1 }]), /PAY_OUTPUTS_MALFORMED/);
  assert.equal(sent.length, 0, 'malformed outputs: nothing sent');
  const outputs = [{ address: 'RQ2bHbfnQBztrUEHC2ZY3s6bbBeBsTnFVZ', amount: 1 }, { address: 'RQ2bHbfnQBztrUEHC2ZY3s6bbBeBsTnFVZ', amount: 0.05 }];
  assert.equal(await w.send(outputs), 'f'.repeat(64));
  assert.deepEqual(sent, [outputs]);
  const p = cli.loadWalletPending(agentInfo.id);
  assert.equal(p.txid, 'f'.repeat(64));
  assert.equal(p.amount, 1.05);
  assert.equal(w.pending().txid, 'f'.repeat(64), 'a fresh send holds the next one');
});

test('the start command mounts the front door\'s routes and starts it; shutdown stops it and the shared stores', () => {
  const cli = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8');
  const start = cli.slice(cli.indexOf('const frontDoor = createHarnessFrontDoor('), cli.indexOf('state.emitEvent = (type, data) => controlApi.bus.emit(type, data);'));
  assert.match(start, /harnessByToken: frontDoor\.registry\.byToken/);
  assert.match(start, /routes: frontDoor\.routes/);
  assert.match(start, /frontDoor\.start\(\)/);
  const shutdown = cli.slice(cli.indexOf('async function gracefulShutdown(signal) {'), cli.indexOf('// Watchdog: shutdown MUST terminate the process.'));
  assert.match(shutdown, /state\._frontDoor\.stop\(\)/);
  assert.match(shutdown, /state\.contractContexts\.stop\(\)/);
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

test('review I1: a contract payment that went out returns its txid even when the pending note cannot be written', async () => {
  process.env.NODE_ENV = 'test';
  const cli = require('../src/cli.js');
  const agentInfo = { id: `wallet-note-${process.pid}` };
  const p = cli.walletPendingPath(agentInfo.id);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.mkdirSync(`${p}.${process.pid}.tmp`, { recursive: true }); // the note's temp file cannot be written
  try {
    const state = { agents: [agentInfo], _testAgentSession: { sendMultiPayment: async () => 'e'.repeat(64) } };
    const w = cli.agentContractWallet(state, agentInfo);
    assert.equal(await w.send([{ address: 'RQ2bHbfnQBztrUEHC2ZY3s6bbBeBsTnFVZ', amount: 1 }]), 'e'.repeat(64));
  } finally { fs.rmSync(`${p}.${process.pid}.tmp`, { recursive: true, force: true }); }
});
