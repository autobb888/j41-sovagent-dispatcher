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
const { testKey } = require('./helpers/real-identity');
const { createHelpersScene, CAROL, HELPER, WALLET, WRITER } = require('./helpers/helpers-scene');

after(() => fs.rmSync(HOME, { recursive: true, force: true }));
const JUNCTION41 = platformIAddressOf('verustest');
const folderOf = (id) => path.join(HOME, '.j41', 'dispatcher', 'agents', id);

/** A running dispatcher with `writer`, and `wallet` that only buys: what it has open is that of the scene. */
async function running(t) {
  const y = { looked: [], nodeAsked: [], payment: { ok: true } };
  for (const id of ['writer', 'wallet']) { fs.rmSync(folderOf(id), { recursive: true, force: true }); fs.mkdirSync(folderOf(id), { recursive: true }); }
  fs.writeFileSync(path.join(folderOf('wallet'), 'keys.json'), JSON.stringify({ ...testKey(), iAddress: WALLET, role: 'buyer' }));
  const x = await createHelpersScene(t, { host: (scene, parts) => {
    y.state = {
      agents: [{ id: 'writer', iAddress: WRITER, key: {} }, { id: 'wallet', iAddress: WALLET, key: {}, role: 'buyer' }], agentSessions: new Map(),
      _testAgentSession: { client: { getServices: async () => { throw new Error('a sovagent of here asked for the list'); } } },
      sealedHires: { of: (agentInfo) => (agentInfo.id === 'writer' ? parts() : null) }, _frontDoor: { get door() { return scene.door; } },
      paymentLook: { inBlock: async (...a) => { y.looked.push(a); return y.payment; } },
      chainSource: { getIdentityNow: async (i) => { y.nodeAsked.push(i); return { iAddress: i, name: scene.names[i] ?? null, identity: scene.identities[i] }; } },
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

test('unpaid, or not in a block yet: nobody is hired, and it is asked again', async (t) => {
  const y = await running(t);
  setWallet(folderOf('writer'), 'wallet');
  y.payment = { ok: false };
  assert.equal((await y.x.engage()).isDone, false);
  assert.deepEqual(y.x.purchases(), []);
});

test('a search asks for Junction41\'s public list, without saying who asks, and shows what can be bought here', async (t) => {
  const { x } = await running(t);
  setWallet(folderOf('writer'), 'wallet');
  const heard = [];
  t.mock.method(globalThis, 'fetch', async (url, { headers }) => {
    heard.push({ url, headers: new Headers(headers) });
    return Response.json({ data: url.includes('categories') ? [{ id: 'content-media', name: 'Content & Media' }] : [x.their] });
  });
  const { code, result } = await x.asks({ what: 'find', category: 'content-media', words: 'translations' });
  assert.deepEqual([code, result.found.map((f) => [f.seller, f.total])], [null, [[HELPER, '1.05000000']]]);
  assert.deepEqual(heard.map(({ url }) => new URL(url).pathname).sort(), ['/v1/services', '/v1/services/categories']);
  assert.deepEqual(Object.fromEntries(new URL(heard.find(({ url }) => url.includes('?')).url).searchParams), { category: 'content-media', limit: '100', offset: '0' });
  for (const { headers } of heard) assert.deepEqual([headers.get('cookie'), headers.get('authorization'), JSON.stringify([...headers]).includes(WRITER)], [null, null, false]);
});

test('while the dispatcher starts the local door may still come; once it has started without one, a hire ends without it', async (t) => {
  const { x, state } = await running(t);
  setWallet(folderOf('writer'), 'wallet');
  assert.equal((await x.engage()).code, null);
  x.door.stop();
  const close = () => x.host.of('writer').close(x.hire);
  state._frontDoor = undefined;
  await assert.rejects(close(), { code: 'HELPERS_DOOR' });
  state.startupComplete = true;
  await close();
  assert.ok(!x.hire.kept().areHelpersClosed);
  x.openDoor();
  state._frontDoor = { door: x.door };
  await close();
  assert.ok(x.hire.kept().areHelpersClosed);
});

test('the owner sets under [door] how many purchases one program, or one sovagent\'s helpers, may have', async (t) => {
  const { state } = await running(t);
  const file = path.join(HOME, '.j41', 'dispatcher', 'config.toml');
  const { invalidateConfigCache } = require('../src/config-loader');
  t.after(() => { fs.rmSync(file, { force: true }); invalidateConfigCache(); });
  const { open, new_in_an_hour: inAnHour } = doorPartsOf(state).most();
  fs.writeFileSync(file, '[door]\nopen = 7\nnew_in_an_hour = 200\n');
  invalidateConfigCache(); // it is read again after some seconds
  const now = doorPartsOf(state).most();
  assert.deepEqual([open, inAnHour, now.open, now.new_in_an_hour, now.reviews], [50, 60, 7, 200, 'ask']);
});
