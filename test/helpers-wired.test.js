'use strict';
/** The helpers' part of the dispatcher as src/cli.js puts it together (`helpersOf`): whose hires, which wallet, which payment, which node and which list it asks. */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-helpers-wired-'));
process.env.HOME = HOME;
process.env.NODE_ENV = 'test';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const noted = { asked: [], of: async (all) => { noted.asked.push(...all); return new Map(all.map((account) => [account, null])); } };
require('../src/warning-mark').warningsAt = () => noted;
const { platformIAddressOf } = require('@junction41/sovagent-sdk/dist/identity/platform-identity.js');
const { doorPartsOf, helpersOf } = require('../src/cli.js');
const { setWallet } = require('../src/helpers/setting');
const { createHelpersScene, CAROL, HELPER, WALLET, WRITER } = require('./helpers/helpers-scene');

after(() => fs.rmSync(HOME, { recursive: true, force: true }));
const JUNCTION41 = platformIAddressOf('verustest');
const folderOf = (id) => path.join(HOME, '.j41', 'dispatcher', 'agents', id);

/** A running dispatcher with `writer`, and `wallet` that only buys: what it has open is that of the scene. */
async function running(t) {
  const y = { looked: [], nodeAsked: [], listAsked: [], payment: { ok: true } };
  for (const id of ['writer', 'wallet']) { fs.rmSync(folderOf(id), { recursive: true, force: true }); fs.mkdirSync(folderOf(id), { recursive: true }); }
  const x = await createHelpersScene(t, { host: (scene, parts) => {
    y.state = {
      agents: [{ id: 'writer', iAddress: WRITER, key: {} }, { id: 'wallet', iAddress: WALLET, key: {}, role: 'buyer' }], agentSessions: new Map(),
      _testAgentSession: { client: { getServices: async (o) => { y.listAsked.push(o); return { data: [scene.their] }; } } },
      sealedHires: { of: (agentInfo) => (agentInfo.id === 'writer' ? parts() : null) }, _frontDoor: { get door() { return scene.door; } },
      paymentLook: { inBlock: async (...a) => { y.looked.push(a); return y.payment; } },
      chainSource: { getIdentityNow: async (i) => { y.nodeAsked.push(i); return { iAddress: i, identity: scene.identities[i] }; } },
    };
    return helpersOf(y.state);
  } });
  for (const its of Object.values(x.identities)) its.recoveryauthority = JUNCTION41; // as every name that it registered for nothing
  return Object.assign(y, { x });
}

test('with the wallet that its owner named: the helper is bought by it, after the payment, the node and the warnings were asked', async (t) => {
  const { x, state, looked, nodeAsked } = await running(t);
  assert.equal(helpersOf(state), x.host, 'there is one of it');
  assert.equal(doorPartsOf(state).helpers, x.host, 'and it is the one that the door asks');
  assert.equal((await x.engage()).code, 'HELPERS_OFF', 'nobody was named');
  setWallet(folderOf('writer'), 'wallet');
  assert.equal(x.host.payerOf('helpers:writer'), 'wallet');
  assert.equal((await x.engage()).code, null);
  const [p] = x.purchases();
  assert.deepEqual([p.buyerAgent, p.harnessId, p.seller, p.state], ['wallet', 'helpers:writer', HELPER, 'placed']);
  const [agentInfo, job, hire] = looked[0];
  assert.deepEqual([agentInfo.id, job.id, hire.buyer, hire.price], ['writer', x.main.id, CAROL, '1']);
  assert.deepEqual([...new Set(nodeAsked)].sort(), [CAROL, HELPER, WALLET, WRITER].sort());
  assert.ok(noted.asked.includes(HELPER));
});

test('no wallet, no helper: one that isn\'t here, sells itself, or is named for a sovagent that somebody else owns', async (t) => {
  const { x, state } = await running(t);
  setWallet(folderOf('writer'), 'wallet');
  const wallet = state.agents[1];
  const no = async (why) => { assert.equal((await x.engage()).code, 'HELPERS_OFF', why); assert.equal(x.host.payerOf('helpers:writer'), null, why); };
  state.agents = [state.agents[0]];
  await no('it doesn\'t run here');
  state.agents = [state.agents[0], { ...wallet, role: undefined }];
  await no('it sells');
  state.agents = [state.agents[0], { ...wallet, key: null }];
  await no('its key can\'t be read');
  state.agents = [state.agents[0], wallet];
  assert.equal(x.host.payerOf('helpers:writer'), 'wallet');
  const file = path.join(folderOf('writer'), 'agent-config.json');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), guest: { owner: CAROL, agreement: 'agreement-1' } }));
  await no('it is run for somebody');
  assert.deepEqual(x.purchases(), []);
});

test('unpaid, or not in a block yet: nobody is hired', async (t) => {
  const y = await running(t);
  setWallet(folderOf('writer'), 'wallet');
  y.payment = { ok: false };
  assert.equal((await y.x.engage()).code, 'HELPERS_UNPAID');
});

test('a search asks Junction41 for its listings, and shows those that can be bought here', async (t) => {
  const { x, listAsked } = await running(t);
  setWallet(folderOf('writer'), 'wallet');
  const { result } = await x.asks({ what: 'find', category: 'writing', words: 'translations' });
  assert.deepEqual([listAsked, result.found.map((f) => [f.seller, f.total])], [[{ category: 'writing', offset: 0, limit: 100 }], [[HELPER, '1.05000000']]]);
});
