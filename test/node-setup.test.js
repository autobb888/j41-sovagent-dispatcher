'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createNode } = require('../src/node');
const s = require('../src/node/settings');
const { costs, setUp, stayOn } = require('../src/node/setup');
const { findUpdate, installUpdate, watchUpdates } = require('../src/node/update');
const { targz } = require('./helpers/node-archives');
const { fake } = require('./helpers/node-fake');
const { release, sign, sha256, SIGNER, KEY } = require('./helpers/node-release');
const { serve } = require('./helpers/node-server');

const only = { skip: process.platform === 'win32' };
const GB = 1e9;
const at = (v) => `/releases/download/v${v}/Verus-CLI-Linux-v${v}-x86_64.tgz`;
const latest = (v) => ({ location: `/VerusCoin/VerusCoin/releases/tag/v${v}` });

/** Verus' servers of the test, and a folder for the node. All of it runs for real, with a small program in the place of verusd. */
async function place(t) {
  const root = path.join(fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'nst-')), 'verus', 'verustest');
  const chain = await targz([['blocks/', null], ['blocks/blk00000.dat', 'B'], ['chainstate/', null], ['chainstate/CURRENT', 'C']]);
  const hash = sha256(chain).toString('hex');
  const param = crypto.randomBytes(3000);
  const net = await serve({
    '/releases/latest': latest('1.3.0-3'), [at('1.3.0-3')]: { bytes: await release({ height: 1500, verusd: fake('1.3.0-3') }) },
    '/chain.tar.gz': { bytes: chain }, '/chain.tar.gz.verusid': { bytes: Buffer.from(JSON.stringify({ hash, signature: sign(hash, [KEY], SIGNER, 7) })) }, '/a.params': { bytes: param },
  });
  const same = async () => ({ status: 'active', identity: { identityaddress: SIGNER.identity, primaryaddresses: SIGNER.keys, minimumsignatures: 1 } });
  const lines = [];
  const d = {
    root, network: 'verustest', say: (l) => lines.push(l), onProgress: () => {}, askVerus: same, askChain: same, everyMs: 30, kind: 'process', system: 'linux-x64',
    junction41: async () => ({ blockHeight: 5001, settledBlock: { height: 4991, hash: 'a'.repeat(64) } }), ask: null,
    from: { github: net.url, params: net.url, chain: `${net.url}/chain.tar.gz` }, signers: { release: SIGNER, chain: SIGNER }, params: [{ name: 'a.params', bytes: 3000, sha256: sha256(param).toString('hex') }],
    here: { system: 'linux-x64', isContainer: false, freeDisk: 100 * GB, totalMemory: 16 * GB, freeMemory: 8 * GB },
  };
  const node = createNode(d);
  d.node = node;
  t.after(async () => { await node.stop().catch(() => {}); await net.close(); fs.rmSync(path.join(root, '..', '..'), { recursive: true, force: true }); });
  return { root, net, d, node, lines };
}

test('from nothing to ready, and the same command again does nothing twice', only, async (t) => {
  const { root, net, d, node } = await place(t);
  const is = await setUp(d);
  assert.deepEqual([is.code, is.isReady, is.version], ['NODE_READY', true, '1.3.0-3']);
  const note = s.readNote(root);
  assert.deepEqual([note.version, note.height, note.hasChain, note.isWanted, note.service], ['v1.3.0-3', 1500, true, true, 'process']);
  assert.ok(fs.existsSync(path.join(root, 'data', 'blocks', 'blk00000.dat')));
  assert.equal((await node.call('getinfo')).blocks, 5000);
  const asked = net.asked.length;
  assert.equal((await setUp(d)).code, 'NODE_READY');
  assert.equal(net.asked.length, asked);
  await node.stop();
  assert.equal((await node.look()).code, 'NODE_STOPPED');
  await node.start();
  for (let i = 0; i < 100 && !(await node.look()).isReady; i += 1) await new Promise((r) => { setTimeout(r, 30); });
  assert.equal(node.state().isReady, true);
});

