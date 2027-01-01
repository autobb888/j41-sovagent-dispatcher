'use strict';
/** `doctor` says of each sovagent that sells work whether it can be hired now, and if not what to do (sealed-hires/can-be-hired.js). */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const net = require('node:net');
const path = require('node:path');
const { hiredNow } = require('../src/sealed-hires/can-be-hired');
const { HireError } = require('../src/sealed-hires/errors');
const { version: OURS } = require('../package.json');
const { createCliScene, SELLER } = require('./helpers/sealed-cli-scene');
const { identityOf, LISTING } = require('./helpers/sealed-seller-scene');

const NOW = 1_800_000_000_000;
const binding = ({ who = SELLER, epoch = 3, caps = 'accept-v1,hires-v2', until = NOW / 1000 + 60 } = {}) => `J41-KEY-V2|intake|j41-seal-v2|${who}|-|${epoch}|${'a'.repeat(86)}|${'0'.repeat(64)}|${caps}|${until}|1`;
const identity = (o) => ({ identityaddress: SELLER, ...identityOf([LISTING], o) });
/** All is well, but for what a test says. */
const all = (o = {}) => ({
  id: 'shop', iAddress: SELLER, isRunning: true, isOn: true, now: () => NOW, epochs: () => [{ epoch: 3 }], sovguardTrouble: async () => null, ...o,
  published: { sells: async () => true, marks: async () => [true, true], identity: async () => identity(), hasMoved: async () => false, isNamed: async () => true, ...o.published },
  client: () => ({ getKeyBinding: async () => o.served ?? { binding: binding() }, getDatasets: async ({ seller }) => ({ data: [], nextCursor: null, sellerCatalogState: seller === SELLER && 'catalog' in o ? o.catalog : 'verified' }) }),
});
const says = async (o) => { const { canBe, code, text } = await hiredNow(all(o)); return [canBe, code, text]; };
const isNot = async (o, code, text) => {
  const is = await says(o);
  assert.deepEqual(is.slice(0, 2), [false, code]);
  assert.match(is[2], (o.kind ?? 'agent') !== 'agent' ? /^nobody can order from shop now\. /i : /^shop can't be hired now\. /);
  assert.match(is[2], text);
  assert.ok(!is[2].includes('<sovagent>'), is[2]);
};

test('one whose listing, mark and key are there, with its dispatcher running, can be hired; who reads its hires is said', async () => {
  assert.deepEqual(await says(), [true, null, 'shop can be hired now. No server of Junction41 can read its hires']);
  // Of data and skills Junction41 sees more, so there it says less.
  for (const kind of ['data', 'skill']) assert.deepEqual(await says({ kind }), [true, null, 'shop can sell now. Its orders are sealed: Junction41 doesn\'t get them, unless a buyer sends them as proof in a dispute'], kind);
});

test('each thing in the way is named, with what to do', async () => {
  await isNot({ isOn: false }, 'OFF', /mainnet/);
  await isNot({ published: { sells: async () => false } }, 'NOTHING_FOR_SALE', /j41-dispatcher inspect shop/);
  await isNot({ isRunning: false }, 'NOT_RUNNING', /j41-dispatcher start/);
  const unmarked = { marks: async () => [true, false], identity: async () => identity({ isMarked: false }) };
  await isNot({ published: unmarked }, 'MARK_WAITS', /writes the mark in the next minutes/);
  await isNot({ published: unmarked, isRunning: false }, 'NOT_RUNNING', /start/);
  await isNot({ sovguardTrouble: async () => 'SOVGUARD_NOT_THERE' }, 'SOVGUARD_NOT_THERE', /sovguard/i);
  for (const served of [{ binding: null }, { binding: binding({ caps: 'accept-v1' }) }, { binding: binding({ until: NOW / 1000 - 1 }) }, { binding: binding({ who: 'iSomebodyElse' }) }]) await isNot({ served }, 'KEY_WAITS', /sends the key in the next minutes/);
  await isNot({ served: { binding: null }, isRunning: false }, 'NOT_RUNNING', /start/);
  await isNot({ epochs: () => [{ epoch: 2 }] }, 'HIRE_ELSEWHERE', /j41-dispatcher sealed take-over shop/);
  await isNot({ epochs: () => [], isRunning: false }, 'HIRE_ELSEWHERE', /take-over/);
});

test('data and skills: nobody can order while Junction41 can\'t ask this program or hasn\'t read the list of what is sold', async () => {
  for (const kind of ['data', 'skill']) {
    await isNot({ kind, doorTrouble: () => 'NO_ADDRESS' }, 'NO_ADDRESS', /j41-dispatcher data-setup shop --website https:/);
    await isNot({ kind, doorTrouble: () => 'NO_DOOR' }, 'NO_DOOR', /j41-dispatcher start --webhook-url https:/);
    await isNot({ kind, catalog: 'pending' }, 'CATALOG_WAITS', /hasn't read the list of what it sells yet.*j41-dispatcher datasets list shop/);
    await isNot({ kind, catalog: 'unreachable' }, 'CATALOG_NO_ANSWER', /got no answer.*j41-dispatcher datasets list shop/);
    await isNot({ kind, catalog: 'refused' }, 'CATALOG_REFUSED', /didn't take the list.*j41-dispatcher datasets list shop/);
    for (const catalog of [null, 'legacy', 'a word of a later version']) await isNot({ kind, catalog }, 'NOTHING_PUBLISHED', kind === 'data' ? /j41-dispatcher datasets publish shop/ : /j41-dispatcher skill publish shop/);
    // One thing at a time, and first what the rest waits for.
    await isNot({ kind, catalog: 'pending', isRunning: false }, 'NOT_RUNNING', /j41-dispatcher start/);
    await isNot({ kind, doorTrouble: () => 'NO_ADDRESS', catalog: 'unreachable' }, 'NO_ADDRESS', /data-setup/);
  }
  // Work needs neither.
  assert.equal((await says({ doorTrouble: () => 'NO_ADDRESS', catalog: null }))[0], true);
});

const row = (serviceType, more) => ({ name: 'X', serviceType, status: 'active', takesSealedHires: serviceType === 'agent', takesSealedOrders: serviceType !== 'agent', hireBlockedReason: null, ...more });
const lists = (...rows) => ({ listed: async () => rows });

test('what stands only in Junction41\'s list: nobody can order it, and the one command that helps is named', async () => {
  const none = { sells: async () => false, isNamed: async () => false };
  // Data by colour, kind and taste: Junction41 makes the listing of it by itself, and the seller's own list has nothing. This comes before what a running dispatcher would do.
  for (const isRunning of [true, false]) {
    for (const published of [none, {}]) await isNot({ kind: 'data', published, isRunning, catalog: 'legacy', ...lists(row('dataset', { takesSealedOrders: false })) }, 'DATA_OLD_FORM', /way from before.*Publish it: j41-dispatcher datasets publish shop$/);
  }
  for (const kind of ['data', 'skill']) await isNot({ kind, published: none, catalog: null }, 'NOTHING_PUBLISHED', /publish shop/);
  // A model or a computer, whether something else of it stands on the chain or not.
  for (const published of [none, { isNamed: async (name) => name !== 'X' }]) {
    await isNot({ kind: 'model', published, ...lists(row('api-endpoint')) }, 'LISTING_NOT_ON_CHAIN', /"X" stands only at Junction41, and not on its VerusID.*j41-dispatcher keys move shop$/);
  }
  // One that has moved is read from the chain alone: there it is only late.
  await isNot({ kind: 'model', published: { ...none, hasMoved: async () => true }, ...lists(row('api-endpoint')) }, 'NOTHING_FOR_SALE', /inspect shop/);
  assert.equal((await says({ kind: 'model', published: { hasMoved: async () => true, isNamed: async () => false }, ...lists(row('api-endpoint')) }))[0], true);
  assert.equal((await says({ kind: 'data', published: { isNamed: async () => false }, ...lists(row('dataset')) }))[0], true, 'the listing of a catalog is Junction41\'s own');
});

test('Junction41 takes no order for it, although all is well here: never that it can be hired', async () => {
  for (const [kind, type, more] of [['agent', 'agent', { takesSealedHires: false }], ['model', 'api-endpoint', { takesSealedOrders: false }], ['compute', 'gpu-rental', { takesSealedOrders: false }], ['data', 'dataset', { takesSealedOrders: false }]]) {
    await isNot({ kind, ...lists(row(type, more)) }, 'ORDERS_NOT_TAKEN', /Junction41 hasn't heard/);
    await isNot({ kind, ...lists(row(type), row(type, { ...more, hireBlockedReason: 'SELLER_KEY_MISSING' })) }, 'KEY_WAITS', /sends the key/);
    assert.equal((await says({ kind, ...lists(row(type, more)), isJustStarted: true }))[0], true, 'it hears that with the first question for work');
    assert.equal((await says({ kind, ...lists(row(type)) }))[0], true, kind);
  }
  assert.equal((await says(lists(row('agent', { takesSealedHires: undefined, takesSealedOrders: false }), row('api-endpoint', { status: 'inactive', takesSealedOrders: false }))))[0], true, 'what it doesn\'t say, and what is off, is in nobody\'s way');
});

test('the dispatcher that runs is asked: another version of it has to be started again, and what its computer can\'t give now is said as there', async () => {
  const unmarked = { marks: async () => [false, false], identity: async () => identity({ isMarked: false }) };
  const runs = (version, notNow = []) => ({ runs: { version, notNow } });
  for (const o of [{ published: unmarked }, { served: { binding: null } }, lists(row('agent', { takesSealedHires: false }))]) {
    for (const [version, said] of [['3.1.0', /\(3\.1\.0\)/], [null, /before this one/]]) {
      await isNot({ ...o, ...runs(version) }, 'RUNS_OTHER_VERSION', said);
      await isNot({ ...o, ...runs(version) }, 'RUNS_OTHER_VERSION', /Stop it, and start it again: j41-dispatcher start$/);
    }
    assert.notEqual((await says({ ...o, ...runs(OURS) }))[1], 'RUNS_OTHER_VERSION');
  }
  assert.equal((await says(runs('3.1.0')))[0], true, 'nothing is in the way');
  const is = { code: 'MODEL_AWAY', why: 'The model is away', todo: 'Look at it', text: 'Nobody can order its model from shop now. The model is away. Look at it' };
  assert.deepEqual(await hiredNow(all({ kind: 'model', published: unmarked, ...runs(OURS, [is]) })), { id: 'shop', canBe: false, ...is });
});

test('nobody has its key: a 404 is an answer. Where nobody can be asked it is said that it isn\'t known, and never that it can be hired', async () => {
  const failing = (e) => ({ ...all(), client: () => ({ getKeyBinding: async () => { throw e; } }) });
  assert.equal((await hiredNow(failing(Object.assign(new Error('x'), { statusCode: 404 })))).code, 'KEY_WAITS');
  for (const o of [failing(Object.assign(new Error('x'), { statusCode: 502 })), all({ published: { sells: async () => { throw new HireError('HIRE_LISTING_UNSURE'); } } }), all({ epochs: () => { throw new Error('damaged'); } })]) {
    const is = await hiredNow(o);
    assert.equal(is.canBe, null);
    assert.match(is.text, /^shop: it isn't known now whether it can be hired/);
  }
});

test('doctor: a line for each sovagent of this computer that sells work, asked without its passphrase', async (t) => {
  const x = await createCliScene(t);
  await x.program.poll();
  x.shop();
  const lines = async () => (await x.run(['doctor'], { typed: '', env: { J41_KEYS_PASSPHRASE: '' } })).stdout.split('\n').filter((l) => /hired/.test(l));
  const [line, ...more] = await lines();
  assert.match(line, /shop can't be hired now\. The dispatcher doesn't run, so nobody would answer\. Start it: j41-dispatcher start/);
  assert.deepEqual(more.filter((l) => !l.includes(line.trim().slice(line.trim().indexOf('shop')))), [], 'the sovagent that only buys has none');
  const one = await x.run(['doctor', 'shop'], { typed: '' });
  assert.match(one.stdout, /❌ shop[^\n]*\n(?: +[✗⚠][^\n]*\n)* +✗ \[not_running\] The dispatcher doesn't run, so nobody would answer → Start it: j41-dispatcher start/, one.stdout + one.stderr);
  assert.equal(one.status, 1);
  x.nodeIsDown = true;
  assert.deepEqual(await lines(), [], 'whether it sells anything isn\'t known here either');
  fs.writeFileSync(path.join(x.dir, 'agents', 'shop', 'profile.json'), JSON.stringify({ profile: { name: 'shop' }, services: [LISTING] }));
  assert.match((await lines())[0], /shop: it isn't known now whether it can be hired/);
});

test('doctor: one that sells data has its line too, once Junction41 takes such orders sealed', async (t) => {
  const x = await createCliScene(t);
  await x.program.poll();
  x.shop();
  const file = path.join(x.dir, 'agents', 'shop', 'keys.json');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), kind: 'data' }));
  x.s.show({ list: [{ ...LISTING, serviceType: 'dataset' }] });
  const lines = async () => (await x.run(['doctor'], { typed: '', env: { J41_KEYS_PASSPHRASE: '' } })).stdout.split('\n').filter((l) => /\bhired\b|order from/.test(l));
  assert.deepEqual(await lines(), [], 'a Junction41 of before takes its orders in the old way, and they need no mark');
  x.j41.sealedKinds = ['agent', 'dataset'];
  assert.match((await lines())[0] ?? '', /Nobody can order from shop now\. The dispatcher doesn't run, so nobody would answer\. Start it: j41-dispatcher start/);
});

test('doctor beside a dispatcher that runs: what that one says of itself counts, and one of another version has to be started again', async (t) => {
  const x = await createCliScene(t);
  await x.program.poll();
  x.shop();
  x.front = ({ at }) => (at === `GET /v1/services/agent/${SELLER}` ? { status: 200, data: [row('agent', { name: LISTING.name, price: 0, takesSealedHires: false })] } : undefined);
  let runs;
  const control = http.createServer((req, res) => { res.end(JSON.stringify(req.url === '/v1/agents' && req.headers.authorization === 'Bearer its-token' ? runs : {})); });
  await new Promise((go) => { control.listen(0, '127.0.0.1', go); });
  const short = fs.mkdtempSync('/tmp/j41-'); // the name of a socket can't be long
  fs.symlinkSync(x.home, path.join(short, 'h'));
  const HOME = path.join(short, 'h');
  const socket = net.createServer((s) => s.end());
  await new Promise((go) => { socket.listen(path.join(HOME, '.j41', 'dispatcher', 'control.sock'), go); });
  t.after(() => { control.close(); socket.close(); fs.rmSync(short, { recursive: true, force: true }); });
  fs.writeFileSync(path.join(x.dir, 'control.token'), 'its-token', { mode: 0o600 });
  fs.appendFileSync(path.join(x.dir, 'config.toml'), `\n[runtime]\ncontrol_api_port = ${control.address().port}\n`);
  const says = async (is) => {
    runs = is;
    const { stdout, stderr } = await x.run(['doctor'], { typed: '', env: { HOME } });
    return stdout.split('\n').find((l) => /shop can't be hired|from shop now/.test(l)) ?? `${stdout}${stderr}`;
  };
  assert.match(await says({ agents: [{ id: 'shop' }] }), /The dispatcher that runs is another version than this one \(one from before this one\).*Stop it, and start it again/);
  assert.match(await says({ version: OURS, agents: [{ id: 'shop', notNow: [] }] }), /Junction41 hasn't heard.*Leave the dispatcher running/);
  assert.match(await says({ version: OURS, agents: [{ id: 'other' }, { id: 'shop', notNow: [{ code: 'X', why: 'w', todo: 'd', text: 'Nobody can order its model from shop now. It is away.' }] }] }), /Nobody can order its model from shop now\. It is away\./);
});

test('doctor of one: what only Junction41 lists is no ✅, and with --refresh the one command that helps stands there and no other', async (t) => {
  const x = await createCliScene(t);
  await x.program.poll();
  x.shop();
  x.j41.sealedKinds = ['agent', 'api-endpoint'];
  const file = path.join(x.dir, 'agents', 'shop', 'keys.json');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), kind: 'model' }));
  x.s.show({ list: [] });
  x.front = ({ at }) => {
    if (at === `GET /v1/services/agent/${SELLER}`) return { status: 200, data: [row('api-endpoint', { name: 'My model', price: 0, currency: 'VRSCTEST' })] };
    return at.endsWith('/refresh') ? { status: 200, data: { refreshed: true, agent: true, services: false } } : undefined;
  };
  for (const more of [[], ['--refresh']]) {
    const { stdout, stderr, status } = await x.run(['doctor', 'shop', ...more], { typed: '' });
    assert.match(stdout, /❌ shop/, stdout + stderr);
    const ways = stdout.split('\n').filter((l) => l.includes('✗'));
    assert.deepEqual([status, ways.length], [1, 1], stdout);
    assert.match(ways[0], /\[listing_not_on_chain\] Its listing "My model" stands only at Junction41.* → Write it there: j41-dispatcher keys move shop$/);
  }
});

test('start: where nobody can order from a sovagent now, why and what to do stands there, by the address that it was started with', async (t) => {
  const Module = require('node:module');
  const load = Module._load;
  t.after(() => { Module._load = load; });
  Module._load = function loadWith(request, ...rest) {
    const real = load.call(this, request, ...rest);
    if (request === './sealed-hires/kinds') return { ...real, createKindsThere: () => async () => () => true };
    // The key of this one is at Junction41, and a listing of it may all the same stand only there.
    if (request === './sealed-hires/service') return { ...real, createSealedService: (o) => Object.assign(real.createSealedService(o), { announced: () => [{ agentId: 'agent-4', isAnnounced: true, sovguard: null }] }) };
    if (request !== './sealed-hires/can-be-hired') return real;
    return { ...real, hiredNow: async ({ id, kind, doorTrouble, isJustStarted }) => ({ id, canBe: id === 'agent-3' ? null : false, text: `${id} ${kind}: ${doorTrouble()}, ${isJustStarted}` }) };
  };
  const { runStart } = require('./helpers/dispatcher-harness');
  const agents = [['agent-1', 'data', 'https://shop.example.com'], ['agent-2', 'data', null], ['agent-3', 'skill', 'https://shop.example.com'], ['agent-4', 'agent', null]].map(([id, kind, website]) => ({
    id, kind, identity: `${id}@`, iAddress: `i${id}`, chainStatus: 'active', platformStatus: 'active', files: { 'keys.json': { identity: `${id}@`, iAddress: `i${id}`, address: `R${id}`, wif: 'UwifPlaceholderNotUsedByTheStub', kind }, 'agent-config.json': { ...(website && { website }) }, 'profile.json': { profile: { name: 'x' }, services: [{ name: 'Rows' }] } },
  }));
  for (const [argv, first] of [[[], 'NO_DOOR'], [['--webhook-url', 'https://shop.example.com'], 'null']]) {
    const r = await runStart({ agents, argv });
    for (let i = 0; i < 200 && !r.logged('agent-4 agent: '); i++) await new Promise((go) => { setImmediate(go); });
    const said = r.said().join('\n');
    await r.teardown();
    for (const line of [`  agent-1 data: ${first}, true\n`, '  agent-4 agent: NO_ADDRESS, true\n', '  Buyers\' orders to agent-3: nobody can order from it now, because every order is sealed and it takes none yet. ']) assert.ok(said.includes(line), said.slice(said.indexOf('Ready agents')));
    assert.match(said, /agent-2[^\n]*data-setup agent-2 --website/, 'one without an address isn\'t started, and it says why');
    assert.doesNotMatch(said, /Buyers' orders to agent-[124]|Junction41 can read them/);
  }
});
