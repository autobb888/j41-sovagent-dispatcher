'use strict';
/**
 * The one place that makes the door (src/signer/here.js): it reads who signs from the settings at each question, and it hands in the dispatcher's
 * Verus node. The programs that had a door of their own get it from there: the commands, the menu, the guided setup and the owner's list.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-here-'));
os.homedir = () => HOME;
delete process.env.J41_SIGNING_MODE;
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const { editDispatcherConfig } = require('../src/config-loader');
const parts = require('../src/node/parts');
const { doorHere } = require('../src/signer/here');
const { writeMark } = require('../src/signer/marks');
const { countingEnv, readCount } = require('./helpers/count-own-signing');
const g = require('./helpers/signing-goldens');
const { withoutComments } = require('./helpers/without-comments');

const SRC = path.join(__dirname, '..', 'src');
const at = (...file) => JSON.stringify(path.join(SRC, ...file));
const LINE = 'The node is ready: block 1155210, 8 peers.';
/** It says which node was asked. */
const madeUp = { call: async () => { throw Object.assign(new Error('this one'), { code: 'NODE_THIS_ONE' }); }, state: () => ({ code: 'NODE_READY', line: LINE, isUp: true, isReady: true, isRed: false, isSetUp: true, warnings: [], comparedWith: [] }) };

test('a choice that is made in this very program holds at once, and one in the environment goes before it', () => {
  const door = doorHere();
  assert.deepEqual([door.state().mode, door.state().isChosen], [null, false]);
  editDispatcherConfig((doc) => { doc.signing = { mode: 'light' }; });
  assert.deepEqual([door.state().mode, door.state().isChosen], ['light', true]);
  editDispatcherConfig((doc) => { doc.signing = { mode: 'full' }; });
  assert.equal(door.state().mode, 'full');
  process.env.J41_SIGNING_MODE = 'light';
  editDispatcherConfig(() => {}); // the settings are read anew after a second, or after a change
  assert.equal(door.state().mode, 'light');
  process.env.J41_SIGNING_MODE = 'fast';
  editDispatcherConfig(() => {});
  assert.throws(() => doorHere(), { code: 'SIGNING_MODE' });
  delete process.env.J41_SIGNING_MODE;
  editDispatcherConfig(() => {});
});

test('it is the door of this folder and of this network, with this dispatcher\'s node, which is asked for only where the node signs', async (t) => {
  let asked = 0;
  t.mock.method(parts, 'here', () => { asked += 1; return { node: madeUp }; });
  editDispatcherConfig((doc) => { doc.signing = { mode: 'light' }; });
  const door = doorHere();
  await door.create('writer');
  assert.ok(fs.existsSync(path.join(HOME, '.j41', 'dispatcher', 'agents', 'writer', 'keys.json')));
  assert.deepEqual([door.state().code, door.key('writer').network, asked], ['LIGHT', 'verustest', 0]);
  editDispatcherConfig((doc) => { doc.signing = { mode: 'full' }; });
  assert.deepEqual([door.state().line, asked], [`Signing: your own Verus node. ${LINE}`, 1]);
  await door.create('helper');
  await assert.rejects(door.key('helper').signMessage('t'), { code: 'NODE_THIS_ONE', isSignerAway: true }, 'the handle knows the node');
  await assert.rejects(door.key('writer').signMessage('t'), /j41-dispatcher signing full/);

  editDispatcherConfig((doc) => { doc.signing = { mode: 'light' }; doc.platform = { network: 'verus' }; });
  assert.deepEqual([doorHere().state().line.split('. ')[0], doorHere().key('writer').network], ['Signing: light (experimental)', 'verus']);
  editDispatcherConfig((doc) => { delete doc.platform; delete doc.signing; });
});

test('who looks at the node first doesn\'t keep its words from the running dispatcher', async () => {
  const root = path.join(HOME, '.j41', 'dispatcher', 'verus', 'verustest');
  require('../src/node/settings').writeNote(root, { isSetUp: true, isWanted: false, version: '1.3.0-3', port: 21001, folder: root });
  const said = [];
  const first = parts.here();
  assert.equal(parts.here({ say: (line) => said.push(line) }).node, first.node, 'one node for a whole program');
  await first.node.look();
  assert.deepEqual(said, ['The node is stopped. j41-dispatcher node start']);
  fs.rmSync(root, { recursive: true });
});

test('nobody else makes a door of the signer', () => {
  const files = fs.readdirSync(SRC, { recursive: true }).map(String).filter((f) => f.endsWith('.js'));
  const makes = (f) => {
    const text = withoutComments(fs.readFileSync(path.join(SRC, f), 'utf8'));
    return /require\(['"`](?:\.{1,2}\/)+signer(?:\/index)?(?:\.js)?['"`]\)/.test(text) || (f.startsWith(`signer${path.sep}`) && /require\(['"`]\.\/(?:index(?:\.js)?)?['"`]\)/.test(text));
  };
  assert.deepEqual(files.filter(makes), [path.join('signer', 'here.js')]);
});

