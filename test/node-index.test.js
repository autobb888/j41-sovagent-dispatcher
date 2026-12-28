'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createNode } = require('../src/node');
const s = require('../src/node/settings');
const { daemon } = require('./helpers/node-daemon');

const HASH = 'a'.repeat(64);
const info = (more) => ({ name: 'VRSCTEST', testnet: true, chainid: 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq', blocks: 5000, longestchain: 5000, connections: 8, tiptime: Math.floor(Date.now() / 1000) - 60, errors: '', VRSCversion: '1.3.0-3', ...more });

/** A node that is set up, with a daemon of the test that answers in its place. */
async function place(t, o = {}) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'node-idx-'));
  const on = { getinfo: info(), getblockhash: () => HASH, getidentity: (id) => ({ identity: { name: id } }) };
  const first = await daemon({ password: 'x', on });
  s.writeConf(root, 'verustest', first.port);
  await first.close();
  const is = await daemon({ password: s.readLogin(root, 'verustest').password, on, port: first.port });
  s.writeNote(root, { version: 'v1.3.0-3', height: 4371979, port: first.port, isWanted: true, isSetUp: true });
  const service = { isActive: true, hasGivenUp: false, calls: [], async is() { return { isActive: this.isActive, hasGivenUp: this.hasGivenUp }; }, async start(x) { this.calls.push(['start', x]); this.isActive = true; }, async stop() { this.calls.push(['stop']); this.isActive = false; } };
  const clock = { at: Date.now() };
  const asked = { junction41: 0 };
  const node = createNode({
    root, network: 'verustest', service, now: () => clock.at, runningArgs: () => s.argsOf(root, 'verustest'), freeBytes: () => 100e9,
    junction41: async () => { asked.junction41 += 1; return { blockHeight: 5001, settledBlock: { height: 4991, hash: HASH } }; }, ask: null, ...o,
  });
  t.after(async () => { await is.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, on, is, service, clock, asked, node };
}

test('state answers at once: not set up, not looked at yet, ready', async (t) => {
  const { node, root } = await place(t);
  assert.equal(node.state().code, 'NODE_NOT_LOOKED');
  assert.equal(node.state().isReady, false);
  await node.look();
  assert.deepEqual([node.state().code, node.state().isReady], ['NODE_READY', true]);
  fs.rmSync(path.join(root, 'node.json'));
  assert.deepEqual([node.state().code, node.state().isSetUp], ['NODE_NOT_SET_UP', false]);
});

test('an old look counts for nothing', async (t) => {
  const { node, clock } = await place(t);
  await node.look();
  clock.at += 3 * 60_000;
  assert.deepEqual([node.state().code, node.state().isReady], ['NODE_NOT_LOOKED', false]);
});

test('a folder that was copied isn\'t used: two dispatchers never share a node', async (t) => {
  const { node, root } = await place(t);
  fs.writeFileSync(path.join(root, 'node.json'), JSON.stringify({ ...s.readNote(root), folder: '/elsewhere' }));
  await node.look();
  assert.equal(node.state().code, 'NODE_MOVED');
  await assert.rejects(node.call('getinfo'), { code: 'NODE_MOVED' });
  await assert.rejects(node.start(), { code: 'NODE_MOVED' });
});

test('call: only what is on the list, and only while the node is on the right chain', async (t) => {
  const { node, on, is, clock } = await place(t);
  assert.deepEqual(await node.call('getidentity', ['x@']), { identity: { name: 'x@' } }, 'it looks by itself the first time');
  for (const m of ['dumpprivkey', 'stop', 'sendtoaddress', 'z_exportwallet', 'toString', '__proto__', undefined]) await assert.rejects(node.call(m), { code: 'NODE_METHOD' }, String(m));
  assert.ok(!is.asked.some(([m]) => m === 'dumpprivkey' || m === 'stop'));
  on.getinfo = info({ name: 'VRSC', testnet: false });
  clock.at += 3 * 60_000;
  await assert.rejects(node.call('getidentity', ['x@']), { code: 'NODE_WRONG_CHAIN', wasSent: false });
});

test('a method that moves money needs a node that is ready; one for texts only one that is up', async (t) => {
  const { node, on } = await place(t, { methods: { getidentity: 'up', sendcurrency: 'ready' } });
  on.sendcurrency = 'opid';
  assert.equal(await node.call('sendcurrency', []), 'opid');
  on.getinfo = info({ tiptime: 1 });
  await node.look();
  await assert.rejects(node.call('sendcurrency', []), { code: 'NODE_SYNCING', wasSent: false });
  await node.call('getidentity', ['x@']);
});

