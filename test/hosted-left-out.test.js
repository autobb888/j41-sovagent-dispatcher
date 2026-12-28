'use strict';
/** What runs by itself in this dispatcher, for a guest: its money isn't touched, nothing is bought as it, and it sells no packs and no contracts. */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { agentsDir, door, layOut, MINE } = require('./helpers/guest-home');
const { scriptOf } = require('./helpers/mixed-coins');
const cli = require('../src/cli.js');

const calls = [];
let state;
const said = [];
const real = { log: console.log, warn: console.warn, error: console.error };
test.before(layOut);
test.beforeEach(() => {
  calls.length = 0;
  said.length = 0;
  for (const id of ['guest', 'mine']) fs.rmSync(path.join(agentsDir, id, 'wallet-pending.json'), { force: true });
  const coins = { guest: { r: 0, i: 5e8 }, mine: { r: 5e8, i: 0 } };
  const agents = ['guest', 'mine'].map((id) => ({ ...door.facts(id), id, key: { ...door.load(id).key, buildPayment: async (o) => { calls.push(['build', id, o.toAddress ?? o.outputs?.[0]?.address, o.amount]); return { rawhex: 'ab'.repeat(20) }; } } }));
  const sessionOf = (a) => ({ client: {
    getUtxos: async () => ({ address: a.address, iAddress: a.iAddress, utxos: [[a.address, coins[a.id].r], [a.iAddress, coins[a.id].i]].filter(([, sats]) => sats).map(([address, satoshis], vout) => ({ txid: 'a'.repeat(64), vout, address, satoshis, script: scriptOf(address) })) }),
    getChainInfo: async () => ({ blockHeight: 1000 }),
    broadcast: async () => { calls.push(['broadcast', a.id]); return { txid: 'f'.repeat(64) }; },
  } });
  state = { coins, agents, agentSessions: new Map(agents.map((a) => [a.id, { agent: sessionOf(a), authedAt: Date.now() }])), _agentErrors: new Map(), _feeSweepPending: new Map(), _feeTankLast: new Map(), feeSweep: { floorWrites: 100 } };
  for (const how of Object.keys(real)) console[how] = (...a) => said.push(a.join(' '));
});
test.afterEach(() => Object.assign(console, real));
const config = (text) => { fs.writeFileSync(path.join(agentsDir, '..', 'config.toml'), text); require('../src/config-loader').invalidateConfigCache(); };

test('what buyers paid to a guest\'s address stays there: its fee tank isn\'t filled from it', async () => {
  config('');
  await cli.checkFeeTanks(state);
  await cli.checkFeeTanks(state);
  assert.deepEqual(calls, []);
  assert.equal(said.filter((line) => /\[guests\] fees_from/.test(line)).length, 1, 'said once, with what to do');
  assert.deepEqual((await cli.walletSweep(state, 'guest', { yes: true })).results, []);
  assert.deepEqual(calls, []);
});

test('its fees come from the sovagent that [guests] fees_from names, while it can write little', async () => {
  config('[guests]\nfees_from = "mine"\n');
  await cli.checkFeeTanks(state);
  assert.deepEqual(calls, [['build', 'mine', door.facts('guest').address, 0.01], ['broadcast', 'mine']], said.join('\n'));
  calls.length = 0;
  state.coins.guest.r = 40 * 10_000;
  fs.rmSync(path.join(agentsDir, 'mine', 'wallet-pending.json'), { force: true });
  await cli.checkFeeTanks(state);
  assert.deepEqual(calls, [], 'with enough for 40 writes it waits');
});

test('a guest never pays for a guest', async () => {
  config('[guests]\nfees_from = "guest"\n');
  await cli.checkFeeTanks(state);
  assert.deepEqual(calls, []);
  assert.ok(said.some((line) => /fees_from/.test(line)));
});

test('no program buys as a guest', (t) => {
  let got = null;
  t.mock.method(require('../src/harness-frontdoor'), 'createFrontDoor', (o) => { got = o; return { routes: [] }; });
  try { cli.createHarnessFrontDoor(state, () => {}); } catch { /* the lists of a real one aren't here */ }
  assert.deepEqual([got.mayBuyAs('guest'), got.mayBuyAs('mine')], [false, true]);
});

test('a guest sells no packs, and no order for one is signed', async (t) => {
  let got = null;
  t.mock.method(require('../src/orders'), 'createOrders', (o) => { got = o; return {}; });
  state.site = { isOnFor: () => true };
  cli.packOrdersOf(state);
  assert.deepEqual(got.agents().map((a) => a.id), ['mine']);
  assert.deepEqual([got.isSoldHere('guest', 'x'), got.isSoldHere('mine', 'x')], [false, true]);
  await assert.rejects(got.signer(state.agents[0]), /sells no packs yet/);
  assert.equal(typeof (await got.signer(state.agents[1])).signOffer, 'function');
});

test('a guest sells nothing by contract', (t) => {
  const runtime = require('../src/access-contract-runtime');
  const made = [];
  t.mock.method(runtime, 'sellsByContract', () => true);
  t.mock.method(runtime, 'createContractRuntime', ({ iAddress }) => { made.push(iAddress); return {}; });
  for (const a of state.agents) cli.ensureContractRuntime(state, a, {});
  assert.deepEqual(made, [MINE]);
});