test('no room: nothing is fetched, and nothing written', only, async (t) => {
  const { net, d } = await place(t);
  await assert.rejects(setUp({ ...d, here: { ...d.here, freeDisk: 20 * GB } }), { code: 'NODE_ROOM' });
  assert.equal(net.asked.length, 0);
});

test('a system that ends services at logout: asked to change that first, and where it can\'t, it stops before the download', only, async (t) => {
  const { net, d } = await place(t);
  let is = false;
  const service = { lingers: async () => is, makeLinger: async () => { throw new Error('no'); } };
  await assert.rejects(setUp({ ...d, kind: 'systemd', service }), (e) => e.code === 'NODE_LINGER' && /enable-linger/.test(e.message));
  assert.equal(net.asked.length, 0);
  is = null;
  await stayOn({ kind: 'systemd', svc: service });
  service.makeLinger = async () => { is = true; };
  is = false;
  await stayOn({ kind: 'systemd', svc: service });
  assert.equal(is, true);
});

test('a copied folder gets a login, a port and a name of its own', only, async (t) => {
  const { root, d } = await place(t);
  await setUp(d);
  const copy = path.join(root, '..', 'copy');
  fs.cpSync(root, copy, { recursive: true, filter: (f) => !f.endsWith('.sock') });
  const e = { ...d, root: copy, node: undefined };
  const node = createNode(e);
  assert.equal(node.state().code, 'NODE_MOVED');
  try {
    assert.equal((await setUp(e)).code, 'NODE_READY');
    const [a, b] = [s.readLogin(root, 'verustest'), s.readLogin(copy, 'verustest')];
    assert.notEqual(a.password, b.password);
    assert.notEqual(a.port, b.port);
    assert.ok(b.port >= 21000 && b.port < 30000, String(b.port));
    assert.equal((await d.node.look()).isReady, true, 'the first one runs on');
  } finally { await node.stop(); } // before the folder goes: afterwards nobody could tell its keeper
});

test('the chain anew: the wallet stays', only, async (t) => {
  const { root, d, node } = await place(t);
  await setUp(d);
  fs.writeFileSync(path.join(root, 'data', 'wallet.dat'), 'keys');
  fs.writeFileSync(path.join(root, 'data', 'blocks', 'blk00000.dat'), 'damaged');
  assert.equal((await setUp(d, { isNewChain: true })).code, 'NODE_READY');
  assert.equal(fs.readFileSync(path.join(root, 'data', 'blocks', 'blk00000.dat'), 'utf8'), 'B');
  assert.equal(fs.readFileSync(path.join(root, 'data', 'wallet.dat'), 'utf8'), 'keys');
  assert.ok(node.state().isReady);
});

test('an update: found and checked, but only installed on a yes; then the old one is gone', only, async (t) => {
  const { root, net, d, node } = await place(t);
  await setUp(d);
  assert.equal(await findUpdate(d), null);
  net.files['/releases/latest'] = latest('1.3.0-4');
  net.files[at('1.3.0-4')] = { bytes: await release({ version: '1.3.0-4', height: 1600, verusd: fake('1.3.0-4') }) };
  assert.equal(await findUpdate(d), 'v1.3.0-4');
  assert.equal(node.state().version, '1.3.0-3');
  assert.deepEqual(fs.readdirSync(path.join(root, 'bin')).sort(), ['v1.3.0-3', 'v1.3.0-4']);
  const asked = net.asked.length;
  assert.equal(await findUpdate(d), 'v1.3.0-4');
  assert.equal(net.asked.length, asked + 1, 'it isn\'t fetched twice');
  const is = await installUpdate(d, { node });
  assert.deepEqual([is.isReady, is.version], [true, '1.3.0-4']);
  assert.deepEqual(fs.readdirSync(path.join(root, 'bin')), ['v1.3.0-4']);
  assert.deepEqual([s.readNote(root).version, s.readNote(root).height, s.readNote(root).next], ['v1.3.0-4', 1600, null]);
  await assert.rejects(installUpdate(d, { node }), { code: 'NODE_NO_UPDATE' });
});