test('another branch: seen, kept when nobody can be asked any more, and gone when it is right again', async (t) => {
  let answer = async () => ({ blockHeight: 5001, settledBlock: { height: 4991, hash: 'b'.repeat(64) } });
  const { node, clock } = await place(t, { junction41: () => answer() });
  await node.look();
  assert.equal(node.state().code, 'NODE_OTHER_BRANCH');
  answer = async () => { throw new Error('away'); };
  clock.at += 60_000;
  await node.look();
  assert.equal(node.state().code, 'NODE_OTHER_BRANCH');
  answer = async () => ({ blockHeight: 5001, settledBlock: { height: 4991, hash: HASH } });
  clock.at += 2 * 60_000;
  await node.look();
  assert.equal(node.state().code, 'NODE_READY');
});

test('Junction41 is asked every five minutes while all is well, and a good comparison lasts an hour without it', async (t) => {
  let isAway = false;
  const p = await place(t);
  const { node, clock, asked, on } = p;
  await node.look(); await node.look();
  assert.equal(asked.junction41, 1);
  clock.at += 4 * 60_000; await node.look();
  assert.equal(asked.junction41, 1);
  clock.at += 61_000; await node.look();
  assert.equal(asked.junction41, 2);
  const q = await place(t, { junction41: async () => { if (isAway) throw new Error('away'); return { blockHeight: 5001, settledBlock: { height: 4991, hash: HASH } }; } });
  await q.node.look();
  isAway = true;
  q.clock.at += 59 * 60_000; q.on.getinfo = info({ tiptime: q.clock.at / 1000 - 5 }); await q.node.look();
  assert.equal(q.node.state().code, 'NODE_READY');
  q.clock.at += 2 * 60_000; q.on.getinfo = info({ tiptime: q.clock.at / 1000 - 5 }); await q.node.look();
  assert.equal(q.node.state().code, 'NODE_UNCOMPARED');
  assert.ok(on);
});

test('settings that are read back and aren\'t there: nothing is signed', async (t) => {
  const root = [];
  const { node } = await place(t, { runningArgs: () => root });
  await node.look();
  assert.equal(node.state().code, 'NODE_SETTINGS');
  root.push(null);
});

test('start: settings written, a free port, the service; stop: it is noted that somebody wanted that', async (t) => {
  const { node, root, service, is } = await place(t);
  service.isActive = false;
  await is.close();
  fs.appendFileSync(s.confOf(root, 'verustest'), 'walletbroadcast=1\n');
  const { password } = s.readLogin(root, 'verustest');
  await node.start();
  const [, o] = service.calls[0];
  assert.equal(o.file, path.join(root, 'bin', 'v1.3.0-3', process.platform === 'win32' ? 'verusd.exe' : 'verusd'));
  assert.ok(o.args.includes('-walletbroadcast=0'));
  assert.doesNotMatch(fs.readFileSync(s.confOf(root, 'verustest'), 'utf8'), /broadcast/);
  assert.equal(s.readLogin(root, 'verustest').password, password);
  await node.stop();
  assert.deepEqual([service.calls.at(-1)[0], s.readNote(root).isWanted], ['stop', false]);
  await node.look();
  assert.equal(node.state().code, 'NODE_STOPPED');
});

test('start while it runs changes nothing, and its port isn\'t taken for somebody else\'s', async (t) => {
  const { node, root, service } = await place(t);
  const { port } = s.readNote(root);
  await node.start();
  assert.deepEqual(service.calls, []);
  assert.equal(s.readNote(root).port, port);
});

test('start with the port taken by another program: the next one', async (t) => {
  const { node, root, service } = await place(t); // the daemon of the test has the port, and the service says that ours is off
  service.isActive = false;
  const { port } = s.readNote(root);
  await node.start();
  assert.notEqual(s.readNote(root).port, port);
  assert.equal(s.readLogin(root, 'verustest').port, s.readNote(root).port);
});

test('watch: it looks again and again, says what changed once, and ends', async (t) => {
  const lines = [];
  const { node, on } = await place(t, { say: (l) => lines.push(l), lookMs: 20 });
  const end = node.watch();
  const until = async (n) => { for (let i = 0; i < 200 && lines.length < n; i += 1) await new Promise((r) => { setTimeout(r, 10); }); };
  await until(1);
  on.getinfo = info({ connections: 0 });
  await until(2);
  end();
  assert.equal(lines.length, 2);
  assert.match(lines[0], /is ready/);
  assert.match(lines[1], /no other node/);
});