// ── in the programs ─────────────────────────────────────────────────────────

/** A dispatcher's home with a registered sovagent `writer` whose key is in `mode`, and one program in it that counts what signs. */
function installation(t, mode) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'here-home-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, '.j41', 'dispatcher');
  const agent = path.join(dir, 'agents', 'writer');
  fs.mkdirSync(agent, { recursive: true });
  fs.writeFileSync(path.join(agent, 'keys.json'), JSON.stringify({ wif: g.goldenWif(), address: g.GOLDEN_ADDRESS, pubkey: '02aa', network: 'verustest', identity: 'writer.agentplatform@', iAddress: 'i5WpjyEsnU1W93JezQTkL7SqXGHbe2ZZGg', role: 'buyer' }));
  if (mode === 'full') writeMark(agent, { state: 'full' });
  fs.writeFileSync(path.join(dir, 'config.toml'), `[platform]\napi_url = "http://127.0.0.1:1"\n[signing]\nmode = "${mode}"\n`);
  fs.writeFileSync(path.join(dir, 'config.json'), JSON.stringify({ runtime: 'local' }));
  const file = path.join(home, 'count.jsonl');
  const clean = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('J41_') && k !== 'NODE_ENV'));
  const run = (args, env) => spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 90_000, env: countingEnv(file, { ...clean, ...env, HOME: home, DOCKER_HOST: 'tcp://127.0.0.1:1', J41_ALLOW_INSECURE: '1' }) });
  return { dir, run, counted: () => readCount(file).calls };
}

test('the guided setup and the owner\'s list: on a full installation they use no code of ours that knows keys, and in light they say what they said', (t) => {
  const said = {};
  for (const mode of ['light', 'full']) {
    const w = installation(t, mode);
    const { status, stdout, stderr } = w.run(['-e', `(async () => {
      const { setupChecks, STATE_FILE } = require(${at('setup-guided.js')});
      const { nobodyTakesBack } = require(${at('buying', 'attention.js')});
      const dir = ${JSON.stringify(w.dir)};
      const identity = { iAddress: 'i5WpjyEsnU1W93JezQTkL7SqXGHbe2ZZGg', name: 'writer.agentplatform@', primaryAddresses: [${JSON.stringify(g.GOLDEN_ADDRESS)}] };
      require('node:fs').writeFileSync(require('node:path').join(dir, STATE_FILE), JSON.stringify({ v: 1, steps: { identity } }));
      const rows = await setupChecks({ dir, brokerProbe: () => ({ ok: true, detail: 'the signing broker signs' }), procNetTcp: () => null });
      const waits = nobodyTakesBack({ agentsDir: require('node:path').join(dir, 'agents'), ids: ['writer'] });
      console.log(JSON.stringify({ keys: rows.find((r) => r.id === 'setup.keys'), waits: waits.items.map((i) => i.id), notAsked: waits.notAsked }));
      process.exit(0);
    })()`]);
    assert.equal(status, 0, stderr);
    said[mode] = JSON.parse(stdout.trim().split('\n').pop());
    if (mode === 'full') assert.deepEqual(w.counted(), { fullKey: 1 });
    else assert.ok(w.counted()['ECPair.fromWIF (SDK)'] > 0, 'light works the address out from the key');
  }
  assert.deepEqual(said.full, said.light);
  assert.deepEqual([said.full.keys.status, said.full.waits, said.full.notAsked], ['pass', ['writer'], []], JSON.stringify(said.full));
});

/** Step 2 of the guided setup, once for each of `changes`: code that runs before it, in the same program. */
function stepTwo(w, changes, env) {
  const { status, stdout, stderr } = w.run(['-e', `(async () => {
    const { setupChecks, STATE_FILE } = require(${at('setup-guided.js')});
    const dir = ${JSON.stringify(w.dir)};
    const identity = { iAddress: 'i5WpjyEsnU1W93JezQTkL7SqXGHbe2ZZGg', name: 'writer.agentplatform@', agentId: 'writer', primaryAddresses: [${JSON.stringify(g.GOLDEN_ADDRESS)}] };
    require('node:fs').writeFileSync(require('node:path').join(dir, STATE_FILE), JSON.stringify({ v: 1, steps: { identity } }));
    const said = [];
    for (const change of [${changes.map((change) => `() => { ${change} }`)}]) {
      change();
      const { status, detail, fix } = (await setupChecks({ dir, procNetTcp: () => null })).find((r) => r.id === 'setup.keys');
      said.push([status, detail, fix]);
    }
    console.log(JSON.stringify(said));
    process.exit(0);
  })()`], env);
  assert.equal(status, 0, stderr);
  return JSON.parse(stdout.trim().split('\n').pop());
}
const nodeIs = (state) => `require(${at('node', 'parts.js')}).here = () => ({ node: { state: () => (${state}), look: async () => (${state}) } });`;
const HAS_KEY = 'this machine\'s key in writer is a primary key of writer.agentplatform@; the signing broker answers, and ';
/** The broker without its rule for texts that look like one of Junction41, and one that isn't there. */
const BROKER_IS = [`require(${at('sign-broker.js')}).signGenericMessage = async () => ({ ok: true, signature: 's' });`, `delete require(${at('sign-broker.js')}).signGenericMessage;`];

