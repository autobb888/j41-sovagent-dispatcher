'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { runDoctor } = require('../src/doctor');
const { collect } = require('../src/lists/attention');
const { progress } = require('../src/node/command');
const { attach, hasNode, nodeNow, partsOf } = require('../src/node/parts');
const s = require('../src/node/settings');

const CLI = path.join(__dirname, '..', 'src', 'cli.js');
function home(t) {
  const dir = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'node-cmd-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { dir, root: path.join(dir, '.j41', 'dispatcher', 'verus', 'verustest') };
}
const cli = (dir, args, input = '') => spawnSync(process.execPath, [CLI, ...args], { env: { ...process.env, HOME: dir, USERPROFILE: dir }, encoding: 'utf8', input, timeout: 60_000 });

test('without a node: every command says so, with a code for programs, and leaves nothing behind', (t) => {
  const { dir, root } = home(t);
  for (const what of ['status', 'update', 'start', 'stop']) {
    const r = cli(dir, ['node', what, '--json']);
    assert.deepEqual([r.status, JSON.parse(r.stdout).code], [1, 'NODE_NOT_SET_UP'], what);
  }
  assert.equal(fs.existsSync(root), false);
  assert.doesNotMatch(cli(dir, ['status']).stdout, /Verus node/);
});

test('setup asks first, and says what it costs; nobody there means no', (t) => {
  const { dir, root } = home(t);
  const r = cli(dir, ['node', 'setup']);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /24 GB free/);
  assert.match(r.stdout, /for this dispatcher alone/);
  assert.match(r.stdout, /every coin in its wallet/);
  assert.match(r.stderr, /nothing was fetched.*--yes/);
  assert.deepEqual(fs.readdirSync(root), [], 'no lock is left');
  assert.equal(cli(dir, ['node', 'setup'], 'n\n').status, 1);
});

test('a second command on the same node waits, and then says that it is busy', async (t) => {
  const { dir, root } = home(t);
  s.writeNote(root, { isWanted: false });
  const letGo = await s.hold(root);
  t.after(letGo);
  const child = spawn(process.execPath, [CLI, 'node', 'stop', '--json'], { env: { ...process.env, HOME: dir, USERPROFILE: dir } });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  assert.equal(await new Promise((r) => { child.on('close', r); }), 1);
  assert.equal(JSON.parse(out).code, 'NODE_BUSY');
});

const partsIn = (dir, config = { platform: { network: 'verustest' } }, o = {}) => partsOf({ dir: path.join(dir, '.j41', 'dispatcher'), network: 'verustest', mainnet: false, loadConfig: () => config, client: () => ({ getChainInfo: async () => null }), ...o });

test('where the node lives, and who is asked about it', (t) => {
  const { dir, root } = home(t);
  const d = partsIn(dir);
  assert.equal(d.root, root);
  assert.equal(typeof d.ask, 'function');
  assert.equal(partsIn(dir, { platform: { network: 'verustest' }, chain: { rpc_url: 'http://elsewhere:5' } }).ask, null, 'an address that isn\'t allowed is no source');
  const main = partsIn(dir, { platform: { network: 'verus' } }, { network: 'verus', mainnet: true });
  assert.ok(main.root.endsWith(path.join('verus', 'verus')));
  assert.equal(main.ask, null);
  assert.equal(typeof main.askVerus, 'function', 'the keys of the releases are asked of a public node then');
  assert.equal(hasNode(d), false);
});

test('attach starts a node that should run and doesn\'t, and none that was stopped or that gave up', async (t) => {
  for (const [code, isWanted, starts] of [['NODE_OFF', true, ['start']], ['NODE_SETTINGS', true, ['stop', 'start']], ['NODE_READY', true, []], ['NODE_GAVE_UP', true, []], ['NODE_STOPPED', false, []]]) {
    const { root } = home(t);
    s.writeNote(root, { isSetUp: true, isWanted, version: 'v1.3.0-3' });
    const did = [];
    const state = () => ({ code });
    const end = attach({ root, say: () => {}, node: { state, look: async () => state(), watch: () => () => did.push('ended'), start: async () => did.push('start'), stop: async () => did.push('stop') } });
    await new Promise((r) => { setTimeout(r, 60); });
    end();
    assert.deepEqual(did, [...starts, 'ended'], code);
  }
});

test('the version before is removed once the new one is ready, also by the running dispatcher', async (t) => {
  const { root } = home(t);
  for (const v of ['v1.3.0-3', 'v1.3.0-4']) fs.mkdirSync(path.join(root, 'bin', v), { recursive: true });
  s.writeNote(root, { isSetUp: true, version: 'v1.3.0-4', previous: 'v1.3.0-3' });
  let after;
  const end = attach({ root, say: () => {}, node: { look: async () => ({ code: 'NODE_READY' }), watch: (f) => { after = f; return () => {}; } } });
  t.after(end);
  after({ isReady: false });
  assert.equal(fs.readdirSync(path.join(root, 'bin')).length, 2);
  after({ isReady: true });
  assert.deepEqual(fs.readdirSync(path.join(root, 'bin')), ['v1.3.0-4']);
});

test('doctor and attention: how the node is, and an update that waits', async (t) => {
  const { dir, root } = home(t);
  s.writeNote(root, { isSetUp: true, version: 'v1.3.0-3', next: { version: 'v1.3.0-4', height: 5 } });
  const look = (more) => ({ code: 'NODE_READY', line: 'The node is ready: block 5.', isReady: true, isUp: true, isRed: false, isSetUp: true, warnings: [], ...more });
  const row = async (state) => {
    const verusNode = await nodeNow({ root, node: { look: async () => state } });
    return (await runDoctor({ homedir: dir, verusNode: { ...verusNode, isPortChecked: true } })).checks.find((c) => c.id === 'verus-node');
  };
  assert.equal((await row(look())).status, 'warn');
  assert.match((await row(look())).detail, /v1\.3\.0-4 is here/);
  s.writeNote(root, { next: null });
  assert.equal((await row(look())).status, 'pass');
  assert.equal((await row(look({ isRed: true, isReady: false }))).status, 'fail');
  assert.equal((await row(look({ isReady: false }))).status, 'warn');
  const unchecked = (await runDoctor({ homedir: dir, verusNode: { ...look(), notes: [], isPortChecked: false } })).checks.find((c) => c.id === 'verus-node');
  assert.match(unchecked.detail, /can't be checked/);
  assert.equal((await runDoctor({ homedir: dir })).checks.some((c) => c.id === 'verus-node'), false);

  const at = { dir: path.join(dir, '.j41', 'dispatcher') };
  const nodes = async (o) => (await collect({ ...at, ...o })).items.filter((i) => i.about === 'node').map((i) => [i.id, i.do]);
  assert.deepEqual(await nodes(), []);
  s.writeNote(root, { next: { version: 'v1.3.0-4', height: 5 } });
  const running = { held: () => [], disputes: async () => ({ items: [], notAsked: [] }), node: () => look({ isRed: true }) };
  assert.deepEqual(await nodes({ running }), [['state', 'j41-dispatcher node status'], ['verustest:update', 'j41-dispatcher node update']]);
});

test('the progress: one line for every tenth where no terminal is', () => {
  const lines = [];
  const p = progress({ write: (l) => lines.push(l) });
  for (let done = 0; done <= 100; done += 1) p('fetch', { done, total: 100 });
  p(null);
  assert.equal(lines.length, 11);
  assert.match(lines[5], /50% fetched/);
});