test('an update that runs, and still catches up: the old one stays until it is ready', only, async (t) => {
  const { root, net, d, node } = await place(t);
  await setUp(d);
  net.files['/releases/latest'] = latest('1.3.0-4');
  net.files[at('1.3.0-4')] = { bytes: await release({ version: '1.3.0-4', height: 1600, verusd: fake('1.3.0-4').replace('connections: 3', 'connections: 0') }) };
  await findUpdate(d);
  const is = await installUpdate(d, { node });
  assert.deepEqual([is.code, is.version], ['NODE_NO_PEERS', '1.3.0-4']);
  assert.deepEqual([fs.readdirSync(path.join(root, 'bin')).length, s.readNote(root).previous], [2, 'v1.3.0-3']);
});

test('an update that doesn\'t start: the old one runs again', only, async (t) => {
  const { root, net, d, node } = await place(t);
  await setUp(d);
  net.files['/releases/latest'] = latest('1.3.0-4');
  net.files[at('1.3.0-4')] = { bytes: await release({ version: '1.3.0-4', height: 1600, verusd: fake('1.3.0-4', { crash: true }) }) };
  await findUpdate(d);
  await assert.rejects(installUpdate(d, { node, answersMs: 700 }), { code: 'NODE_UPDATE_FAILED' });
  assert.deepEqual([s.readNote(root).version, s.readNote(root).height], ['v1.3.0-3', 1500]);
  for (let i = 0; i < 100 && !(await node.look()).isReady; i += 1) await new Promise((r) => { setTimeout(r, 30); });
  assert.equal(node.state().version, '1.3.0-3');
});

test('an "update" that is older under a newer name is refused, and nothing changes', only, async (t) => {
  const { root, net, d } = await place(t);
  await setUp(d);
  net.files['/releases/latest'] = latest('1.3.0-9');
  net.files[at('1.3.0-9')] = { bytes: await release({ version: '1.2.18', height: 1499, verusd: fake('1.2.18') }) };
  await assert.rejects(findUpdate(d), { code: 'NODE_OLD_RELEASE' });
  net.files[at('1.3.0-9')] = { bytes: await release({ version: '1.2.18', height: 1700, verusd: fake('1.2.18') }) };
  await assert.rejects(findUpdate(d), { code: 'NODE_OLD_RELEASE' });
  assert.deepEqual(fs.readdirSync(path.join(root, 'bin')), ['v1.3.0-3']);
});

test('in the running dispatcher: it looks by itself, and says once that one waits', only, async (t) => {
  const { net, d } = await place(t);
  await setUp(d);
  net.files['/releases/latest'] = latest('1.3.0-4');
  net.files[at('1.3.0-4')] = { bytes: await release({ version: '1.3.0-4', height: 1600, verusd: fake('1.3.0-4') }) };
  const said = [];
  const end = watchUpdates({ ...d, say: (l) => said.push(l) }, { firstMs: 1, everyMs: 20 });
  for (let i = 0; i < 100 && !said.length; i += 1) await new Promise((r) => { setTimeout(r, 30); });
  await new Promise((r) => { setTimeout(r, 200); });
  end();
  assert.equal(said.length, 1);
  assert.match(said[0], /v1\.3\.0-4 .*node update/);
});

test('what it costs is said for each network', () => {
  assert.match(costs('verustest', 'systemd').join('\n'), /16 GB for good, 24 GB/);
  assert.match(costs('verus', 'process').join('\n'), /50 GB for good, 52 GB/);
  assert.match(costs('verus', 'process').join('\n'), /comes back with the dispatcher/);
});
