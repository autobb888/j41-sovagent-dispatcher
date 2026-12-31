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
require('./helpers/all-contract-modes'); // these contracts are metered
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { keyOf } = require('./helpers/key-of');
const { createContractRuntime, sellsByContract, sellerListing } = require('../src/access-contract-runtime');
const { services: SERVICES_KEY } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js').VDXF_KEYS.agent;
const { termsFromFlags } = require('../src/access-contract-terms');
const { parseContractTerms, termsHash } = require('@junction41/sovagent-sdk/dist/contracts/terms.js');
const { makeSubDD } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const { writeAccountSovguard } = require('@junction41/sovagent-sdk/dist/account/index.js');
const { keyAddress } = require('@junction41/sovagent-sdk/dist/keys/index.js');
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
    getKeyBinding: async () => { throw Object.assign(new Error('it has none yet'), { statusCode: 404 }); },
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

test('a contract is only accepted on the listing that the seller\'s own Verus node shows: another one from Junction41 is answered with nothing, and looked at again', async (t) => {
  const { sellerKey, buyerKey } = { sellerKey: testKey(), buyerKey: testKey() };
  const client = fakeClient({ sellerKey, buyerKey });
  const node = { services: [{ ...ENTRY, contractTerms: termsFromFlags({ modes: 'metered_term', unit: 'token', price: '0.0009', terms: '30:1', capacity: '3/2', tokenizer: 'j41-utf8-4', minDeposit: '0.0001' }).raw }], isDown: false };
  const said = [];
  const rt = createContractRuntime({
    iAddress: SELLER, address: sellerKey.address, key: keyOf(sellerKey), agentDir: fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-')),
    keystore: { isUnlocked: () => false }, client, now: () => NOW, log: (line) => said.push(line),
    chainvue: {
      ...kc.j41Source(client), describe: () => ({ state: 'configured' }),
      getIdentityNow: async (who) => { if (node.isDown) throw new Error('down'); return { iAddress: who, identity: identityWith(node.services).data.identity }; },
    },
  });
  t.after(() => rt.stop());
  await rt.first;
  const intake = await require('../src/access-contract-intake').currentIntake({ store: rt.intakeStore, seller: SELLER, now: NOW });
  const req = await makeContractRequest({ buyer: BUYER, buyerKey, seller: SELLER, sellerIntakePub: intake.keypair.pub, listing: 'svc-1',
    termsHash: termsHash(TERMS), pay: sellerKey.address, feePay: FEE, ts: NOW });
  client.records.set(req.record.id, req.record);
  const ask = () => rt.onContractEvent('contract.requested', req.record.id);
  for (const [change, reason] of [[{}, 'listing_differs'], [{ isDown: true }, 'listing_unchecked'], [{ isDown: false, services: [] }, 'listing_differs']]) {
    Object.assign(node, change);
    const is = await ask();
    assert.deepEqual([is.ok, is.reason], [false, reason], JSON.stringify(is));
  }
  assert.deepEqual(client.calls.answers, [], 'nothing was signed');
  node.services = [ENTRY];
  assert.deepEqual(await ask(), { ok: true, action: 'accepted' });
});

