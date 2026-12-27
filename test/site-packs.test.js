'use strict';
/** Packs in the chat on a website, asked over HTTP as the page asks: an order is signed, paid, begun and used up. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'site-packs-'));
process.env.HOME = HOME;
process.env.J41_BEHIND_CLOUDFLARE = '1';
os.homedir = () => HOME;
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const { startWebhookServer } = require('../src/webhook-server');
const { createSiteDoor } = require('../src/site/door');
const { madeUpModel } = require('./helpers/made-up-model');
const { packWorld, ENTRY, LISTING, PACK } = require('./helpers/pack-world');

const DIR = path.join(HOME, '.j41', 'dispatcher');
const AGENTS = path.join(DIR, 'agents');
const SHOP = 'shop-0001';
fs.mkdirSync(path.join(AGENTS, 'agent-1'), { recursive: true });

async function chat(t, { free = 1, entry = ENTRY, ...o } = {}) {
  fs.writeFileSync(path.join(DIR, 'sites.json'), JSON.stringify({ v: 1, sites: { [SHOP]: { state: 'on', agent: 'agent-1', listing: LISTING, origin: 'https://shop.example', free } } }));
  const w = packWorld(t, { entry, ...o, over: { isSoldHere: (...a) => door.isOnFor(...a) } });
  Object.assign(w.agent, { identity: 'pippin.agentplatform@' });
  const model = await madeUpModel(t);
  const door = createSiteDoor({
    agents: () => [w.agent], agentsDir: AGENTS, settingsOf: () => ({ llmProvider: 'custom', llmBaseUrl: model.url, llmModel: 'made-up-1' }), servicesOf: () => (w.isUnread ? null : w.listing ? [w.listing.entry] : []),
    orders: { isOn: () => w.orders.isOn(), isRunning: (...a) => w.orders.isRunning(...a), isOwed: (...a) => w.orders.isOwed(...a), hold: (...a) => w.orders.hold(...a), sign: (...a) => w.orders.sign(...a), ready: (...a) => w.orders.ready(...a), unlock: (...a) => w.orders.unlock(...a), offerOf: (...a) => w.orders.offerOf(...a) },
    now: () => w.at.now, log: (line) => w.said.push(line), waitMs: 5000,
  });
  const server = startWebhookServer(0, new Map([['agent-1', { secret: 's', identity: 'pippin.agentplatform@' }]]), () => {}, null, { site: door });
  if (!server.listening) await new Promise((go) => { server.once('listening', go); });
  t.after(() => { model.hold = null; server.closeAllConnections(); server.close(); });
  const { port } = server.address();
  const call = (method, where, body, headers = {}) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path: `/j41/site/${SHOP}/${where}`, agent: false, headers: { 'cf-connecting-ip': '203.0.113.9', ...(body ? { 'content-type': 'application/json' } : {}), ...headers } }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, json: JSON.parse(text) }));
    });
    req.on('error', reject);
    req.end(body && JSON.stringify(body));
  });
  let n = 0;
  const ask = (question, pack, { askId = `ask-${String(n++).padStart(8, '0')}`, visitor = 'a'.repeat(32) } = {}) => call('POST', 'ask', { askId, visitor, turns: [{ role: 'user', content: question }], ...(pack && { code: pack.code, unlockSecret: pack.secret }) });
  return { w, model, door, call, ask, state: async () => (await call('GET', 'state')).json };
}
const codeOf = ({ status, json }) => [status, json.error?.code ?? null];

test('from the order to the last question, as the page and the frame around it do it', async (t) => {
  const { w, call, ask, state, model } = await chat(t, { entry: { ...ENTRY, packs: [{ ...PACK, units: 2 }] } });
  const shown = await state();
  assert.deepEqual([shown.packsOn, shown.frame, shown.packs.map((p) => p.id)], [true, 'https://api.junction41.io', ['p1']]);
  const { code, secret } = w.j41.order();
  const signed = await call('POST', 'order', { code });
  assert.deepEqual([signed.status, signed.json.text], [200, w.j41.orders.get(code).text]);
  assert.deepEqual((await call('GET', `orders/${code}`)).json, signed.json);
  for (let i = 0; i < 61; i++) assert.deepEqual((await call('POST', 'paid', { code })).status, 202, 'nobody has paid yet: the frame says it again');
  w.pay(code);
  assert.equal((await call('POST', 'paid', { code })).status, 200);
  assert.equal((await call('POST', 'unlock', { code, unlockSecret: secret })).status, 202);
  w.pay(code, 'platform');
  assert.deepEqual(codeOf(await call('POST', 'unlock', { code, unlockSecret: 'x'.repeat(43) })), [403, 'WRONG_SECRET']);
  const begun = await call('POST', 'unlock', { code, unlockSecret: secret });
  assert.deepEqual([begun.status, begun.json.pack.left], [200, 2]);

  const answers = [];
  for (const q of ['one', 'two', 'three']) answers.push(await ask(q, { code, secret }));
  assert.deepEqual(answers.map(({ status, json }) => [status, json.free.left, json.pack?.left ?? null]), [[200, 0, null], [200, 0, 1], [200, 0, 0]], 'the free question goes first');
  assert.match(JSON.stringify(model.prompts[0]), /50 questions: 2 for 30 days, 1\.5 VRSCTEST/);
  const over = await ask('four', { code, secret });
  assert.deepEqual([codeOf(over), over.json.free.left], [[409, 'PACK_OVER'], 0]);
  assert.deepEqual(codeOf(await ask('five')), [429, 'QUESTIONS_TODAY']);
  assert.equal(model.prompts.length, 3);
});

test('no answer takes no unit, and the same question once more takes none either', async (t) => {
  const { w, ask, model } = await chat(t, { free: 0 });
  const pack = await w.begun();
  const left = () => 50 - w.orders.store.read(pack.code).used;
  model.isAway = true;
  assert.deepEqual([codeOf(await ask('x', pack)), left()], [[503, 'NO_ANSWER'], 50]);
  model.isAway = false;
  const askId = 'the-same-one';
  const [a, b] = await Promise.all([ask('x', pack, { askId }), ask('x', pack, { askId })]);
  assert.ok([a.status, b.status].includes(200));
  assert.equal((await ask('x', pack, { askId })).status, 200);
  assert.equal(left(), 49);
  assert.deepEqual(codeOf(await ask('x', { code: pack.code, secret: 'y'.repeat(43) })), [403, 'WRONG_SECRET']);
  assert.deepEqual(codeOf(await ask('x', { code: 'J41-ZZZZZZZZ', secret: 'y'.repeat(43) })), [404, 'ORDER_UNKNOWN']);
  assert.deepEqual(codeOf(await ask('x', { code: '../../x', secret: 'y'.repeat(43) })), [404, 'ORDER_UNKNOWN']);
  assert.equal(left(), 49);
});

test('a unit is on the disk before its answer goes out', async (t) => {
  const { w, ask } = await chat(t, { free: 0 });
  const pack = await w.begun();
  fs.chmodSync(w.dir, 0o500);
  try { assert.deepEqual(codeOf(await ask('x', pack)), [503, 'NO_ANSWER']); } finally { fs.chmodSync(w.dir, 0o700); }
  const got = await ask('x', pack);
  assert.deepEqual([got.status, got.json.pack.left, w.orders.store.read(pack.code).used], [200, 49, 1]);
});

test('whoever has bought goes before those who ask for free', async (t) => {
  const { w, ask, model } = await chat(t, { free: 100 });
  const pack = await w.begun();
  const wait = () => new Promise((go) => { setTimeout(go, 150); });
  model.hold = 'slow';
  const all = ['a', 'b', 'c', 'd', 'e'].map((q) => ask(`slow ${q}`, null, { visitor: q.repeat(32) }));
  await wait();
  all.push(ask('slow bought', pack));
  await wait();
  model.hold = null;
  await Promise.all(all);
  assert.deepEqual(model.prompts.slice(4).map((p) => (JSON.stringify(p).includes('bought') ? 'bought' : 'free')), ['bought', 'free']);
});

test('only the page asks, and who sends one number after the other is not listened to any more', async (t) => {
  const { w, call } = await chat(t);
  assert.deepEqual(codeOf(await call('POST', 'order', { code: 'J41-00000001' }, { 'sec-fetch-site': 'cross-site' })), [403, 'NOT_THIS_PAGE']);
  assert.deepEqual(codeOf(await call('POST', 'order', { code: 'x' })), [404, 'ORDER_UNKNOWN']);
  for (let i = 0; i < 60; i++) assert.deepEqual(codeOf(await call('POST', 'order', { code: `J41-ZZZZZZ${String(i).padStart(2, '0')}` })), [404, 'ORDER_UNKNOWN']);
  const before = w.calls.length;
  assert.deepEqual(codeOf(await call('POST', 'order', { code: 'J41-ZZZZZZZZ' })), [503, 'SITE_BUSY']);
  assert.equal(w.calls.length, before);
  w.at.now += 10 * 60_000;
  assert.deepEqual(codeOf(await call('POST', 'order', { code: 'J41-ZZZZZZZZ' })), [404, 'ORDER_UNKNOWN']);
});

test('a listing without packs, or a server that sells none, offers none, and the page still hears the frame around it', async (t) => {
  const { packs: _none, ...bare } = ENTRY;
  for (const [o, isOn] of [[{ entry: bare }, true], [{ entry: { ...ENTRY, packs: [{ ...PACK, units: 0 }] } }, true], [{}, false]]) {
    const { w, state, ask, model } = await chat(t, o);
    w.isOn = isOn;
    const { packs, packsOn, frame } = await state();
    assert.deepEqual([packs, packsOn, frame], [[], false, 'https://api.junction41.io'], 'an order for a pack that isn\'t known here yet, or a pack that was bought before the last one was taken out');
    assert.equal((await ask('x')).status, 200);
    assert.doesNotMatch(JSON.stringify(model.prompts), /What a visitor can buy here/);
  }
});

test('a listing that has ended: a pack that runs goes on to its last question, one that is paid can begin, and nobody else gets anything', async (t) => {
  const { w, call, ask, state, model } = await chat(t, { free: 3, entry: { ...ENTRY, packs: [{ ...PACK, units: 2 }] } });
  const pack = await w.begun();
  const paid = w.j41.order(); // paid and said to be ready, and its buyer hasn't come back yet
  await w.orders.sign(w.agent, paid.code);
  w.pay(paid.code);
  await w.orders.ready(w.agent, paid.code);
  w.pay(paid.code, 'platform');
  const late = w.j41.order(); // signed, and paid only after the end of the listing
  await w.orders.sign(w.agent, late.code);
  const fresh = w.j41.order();

  w.publish(null);
  const shown = await state();
  assert.deepEqual([shown.packsOn, shown.packs, shown.free.most, shown.free.left, shown.frame], [false, [], 0, 0, 'https://api.junction41.io'], 'the frame can hand over a pack that was bought');
  assert.deepEqual(codeOf(await ask('for free')), [403, 'NO_FREE_QUESTIONS']);
  assert.deepEqual(codeOf(await call('POST', 'order', { code: fresh.code })), [409, 'ORDER_NOT_TAKEN']);
  w.pay(late.code);
  assert.deepEqual(codeOf(await call('POST', 'paid', { code: late.code })), [409, 'ORDER_NOT_TAKEN'], 'its money goes back');
  assert.deepEqual([(await ask('one', pack)).json.pack.left, (await ask('two', pack)).json.pack.left], [1, 0]);
  assert.doesNotMatch(JSON.stringify(model.prompts.at(-1)), /can buy here/);
  assert.equal(w.said.filter((line) => /"Questions about apples" isn't among its listings any more, so it answers only whoever bought a pack of it/.test(line)).length, 1);

  const begun = await call('POST', 'unlock', { code: paid.code, unlockSecret: paid.secret });
  assert.deepEqual([begun.status, begun.json.pack.left], [200, 2]);
  assert.equal((await ask('three', paid)).status, 200);
  await w.orders.end(paid.code);
  w.at.now += 61_000;
  assert.deepEqual(codeOf(await ask('four', paid)), [404, 'SITE_OFF'], 'and with the last of them the chat is off');
});

test('a listing that has ended: the chat is on as long as a pack of that very listing runs, and off when its days are over', async (t) => {
  const { w, call, ask } = await chat(t);
  const pack = await w.begun();
  w.publish(null);
  assert.equal((await ask('one', pack)).status, 200);
  assert.deepEqual([w.orders.isOwed(w.agent.id, 'Another listing'), w.orders.isOwed('somebody else', w.orders.store.all().find((o) => o.code === pack.code).listing)], [false, false]);
  w.at.now = w.orders.store.all().find((o) => o.code === pack.code).endsAt - 1000;
  assert.equal((await call('GET', 'state')).status, 200);
  w.at.now += 61_000;
  assert.deepEqual(codeOf(await call('GET', 'state')), [404, 'SITE_OFF']);
});

test('a listing that has ended: nothing is owed for what was never paid or whose time to begin is over, and listings that can\'t be read are no end', async (t) => {
  const { w, call } = await chat(t);
  const paid = w.j41.order();
  await w.orders.sign(w.agent, paid.code);
  const isOff = async () => codeOf(await call('GET', 'state'))[1] === 'SITE_OFF';
  w.publish(null);
  assert.equal(await isOff(), true, 'signed only');
  w.publish(ENTRY);
  w.pay(paid.code);
  await w.orders.ready(w.agent, paid.code);
  w.publish(null);
  w.at.now += 61_000;
  assert.equal(await isOff(), false);
  w.isUnread = true;
  assert.equal(await isOff(), true, 'whether SovGuard is on there isn\'t known');
  w.isUnread = false;
  assert.equal(await isOff(), false);
  w.at.now += 14 * 24 * 3600_000;
  assert.equal(await isOff(), true, 'who hasn\'t begun by then gets their money back');
});