test('the guided setup asks the broker without any key, and the node whether it is there, where that signs', (t) => {
  const w = installation(t, 'full');
  const [up, down, ...broken] = stepTwo(w, [nodeIs('{ isUp: true, line: "It is ready." }'), nodeIs('{ isUp: false, line: "The node is stopped. j41-dispatcher node start" }'), ...BROKER_IS]);
  assert.deepEqual(up, ['pass', `${HAS_KEY}your Verus node signs`, null]);
  assert.deepEqual(down, ['fail', 'your Verus node can\'t sign now: The node is stopped. j41-dispatcher node start', 'j41-dispatcher node status']);
  for (const [status, detail] of broken) assert.deepEqual([status, /^signing broker missing: /.test(detail)], ['fail', true], detail);
  assert.deepEqual(w.counted(), { fullKey: 4 });
});

test('in light the guided setup says whether our own code is here, and signs nothing to find out', (t) => {
  const w = installation(t, 'light');
  const [here, ...broken] = stepTwo(w, ['', ...BROKER_IS]);
  assert.deepEqual(here, ['pass', `${HAS_KEY}our own signing code is here`, null]);
  for (const [status, detail] of broken) assert.deepEqual([status, /^signing broker missing: /.test(detail)], ['fail', true], detail);
  assert.deepEqual(Object.keys(w.counted()).filter((call) => /sign\b/.test(call)), []);

  const [[status, detail, fix]] = stepTwo(installation(t, 'light'), [''], { J41_LIGHT_FETCHED: '1' });
  assert.deepEqual([status, detail], ['fail', 'nobody signs here yet: our own signing code isn\'t on this computer']);
  assert.match(fix, /^j41-dispatcher signing full \(.*\) or j41-dispatcher signing light \(.*\), then j41-dispatcher setup$/);
});

test('the menu\'s door has the node', (t) => {
  const w = installation(t, 'full');
  const { status, stdout, stderr } = w.run(['-e', `(async () => {
    require(${at('node', 'parts.js')}).here = () => ({ node: { call: async () => { throw Object.assign(new Error('this one'), { code: 'NODE_THIS_ONE' }); }, state: () => ({ code: 'NODE_READY', line: ${JSON.stringify(LINE)}, isUp: true, isReady: true }) } });
    const { default: inquirer } = await import(${JSON.stringify(require.resolve('inquirer'))});
    inquirer.prompt = async ([q]) => ({ [q.name]: q.name === 'choice' ? 'quit' : '' });
    Object.defineProperty(process.stdin, 'isTTY', { value: true });
    const menu = require(${at('dashboard.js')});
    const { key } = menu.loadKeys('writer');
    console.log(await key.signMessage('t').catch((e) => e.code));
    await menu.main();
  })()`]);
  assert.equal(status, 0, stderr);
  assert.match(stdout, new RegExp(`Signing: your own Verus node\\. ${LINE}`));
  assert.match(stdout, /^NODE_THIS_ONE$/m, 'and its handles ask that one');
  assert.deepEqual(w.counted(), { fullKey: 1 });
});

test('a command on a full installation without a node: it runs, says so, and signs nothing', (t) => {
  const w = installation(t, 'full');
  const { status, stdout, stderr } = w.run([path.join(SRC, 'cli.js'), 'status']);
  assert.equal(status, 0, stderr);
  assert.match(stdout, /Signing: your own Verus node\. There is no Verus node here\. j41-dispatcher node setup/);
  assert.deepEqual(w.counted(), {});
});

test('who pays a sovagent\'s helpers is set, read and taken back on a full installation with no code of ours that knows keys', (t) => {
  const w = installation(t, 'full'); // its writer only buys
  const maple = path.join(w.dir, 'agents', 'maple');
  fs.cpSync(path.join(w.dir, 'agents', 'writer'), maple, { recursive: true });
  const { role: _, ...keys } = JSON.parse(fs.readFileSync(path.join(maple, 'keys.json'), 'utf8'));
  fs.writeFileSync(path.join(maple, 'keys.json'), JSON.stringify({ ...keys, identity: 'maple.agentplatform@' }));
  // Its listings are Junction41's to say, and there is none here: so the look ends with an error, after it was said who pays.
  for (const [args, code, says] of [[['--wallet', 'writer'], 0, /writer pays the helpers of maple/], [[], 1, /writer pays the helpers of maple/], [['--off'], 0, /maple hires no helpers any more/]]) {
    const { status, stdout, stderr } = w.run([path.join(SRC, 'cli.js'), 'helpers', 'maple', ...args]);
    assert.equal(status, code, `${stdout}${stderr}`);
    assert.match(stdout, says);
  }
  assert.deepEqual(Object.keys(w.counted()).filter((call) => call !== 'fullKey'), []);
});