test('the runtime publishes its intake binding at start and answers a request end to end', async () => {
  const sellerKey = testKey();
  const buyerKey = testKey();
  const client = fakeClient({ sellerKey, buyerKey });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-'));
  const rt = createContractRuntime({
    iAddress: SELLER, address: sellerKey.address, key: keyOf(sellerKey), agentDir: dir,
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

test('W3: the runtime compares its own node\'s height with Junction41\'s: well behind with a payment stuck, nobody\'s contract is taken and the owner\'s view says why', async () => {
  const { ownerRoutes } = require('../src/harness-owner');
  const sellerKey = testKey();
  const buyerKey = testKey();
  const client = fakeClient({ sellerKey, buyerKey });
  let t = NOW;
  let height = 1360000 - 12;
  const rt = createContractRuntime({
    iAddress: SELLER, address: sellerKey.address, key: keyOf(sellerKey), agentDir: fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-')),
    keystore: { isUnlocked: () => false }, client, chainvue: { ...kc.j41Source(client), getHeight: async () => height }, now: () => t,
  });
  await rt.first;
  const TX = '4'.repeat(64);
  rt.store.create('5'.repeat(64), { role: 'seller', id: 'c-old', state: 'ended', buyer: FEE, listing: 'svc-1', unconfirmed: [TX], unconfirmedAt: { [TX]: { since: NOW - 601, told: true } } });
  const intake = await require('../src/access-contract-intake').currentIntake({ store: rt.intakeStore, seller: SELLER, now: NOW });
  const ask = async () => {
    const req = await makeContractRequest({ buyer: BUYER, buyerKey, seller: SELLER, sellerIntakePub: intake.keypair.pub, listing: 'svc-1',
      termsHash: termsHash(TERMS), pay: sellerKey.address, feePay: FEE, ts: t });
    client.records.set(req.record.id, req.record);
    return (await rt.onContractEvent('contract.requested', req.record.id)).action;
  };
  const route = ownerRoutes({ registry: {}, buylists: {}, approvals: {}, fleet: {}, autoTopUp: {}, now: () => t * 1000, sellerRuntimes: () => new Map([['a1', rt]]) })
    .find((r) => r.method === 'GET' && r.path === '/v1/owner/seller/contracts');
  const old = async () => (await route.handler({})).body.data.find((c) => c.id === 'c-old').unconfirmed;
  assert.equal(await ask(), 'full');
  assert.match((await old()).text, /12 blocks behind/);
  height = 1360000;
  t += 60;
  assert.equal(await ask(), 'accepted', 'the node has caught up');
  assert.equal((await old()).closed, 'buyer');
  rt.stop();
});

test('the runtime retires an old intake epoch only once its successor is 2 hours old', async () => {
  const sellerKey = testKey();
  const client = fakeClient({ sellerKey, buyerKey: testKey() });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-'));
  let t = NOW;
  const ticks = [];
  const rt = createContractRuntime({
    iAddress: SELLER, address: sellerKey.address, key: keyOf(sellerKey), agentDir: dir,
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
    iAddress: SELLER, address: sellerKey.address, key: keyOf(sellerKey), agentDir: dir,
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
    iAddress: SELLER, address: sellerKey.address, key: keyOf(sellerKey), agentDir: dir,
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
  const agentInfo = { id: `rt-test-${process.pid}`, key: keyOf(sellerKey), iAddress: SELLER, address: sellerKey.address };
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
  const agentInfo = { id: `fd-test-${process.pid}`, key: keyOf(sellerKey), iAddress: SELLER, address: sellerKey.address };
  const state = { agents: [agentInfo, { id: 'no-key', iAddress: SELLER }], _testAgentSession: { client }, emitEvent: () => {} };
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
  // What the account says on its VerusID about SovGuard is asked of the Verus node and of Junction41, before anything is signed: no contract has it.
  const says = (word) => ({ identity: { identityaddress: SELLER, contentmultimap: { [keyAddress('account.sovguard', 'verustest')]: [writeAccountSovguard(word)] } } });
  client.getIdentityRaw = async () => ({ data: says('none') });
  client.getService = async () => ({ id: 'svc-2', verusId: SELLER, serviceType: 'api-endpoint', sovguard: false });
  state.chainSource = { describe: () => ({ state: 'ok' }), getIdentityNow: async () => says('junction41') };
  const { localId } = fd.fleet.engine(agentInfo.id).requestContract({ agentId: agentInfo.id, seller: SELLER, listingId: 'svc-2', mode: 'metered_term', term: 30, deposit: '1', budget: '10' });
  assert.equal(await fd.fleet.engine(agentInfo.id).whenDone(localId), 'sovguard_v2_unavailable');
  assert.equal(cx.store.get(localId).outcomeReason, 'account');
  cx.store.remove?.(localId);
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
  let status = { status: 'not_found' };
  const asked = [];
  const session = {
    sendMultiPayment: async (outputs) => { sent.push(outputs); return 'f'.repeat(64); },
    client: { getTxStatus: async (txid) => { asked.push(txid); if (status instanceof Error) throw status; return status; } },
  };
  const state = { agents: [agentInfo], _testAgentSession: session, contractGate: require('../src/contract-gate').createCallGate() };
  const w = cli.agentContractWallet(state, agentInfo);
  assert.equal(await w.pending(), null, 'nothing pending: free to send');
  assert.deepEqual(asked, [], 'and nothing to look up');
  await assert.rejects(w.send([{ address: 'not-an-address', amount: 1 }]), /PAY_OUTPUTS_MALFORMED/);
  assert.equal(sent.length, 0, 'malformed outputs: nothing sent');
  const outputs = [{ address: 'RQ2bHbfnQBztrUEHC2ZY3s6bbBeBsTnFVZ', amount: 1 }, { address: 'RQ2bHbfnQBztrUEHC2ZY3s6bbBeBsTnFVZ', amount: 0.05 }];
  const real = session.sendMultiPayment;
  session.sendMultiPayment = async (o) => { assert.equal(state.contractGate.running(), 1, 'a stop waits for a payment going out'); return real(o); };
  assert.equal(await w.send(outputs), 'f'.repeat(64));
  assert.equal(state.contractGate.running(), 0);
  assert.deepEqual(sent, [outputs]);
  const p = cli.loadWalletPending(agentInfo.id);
  assert.equal(p.txid, 'f'.repeat(64));
  assert.equal(p.amount, 1.05);
  assert.equal((await w.pending()).txid, 'f'.repeat(64), 'a fresh send holds the next one');
  // Wiring fix wave (2): the transaction is looked up, as the hire commands do; only an answer that it confirmed frees the wallet.
  assert.deepEqual(asked, ['f'.repeat(64)]);
  status = new Error('Junction41 is down');
  assert.equal((await w.pending()).txid, 'f'.repeat(64), 'no answer: held');
  const login = state._testAgentSession;
  state._testAgentSession = null; // a real login, and it fails
  assert.equal((await w.pending()).txid, 'f'.repeat(64), 'no session to ask through: held');
  state._testAgentSession = login;
  status = { confirmations: 1, status: 'confirmed' };
  assert.equal(await w.pending(), null, 'confirmed: free to send again');
  assert.equal(cli.loadWalletPending(agentInfo.id), null);
  // W3 (M2): a payment under 2 is dropped from the pending record as soon as it is seen; its change is still unconfirmed.
  assert.equal(await w.unconfirmed(), false, 'the last payment has confirmed');
  assert.equal(await w.send(outputs), 'f'.repeat(64));
  status = { confirmations: 0, txid: 'f'.repeat(64) };
  assert.equal(await w.pending(), null, 'seen: the next send may go');
  assert.equal(await w.unconfirmed(), true, 'and one that finds no money to spend knows why');
  status = new Error('Junction41 is down');
  assert.equal(await w.unconfirmed(), true, 'no answer: not taken to be spendable');
  status = { confirmations: 1 };
  assert.equal(await w.unconfirmed(), false);
  status = { confirmations: 0, txid: 'f'.repeat(64) };
  assert.equal(await w.unconfirmed(), false, 'confirmed once is confirmed');
  await w.send(outputs);
  await w.pending();
  status = { status: 'not_found' };
  assert.equal(await w.unconfirmed(), false, 'dropped by the network: there is no change to wait for');
});

test('the start command mounts the front door\'s routes and starts it; shutdown stops it and the shared stores', () => {
  const cli = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8');
  const start = cli.slice(cli.indexOf('const frontDoor = createHarnessFrontDoor('), cli.indexOf('state._controlApi = controlApi;'));
  assert.match(start, /harnessByToken: frontDoor\.registry\.byToken/);
  assert.match(start, /routes: frontDoor\.routes/);
  assert.match(start, /frontDoor\.start\(\)/);
  assert.match(start, /bus: eventBus,/, 'the one bus state.emitEvent writes to');
  assert.match(start, /gate: state\.contractGate,/);
  // Wiring fix wave (13): what emits starts after the feed is there.
  const feed = cli.indexOf('state.emitEvent = (type, data) => eventBus.emit(type, data);');
  assert.ok(feed > 0);
  assert.equal(cli.split('state.emitEvent = ').length, 2, 'set once');
  for (const later of ['state._webhookServer = startWebhookServer(', 'startContractRuntimes(state)', 'const frontDoor = createHarnessFrontDoor(']) assert.ok(cli.indexOf(later) > feed, later);
  const shutdown = cli.slice(cli.indexOf('async function gracefulShutdown(signal, '), cli.indexOf('// Watchdog: shutdown MUST terminate the process.'));
  assert.match(shutdown, /refuseContractWork\(state\);/); // what it does: contract-gate.test.js
});

test('the start command starts the runtimes, the profile sync starts new ones, and shutdown flushes them', () => {
  const cli = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8');
  const afterServer = cli.slice(cli.indexOf('state._webhookServer = startWebhookServer('), cli.indexOf('state._webhookServer = startWebhookServer(') + 600);
  assert.match(afterServer, /startContractRuntimes\(state\)/);
  const sync = cli.slice(cli.indexOf('// ── Profile sync'), cli.indexOf("'ProfileSync'"));
  assert.match(sync, /ensureContractRuntime\(state, agentInfo, idRaw\)/);
  // Wiring fix wave (1): the contract route needs no API proxy; (9) poll mode starts no runtime.
  assert.match(afterServer, /\}, proxyContext, \{ contractLookup, publicUrl: options\.webhookUrl[,\s}]/);
  assert.match(sync, /if \(state\.webhookMode\) try \{ ensureContractRuntime\(state, agentInfo, idRaw\); \}/);
  assert.equal(cli.split('startContractRuntimes(state)').length, 3, 'defined, and called in the webhook branch only');
});

/** A runtime whose timers are kept, not run: {rt, timers: [{fn, ms, cleared}]}. */
function timed(client, over = {}) {
  const sellerKey = testKey();
  const timers = [];
  const rt = createContractRuntime({
    iAddress: SELLER, address: sellerKey.address, key: keyOf(sellerKey), agentDir: fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-')),
    keystore: { isUnlocked: () => false }, client, chainvue: kc.j41Source(client), now: () => NOW,
    setIntervalFn: (fn, ms) => { const t = { fn, ms, cleared: false, unref() {} }; timers.push(t); return t; }, clearIntervalFn: (t) => { if (t) t.cleared = true; },
    setTimeoutFn: (fn, ms) => { const t = { fn, ms, cleared: false, unref() {} }; timers.push(t); return t; }, clearTimeoutFn: (t) => { if (t) t.cleared = true; },
    ...over,
  });
  return { rt, timers, sellerKey };
}
async function soldContract(rt, client, buyerKey, pay) {
  const intake = await require('../src/access-contract-intake').currentIntake({ store: rt.intakeStore, seller: SELLER, now: NOW });
  const req = await makeContractRequest({ buyer: BUYER, buyerKey, seller: SELLER, sellerIntakePub: intake.keypair.pub, listing: 'svc-1',
    termsHash: termsHash(TERMS), pay, feePay: FEE, ts: NOW });
  client.records.set(req.record.id, { ...req.record, seller: SELLER });
  return req;
}

test('wiring R3: a payment the seller\'s node has not seen yet is looked up again after 5 s, 15 s, 30 s, 1 and 2 minutes, and no more once it is credited', async () => {
  const buyerKey = testKey();
  const client = fakeClient({ sellerKey: testKey(), buyerKey });
  let seen = false;
  const { rt, timers, sellerKey } = timed(client, { txCheck: async () => seen });
  client.getIdentityHistory = async ({ identity }) => ({ data: { history: [{ height: 1000, identity: { primaryaddresses: [identity === BUYER ? buyerKey.address : sellerKey.address], minimumsignatures: 1, revocationauthority: identity, recoveryauthority: identity } }] } });
  await rt.first;
  const req = await soldContract(rt, client, buyerKey, sellerKey.address);
  assert.equal((await rt.onContractEvent('contract.requested', req.record.id)).action, 'accepted');
  client.records.set(req.record.id, { ...client.records.get(req.record.id), state: 'active', credited: [{ txid: 'a'.repeat(64), kind: 'initial', amount: '1' }] });
  const waits = () => timers.filter((t) => [5_000, 15_000, 30_000, 60_000, 120_000].includes(t.ms));
  await rt.onContractEvent('contract.active', req.record.id);
  assert.deepEqual(waits().map((t) => t.ms), [5_000]);
  for (let i = 0; i < 4; i += 1) { waits().at(-1).fn(); await new Promise((r) => setTimeout(r, 20)); }
  assert.deepEqual(waits().map((t) => t.ms), [5_000, 15_000, 30_000, 60_000, 120_000]);
  seen = true;
  waits().at(-1).fn(); await new Promise((r) => setTimeout(r, 20));
  assert.equal(rt.store.get(req.nonce).ledger.creditedSats, '100000000');
  assert.equal(waits().length, 5, 'nothing left to look up');
  // A top-up later starts at the short wait again.
  seen = false;
  client.records.get(req.record.id).credited.push({ txid: 'b'.repeat(64), kind: 'topup', amount: '1' });
  await rt.onContractEvent('contract.topup', req.record.id);
  assert.equal(waits().at(-1).ms, 5_000);
  rt.quiesce();
  assert.equal(waits().at(-1).cleared, true);
  rt.stop();
});

test('wiring 3: quiesce stops the timers and leaves new requests for the next start; news of a live contract is still taken', async () => {
  const buyerKey = testKey();
  const client = fakeClient({ sellerKey: testKey(), buyerKey });
  const { rt, timers, sellerKey } = timed(client);
  client.getIdentityHistory = async ({ identity }) => ({ data: { history: [{ height: 1000, identity: { primaryaddresses: [identity === BUYER ? buyerKey.address : sellerKey.address], minimumsignatures: 1, revocationauthority: identity, recoveryauthority: identity } }] } });
  await rt.first;
  const one = await soldContract(rt, client, buyerKey, sellerKey.address);
  assert.equal((await rt.onContractEvent('contract.requested', one.record.id)).action, 'accepted');
  rt.quiesce();
  assert.deepEqual(timers.filter((t) => !t.cleared && t.ms >= 60_000).map((t) => t.ms), [], 'no refresh and no reconcile any more');
  assert.ok(timers.some((t) => !t.cleared && t.ms === 10_000), 'the store goes on writing until stop()');
  const two = await soldContract(rt, client, buyerKey, sellerKey.address);
  assert.deepEqual(await rt.onContractEvent('contract.requested', two.record.id), { ok: false, reason: 'stopping' });
  assert.equal(rt.store.has(two.nonce), false);
  client.records.set(one.record.id, { ...client.records.get(one.record.id), state: 'active', credited: [{ txid: 'a'.repeat(64), kind: 'initial', amount: '1' }] });
  assert.equal((await rt.onContractEvent('contract.active', one.record.id)).ok, true);
  assert.equal(rt.store.get(one.nonce).state, 'active');
  rt.stop();
});

test('wiring 7: an open sold contract keeps the seller\'s runtime, whatever it sells now; one that is over, or one it bought, does not', () => {
  const { holdsOpenSold } = require('../src/access-contract-runtime');
  const holds = (...recs) => holdsOpenSold({ list: () => recs });
  for (const state of ['accepting', 'full_pending', 'accepted', 'active', 'paused', 'suspended', 'ended']) assert.equal(holds({ role: 'seller', state }), true, state);
  for (const state of ['refused', 'expired_unpaid', 'full']) assert.equal(holds({ role: 'seller', state }), false, state);
  assert.equal(holds({ role: 'seller', state: 'ended', settled: true }), false, 'settled');
  assert.equal(holds({ role: 'buyer', state: 'active' }), false);
  assert.equal(holds(), false);
  // The command: no terms on chain and no catalog, but the store has one.
  const cli = require('../src/cli.js');
  const key = testKey();
  const state = { agents: [], _testAgentSession: { client: fakeClient({ sellerKey: key, buyerKey: testKey() }) }, emitEvent: () => {} };
  const info = { id: `sold-test-${process.pid}`, key: keyOf(key), iAddress: SELLER, address: key.address };
  const dir = path.join(TEST_HOME, '.j41', 'dispatcher', 'agents', info.id);
  fs.mkdirSync(dir, { recursive: true });
  assert.equal(cli.ensureContractRuntime(state, info, null), false);
  assert.equal(state.contractContexts, undefined, 'an agent that never dealt in contracts has no store opened');
  const { createContractStore } = require('../src/access-contract-store');
  createContractStore(dir, { keystore: { isUnlocked: () => false } }).create('ab'.repeat(32), { role: 'seller', id: 'c-1', state: 'active' });
  // In poll mode the owner hears of it, for a sovagent that has a key.
  const { log, warn } = console;
  const said = [];
  console.log = () => {}; console.warn = (l) => said.push(l);
  try { for (const has of [info.key, null]) cli.noteContractsInPollMode({ ...state, agents: [{ ...info, key: has }] }); } finally { Object.assign(console, { log, warn }); }
  assert.equal(said.length, 1);
  assert.match(said[0], new RegExp(`${info.id} sold contracts that are still open`));
  assert.equal(cli.ensureContractRuntime(state, info, null), true);
  state.contractRuntimes.get(info.id).stop();
  state.contractContexts.stop();
});

test('wiring 12: which contract webhooks go on the owner\'s feed, for each side this dispatcher holds', () => {
  const { mirrorsContractEvent } = require('../src/cli.js');
  const N = 'n';
  const world = ({ buyer = false, seller = false, runtime = seller, frontDoor = true }) => ({
    ...(frontDoor ? { _frontDoor: {} } : {}),
    contractRuntimes: new Map(runtime ? [['s', {}]] : []),
    contractContexts: { holders: (n) => (n !== N ? [] : [...(buyer ? [{ agentId: 'b', role: 'buyer' }] : []), ...(seller ? [{ agentId: 's', role: 'seller' }] : [])]) },
  });
  const at = (w, agent, types) => types.filter((t) => mirrorsContractEvent(world(w), agent, `contract.${t}`, N));
  const STATE = ['accepted', 'active', 'paused', 'suspended', 'extended', 'ended', 'settled'];
  const ALL = ['requested', 'topup', ...STATE, 'disputed', 'dispute_resolved'];
  assert.deepEqual(at({ seller: true }, 's', ALL), ['requested', 'topup', ...STATE], 'sold: its runtime says the dispute');
  assert.deepEqual(at({ buyer: true }, 'b', ALL).filter((t) => t !== 'requested' && t !== 'topup'), ['disputed'], 'bought: its engine says the rest');
  assert.deepEqual(at({ buyer: true, seller: true }, 's', ALL), ['requested', 'topup'], 'both: what goes to the seller alone');
  assert.deepEqual(at({ buyer: true, seller: true }, 'b', [...STATE, 'disputed', 'dispute_resolved']), []);
  assert.deepEqual(at({ buyer: true, seller: true, frontDoor: false }, 's', STATE), STATE, 'no front door: once, from the seller\'s webhook');
  assert.deepEqual(at({ buyer: true, seller: true, frontDoor: false }, 'b', STATE), []);
  assert.deepEqual(at({ seller: true, runtime: false }, 's', ALL), ALL, 'no engine here: the webhook is the notice');
  assert.equal(mirrorsContractEvent({}, 's', 'contract.active', N), true, 'a contract nobody here holds');
});

test('wiring 12: a resolved dispute on a contract both sold and bought here is on the feed once, from the buyer\'s engine', async () => {
  const cli = require('../src/cli.js');
  const key = testKey();
  const nonce = 'ac'.repeat(32);
  const dispute = { id: 'd-1', state: 'found_buyer', how: 'unanswered', buyerUnits: 1, sellerUnits: 2, deadlineAt: null };
  const client = { ...fakeClient({ sellerKey: key, buyerKey: testKey() }), getContractDispute: async () => dispute,
    getContract: async () => ({ id: 'c-1', nonce, seller: SELLER, state: 'paused', credited: [] }) };
  const feed = [];
  const info = { id: `both-s-${process.pid}`, key: keyOf(key), iAddress: SELLER, address: key.address };
  const buyer = { id: `both-b-${process.pid}` };
  const dirOf = (a) => path.join(TEST_HOME, '.j41', 'dispatcher', 'agents', a.id);
  for (const a of [info, buyer]) fs.mkdirSync(dirOf(a), { recursive: true });
  const state = { agents: [info, buyer], _testAgentSession: { client }, emitEvent: (type) => feed.push(type), _frontDoor: { onContractEvent: async () => {} } };
  assert.equal(cli.ensureContractRuntime(state, info, identityWith([ENTRY])), true);
  const rt = state.contractRuntimes.get(info.id);
  rt.store.create(nonce, { role: 'seller', id: 'c-1', state: 'paused', answer: { text: 'x' } });
  const contexts = state.contractContexts;
  contexts.for(buyer.id).store.create(nonce, { role: 'buyer', id: 'c-1', state: 'paused' });
  assert.deepEqual(contexts.holders(nonce), [{ agentId: info.id, role: 'seller' }, { agentId: buyer.id, role: 'buyer' }]);
  assert.deepEqual(contexts.holders('ff'.repeat(32)), []);
  const event = { event: 'contract.dispute_resolved', data: { contractId: 'c-1', nonce } };
  await cli.handleWebhookEvent(state, info.id, event);
  await cli.handleWebhookEvent(state, buyer.id, event);
  assert.deepEqual(feed, [], 'neither the webhooks nor the seller\'s runtime: the buyer\'s engine says it');
  contexts.for(buyer.id).store.update(nonce, (r) => { r.role = 'x'; });
  rt.store.update(nonce, (r) => { delete r.dispute; });
  await cli.handleWebhookEvent(state, info.id, event);
  assert.deepEqual(feed, ['contract.dispute_resolved'], 'sold only: its runtime does');
  rt.stop();
  contexts.stop();
});

test('wiring 12: a contract event that comes in before the front door is up is handled once it is, in order', async () => {
  const cli = require('../src/cli.js');
  const info = { id: 'early', identity: 'e@' };
  const feed = [];
  const seen = [];
  const state = { agents: [info], earlyContractEvents: [], emitEvent: (type) => feed.push(type), contractRuntimes: new Map([[info.id, { onContractEvent: async (ev) => { seen.push(ev); return { ok: true }; } }]]) };
  for (const event of ['contract.accepted', 'contract.active']) await cli.handleWebhookEvent(state, info.id, { event, data: { contractId: 'c', nonce: 'n' } });
  await cli.handleWebhookEvent(state, info.id, { event: 'review.received', data: {} });
  assert.deepEqual([seen, feed.length], [[], 1], 'only contract events wait');
  await cli.handleEarlyContractEvents(state);
  assert.deepEqual(seen, ['contract.accepted', 'contract.active']);
  assert.deepEqual(feed.slice(1), ['contract.accepted', 'contract.active']);
  await cli.handleWebhookEvent(state, info.id, { event: 'contract.ended', data: { contractId: 'c', nonce: 'n' } });
  assert.equal(seen.at(-1), 'contract.ended');
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8');
  assert.match(src, /\[ControlAPI\] Failed to start \(continuing without it\)[^\n]*\n\s*\}\n\s*handleEarlyContractEvents\(state\)/, 'the front door up or not');
});

test('wiring 1: a contract call\'s upstream is the proxy\'s; without one, what the agent\'s services and its own config name', () => {
  const { contractUpstreamOf } = require('../src/cli.js');
  const id = `up-${process.pid}`;
  const dir = path.join(TEST_HOME, '.j41', 'dispatcher', 'agents', id);
  fs.mkdirSync(dir, { recursive: true });
  const state = { capabilities: new Map([[id, { services: [], _fetchFailed: true }]]), proxyContext: null };
  assert.equal(contractUpstreamOf(state, id), null);
  fs.writeFileSync(path.join(dir, 'agent-config.json'), JSON.stringify({ apiEndpointUrl: 'http://up/v1', apiEndpointAuth: 'Bearer k', upstreamModelAlias: { a: 'b' }, maxOutputTokens: 64 }));
  assert.deepEqual(contractUpstreamOf(state, id), { endpointUrl: 'http://up/v1', upstreamAuth: 'Bearer k', upstreamModelAlias: { a: 'b' }, maxOutputTokens: 64 });
  state.capabilities.set(id, { services: [{ serviceType: 'api-endpoint', endpointUrl: 'http://svc/v1' }] });
  assert.equal(contractUpstreamOf(state, id).endpointUrl, 'http://svc/v1', 'as the proxy chooses');
  const wired = { endpointUrl: 'http://proxy/v1' };
  state.proxyContext = { agentConfigs: new Map([[id, wired]]) };
  assert.equal(contractUpstreamOf(state, id), wired);
});

test('wiring 11: a webhook whose registration failed is tried again until it is in; its secret is known at once', async (t) => {
  const cli = require('../src/cli.js');
  const key = testKey();
  const info = { id: `hook-${process.pid}`, identity: 'h@', iAddress: SELLER, key: keyOf(key), address: key.address };
  fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher', 'agents', info.id), { recursive: true });
  const hooks = [];
  const updates = [];
  let down = true;
  const client = {
    ...fakeClient({ sellerKey: key, buyerKey: testKey() }),
    listWebhooks: async () => { if (down) throw new Error('Junction41 is down'); return [...hooks]; },
    getIdentityRaw: async () => identityWith([ENTRY]),
    registerWebhook: async (url, events, secret) => { hooks.push({ id: 'w', url, events, secret, status: 'active' }); return { id: 'w', secretSource: 'client' }; },
    updateWebhook: async (id, body) => { updates.push([id, body]); return { id, secretSource: 'client' }; },
  };
  const state = { agents: [info], _testAgentSession: { client } };
  const agentWebhooks = new Map();
  const o = { webhookUrl: 'https://d.example', agentWebhooks };
  assert.equal(await cli.registerAgentWebhook(state, info, o), false);
  const { secret } = agentWebhooks.get(info.id);
  assert.match(secret, /^[0-9a-f]{32,}$/i, 'deliveries an earlier run registered are answered meanwhile');
  const due = [info];
  t.after(() => { state.shuttingDown = true; });
  cli.retryAgentWebhooks(state, due, { ...o, firstMs: 20, maxMs: 40 });
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(hooks.length, 0);
  down = false;
  const end = Date.now() + 5000;
  while (due.length && Date.now() < end) await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(hooks.map((h) => [h.url, h.secret]), [[`https://d.example/webhook/${info.id}`, secret]]);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(hooks.length, 1, 'registered once');
  assert.ok(state.contractRuntimes.has(info.id), 'its contract runtime, which needs the same login, is started with it');
  state.contractRuntimes.get(info.id).stop();
  state.contractContexts.stop();
  assert.equal(await cli.registerAgentWebhook(state, info, o), true);
  assert.equal(hooks.length, 1, 'a second start finds it');
  assert.deepEqual(updates, [['w', { secret, active: true }]], 'and gives it the secret again');
});

test('task 8: the runtime serves sealed calls through its store; an unknown nonce is 404', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'runtime-'));
  const sellerKey = testKey();
  const rt = createContractRuntime({ iAddress: SELLER, address: sellerKey.address, key: keyOf(sellerKey), agentDir: dir,
    keystore: { isUnlocked: () => false }, client: new Proxy({}, { get: (_, k) => (k === 'then' ? undefined : async () => []) }),
    upstreamConfig: () => ({ endpointUrl: 'https://model.example/v1' }),
    setIntervalFn: () => ({ unref() {} }), clearIntervalFn: () => {}, setTimeoutFn: () => ({ unref() {} }), clearTimeoutFn: () => {} });
  assert.equal(typeof rt.serve, 'function');
  const res = { status: null, writeHead(s) { this.status = s; }, end() {}, write() {} };
  await rt.serve('ab'.repeat(32), 'x\n', res);
  assert.equal(res.status, 404);
  rt.stop();
});

test('W3 M3: a call on a contract whose activation has not reached this seller has it read from Junction41 at once, at most once per 5 s, and not once it is over', async () => {
  const buyerKey = testKey();
  const client = fakeClient({ sellerKey: testKey(), buyerKey });
  const t = { at: NOW };
  const { rt, sellerKey } = timed(client, { txCheck: async () => true, now: () => t.at, upstreamConfig: () => ({ endpointUrl: 'https://model.example/v1' }),
    upstream: async () => ({ status: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'hi' } }] })) }) });
  client.getIdentityHistory = async ({ identity }) => ({ data: { history: [{ height: 1000, identity: { primaryaddresses: [identity === BUYER ? buyerKey.address : sellerKey.address], minimumsignatures: 1, revocationauthority: identity, recoveryauthority: identity } }] } });
  await rt.first;
  const req = await soldContract(rt, client, buyerKey, sellerKey.address);
  const { id } = req.record;
  await rt.onContractEvent('contract.requested', id);
  client.records.set(id, { ...client.records.get(id), state: 'accepted', credited: [] });
  await rt.onContractEvent('contract.accepted', id);
  let reads = 0;
  const get = client.getContract;
  client.getContract = async (x) => { reads += 1; return get(x); };
  const { sealFrame, openFrame, deriveDirectionKeys, ReplayWindow } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/index.js');
  const { encodeFrame, decodeFrame } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/wire.js');
  const { keyConfirm } = require('@junction41/sovagent-sdk/dist/contracts/keys.js');
  const kContract = rt.store.key(req.nonce, 'kContract');
  const keys = deriveDirectionKeys(kContract);
  let seq = 0;
  const call = async () => {
    const reqId = String(seq).padStart(16, '0');
    const f = sealFrame({ key: keys.b2s, signSecret: Buffer.from(req.edPriv.export({ format: 'jwk' }).d, 'base64url'), header: { channel: req.nonce, dir: 'b2s', seq: seq++, requestId: reqId },
      plaintext: Buffer.from(JSON.stringify({ reqId, part: 0, last: true, method: 'POST', path: '/v1/chat/completions', headers: {}, kc: Buffer.from(keyConfirm(kContract, req.nonce, 'buyer')).toString('hex'),
        chunk: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }) })) });
    const res = { text: '', writeHead() { this.headersSent = true; return this; }, write(c) { this.text += String(c); return true; }, end(c) { if (c) this.text += String(c); this.writableEnded = true; } };
    await rt.serve(req.nonce, `${encodeFrame(f)}\n`, res);
    const o = openFrame(decodeFrame(res.text.split('\n')[0]), { key: keys.s2b, senderPub: Buffer.from(rt.store.get(req.nonce).sellerSigPk, 'hex'), window: new ReplayWindow(4096), expect: { channel: req.nonce, dir: 's2b' } });
    const msg = JSON.parse(Buffer.from(o.plaintext).toString('utf8'));
    await new Promise((r) => setTimeout(r, 20));
    return msg.reason || msg.status;
  };
  // Not paid yet: one read per 5 s, however many calls come in.
  for (let i = 0; i < 3; i += 1) assert.equal(await call(), 'contract_accepted');
  assert.equal(reads, 1);
  client.records.set(id, { ...client.records.get(id), state: 'active', credited: [{ txid: 'a'.repeat(64), kind: 'initial', amount: '1' }] });
  t.at += 4;
  assert.equal(await call(), 'contract_accepted');
  assert.equal(reads, 1);
  t.at += 1;
  assert.equal(await call(), 'contract_accepted');
  assert.equal(reads, 2);
  assert.equal(await call(), 200, 'the next call is served');
  // Paused, and the news of its resume missed: read again at once.
  rt.store.update(req.nonce, (r) => { r.state = 'paused'; });
  assert.equal(await call(), 'contract_paused');
  assert.deepEqual([reads, rt.store.get(req.nonce).state], [3, 'active']);
  // Over, or this dispatcher is stopping: nothing is read.
  t.at += 60;
  rt.store.update(req.nonce, (r) => { r.state = 'ended'; });
  assert.equal(await call(), 'contract_ended');
  rt.store.update(req.nonce, (r) => { r.state = 'paused'; });
  rt.quiesce();
  assert.equal(await call(), 'contract_paused');
  assert.equal(reads, 3);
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
