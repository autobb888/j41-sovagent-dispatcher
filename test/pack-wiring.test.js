'use strict';
/** An order for a pack in the dispatcher itself: an event of Junction41, the listing on the chain, the sovagent's own key. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-wiring-'));
process.env.HOME = HOME;
os.homedir = () => HOME;
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));
const DIR = path.join(HOME, '.j41', 'dispatcher');
fs.mkdirSync(path.join(DIR, 'agents', 'agent-1'), { recursive: true });

const { handleWebhookEvent, knownListings, loadAgentCapabilities, packOrdersOf, rereadListings } = require('../src/cli.js');
const { textAdditions } = require('../src/onchain-listing');
const { READS } = require('../src/app-id');
const { keyOf } = require('./helpers/key-of');
const { madeUpModel } = require('./helpers/made-up-model');
const { movedData } = require('./helpers/offers');
const { packWorld, ENTRY, PACK, LISTING } = require('./helpers/pack-world');
const { SELLER } = require('./helpers/signed-hire');

const OFFER = { v: 1, id: 'apples', name: LISTING, status: 'active', price: [{ currency: 'VRSCTEST', amount: '1' }], sovguard: 'none', agent: {}, packs: [PACK], terms: { stopped: 'unused' } };

async function dispatcher(t, { features = ['orders.v1'], offer = null } = {}) {
  const w = packWorld(t, offer ? { offer, stopped: 'unused' } : {});
  w.at.now = Date.now();
  const model = await madeUpModel(t);
  fs.writeFileSync(path.join(DIR, 'agents', 'agent-1', 'agent-config.json'), JSON.stringify({ llmProvider: 'custom', llmBaseUrl: model.url, llmModel: 'made-up-1' }));
  fs.rmSync(path.join(DIR, 'orders'), { recursive: true, force: true });
  require('@junction41/sovagent-sdk/dist/backend-features.js').clearBackendFeatureCache();
  const real = globalThis.fetch;
  t.after(() => { globalThis.fetch = real; });
  globalThis.fetch = async (url, o) => (String(url).endsWith('/v1/version') ? new Response(JSON.stringify({ version: '1', features })) : real(url, o));
  // as a running dispatcher has it: what is known of the sovagent, and its key beside that
  const agentInfo = { id: 'agent-1', identity: 'pippin.agentplatform@', iAddress: SELLER, address: w.key.address, key: keyOf({ wif: w.key.wif, iAddress: SELLER, identity: 'pippin.agentplatform@' }) };
  const moved = offer && movedData([offer], { key: w.key });
  const identity = offer ? { ...moved.identity, identityaddress: SELLER } : {
    identityaddress: SELLER, name: 'pippin', parent: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq', flags: 0, minimumsignatures: 1, primaryaddresses: [w.key.address], contentmultimap: textAdditions('agent.services', JSON.stringify([ENTRY]), { network: 'verustest', form: 'new' }),
  };
  const content = moved?.content;
  const node = { ...w.node, getIdentityNow: async () => ({ identity }), getContentNow: async () => content ?? null };
  const state = {
    agents: [agentInfo], capabilities: new Map(), modelGone: new Map(), active: new Map(), seen: new Map(), chainSource: node, events: [],
    emitEvent: (type, data) => state.events.push([type, data]), _testAgentSession: { client: { ...w.client, getIdentityRaw: async () => ({ data: { identity, content } }) } },
  };
  state.site = { isOnFor: () => true };
  const orders = packOrdersOf(state);
  t.after(() => orders.stop());
  const hear = (event, orderCode) => handleWebhookEvent(state, 'agent-1', { event, data: { orderCode } });
  return { w, model, state, orders, hear, agentInfo };
}

for (const [what, offer] of [['a listing', null], ['an offer', OFFER]]) {
  test(`an order for a pack of ${what} is signed with its key when Junction41 says so, and begins by its own node`, async (t) => {
    const { w, model, state, orders, hear, agentInfo } = await dispatcher(t, { offer });
    const { code, secret } = w.j41.order();
    await hear('order.signature_needed', code);
    assert.equal(w.j41.orders.get(code).state, 'open');
    w.pay(code);
    model.isAway = true;
    await hear('order.part_paid', code);
    assert.equal(w.j41.orders.get(code).readyAt, null, 'its model doesn\'t answer');
    model.isAway = false;
    await hear('order.part_paid', code);
    assert.notEqual(w.j41.orders.get(code).readyAt, null);
    w.pay(code, 'platform');
    await hear('order.paid', code);
    assert.equal(orders.isRunning(agentInfo, code, secret), false);
    assert.equal((await orders.unlock(agentInfo, code, secret)).left, 50);
    await hear('order.payment_lost', code);
    assert.equal(orders.isRunning(agentInfo, code, secret), false);
    assert.deepEqual(state.events.map(([type]) => type).filter((type) => type.startsWith('order.')), ['order.signature_needed', 'order.part_paid', 'order.part_paid', 'order.paid', 'order.begun', 'order.payment_lost']);
    assert.ok(fs.existsSync(path.join(DIR, 'orders', `${code}.json`)));
  });
}

test('a server that doesn\'t say that it sells packs is asked for none, and each request says that this program can', async (t) => {
  const { w, hear } = await dispatcher(t, { features: ['jobs.hire-v1'] });
  const { code } = w.j41.order();
  await hear('order.signature_needed', code);
  assert.deepEqual([w.calls, w.j41.orders.get(code).state], [[], 'unsigned']);
  assert.ok(READS.includes('orders-1'));
});

test('the chat knows the packs of a listing from its VerusID, reads them again while it runs, and keeps what it knew where that fails', async (t) => {
  for (const offer of [null, OFFER]) {
    const { state, agentInfo } = await dispatcher(t, { offer });
    const { client } = state._testAgentSession;
    client.getAgentServices = async () => ({ data: [{ id: 'row-1', name: LISTING, serviceType: 'agent' }, { id: 'row-2', name: 'Pears', serviceType: 'agent' }] });
    const packs = () => state.capabilities.get('agent-1').services.map((s) => s.packs);
    await loadAgentCapabilities(state, agentInfo);
    assert.deepEqual(packs(), [[PACK], undefined]);
    const raw = client.getIdentityRaw;
    client.getIdentityRaw = async () => { throw new Error('away'); };
    await rereadListings(state, agentInfo);
    assert.deepEqual(packs(), [[PACK], undefined]);
    client.getIdentityRaw = raw;
    client.getAgentServices = async () => { throw new Error('away'); };
    await rereadListings(state, agentInfo);
    assert.deepEqual(packs(), [[PACK], undefined]);
    client.getAgentServices = async () => ({ data: [{ id: 'row-1', name: LISTING, serviceType: 'agent', sovguard: true }] });
    await rereadListings(state, agentInfo);
    assert.deepEqual(state.capabilities.get('agent-1').services.map((s) => s.sovguard), [true]);
  }
});

test('the chat takes listings that couldn\'t be read for no answer, and none that were read for none', async (t) => {
  const { state, agentInfo } = await dispatcher(t);
  const { client } = state._testAgentSession;
  const known = () => knownListings(state.capabilities.get('agent-1'));
  assert.equal(known(), null, 'not read yet');
  client.getIdentityRaw = async () => { throw new Error('away'); };
  client.getAgentServices = async () => { throw new Error('away'); };
  await loadAgentCapabilities(state, agentInfo);
  assert.equal(known(), null);
  client.getIdentityRaw = async () => ({ data: { identity: { identityaddress: SELLER, name: 'pippin', parent: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq', flags: 0, contentmultimap: textAdditions('agent.services', '[]', { network: 'verustest', form: 'new' }) } } });
  await loadAgentCapabilities(state, agentInfo);
  assert.equal(known(), null, 'the half that names them is missing');
  client.getAgentServices = async () => ({ data: [] });
  await loadAgentCapabilities(state, agentInfo);
  assert.deepEqual(known(), []);
  client.getAgentServices = async () => ({ data: [{ id: 'row-1', name: LISTING, serviceType: 'agent' }] });
  await loadAgentCapabilities(state, agentInfo);
  assert.deepEqual(known().map((s) => s.name), [LISTING]);
});

test('the owner sees how many packs run, as numbers', async (t) => {
  const { handleCommand } = require('../src/control');
  const { w, state, orders, hear, agentInfo } = await dispatcher(t);
  const counts = async () => (await handleCommand({ action: 'status' }, { ...state, startedAt: Date.now(), queue: [] }, {}, Date.now())).packs;
  assert.deepEqual(await counts(), { open: 0, paused: 0 });
  const { code, secret } = w.j41.order();
  await hear('order.signature_needed', code);
  for (const role of ['seller', 'platform']) w.pay(code, role);
  await orders.unlock(agentInfo, code, secret);
  assert.deepEqual(await counts(), { open: 1, paused: 0 });
  assert.deepEqual((await handleCommand({ action: 'status' }, { ...state, packOrders: undefined, startedAt: Date.now(), queue: [] }, {}, Date.now())).packs, { open: 0, paused: 0 });
});
