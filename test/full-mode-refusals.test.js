'use strict';
/**
 * What isn't possible where our own Verus node signs: the real commands say it with a code and exit code 1, before they ask anybody, write or pay
 * anything. In light they do what they always did.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { runStart } = require('./helpers/dispatcher-harness');
const { scene, JOB } = require('./helpers/pay-scene');

const NO_PRIVATE = 'Private payments aren\'t possible with your Verus node yet: it would send one before anybody can check it. They work with light signing: j41-dispatcher signing light';
const NO_LOCAL = 'Without containers a worker reads the key itself, and with your Verus node nobody may. Use containers (j41-dispatcher config --runtime docker), or light signing in a folder for trying things out.';
const LIGHT_KEYS = { env: { NODE_OPTIONS: `--require ${path.join(__dirname, 'fixtures', 'shielded-wallet.js')}`, J41_LIGHTWALLETD: '127.0.0.1:1' } };

/** A folder whose node signs, or whose own code does. */
async function world(t, mode) {
  const w = await scene(t, { looks: true });
  const base = path.join(w.home, '.j41', 'dispatcher');
  fs.writeFileSync(path.join(base, 'config.toml'), `[platform]\nnetwork = "verustest"\n[signing]\nmode = "${mode}"\n`);
  if (mode === 'full') fs.writeFileSync(path.join(base, 'agents', 'agent-1', 'signing.json'), JSON.stringify({ state: 'full', isGiven: true }));
  w.files = () => Object.fromEntries(fs.readdirSync(w.home, { recursive: true, withFileTypes: true }).filter((f) => f.isFile())
    .map((f) => path.join(f.parentPath, f.name)).sort()
    .map((f) => [path.relative(w.home, f), crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')]));
  return w;
}

for (const [name, args] of [['pay-shielded', ['pay-shielded', 'agent-1', JOB]], ['shield-proof', ['shield-proof', 'agent-1', '--amount', '1']]]) {
  test(`${name}, with the node: the code and the sentence, and nothing was asked, written or paid`, async (t) => {
    const w = await world(t, 'full');
    const before = w.files();
    const { status, out } = await w.run(args, LIGHT_KEYS);
    assert.deepEqual([status, out], [1, { ok: false, code: 'NODE_NO_PRIVATE', message: NO_PRIVATE }]);
    const said = await w.run(args, { ...LIGHT_KEYS, typed: '' });
    assert.deepEqual([said.status, said.stderr.includes(NO_PRIVATE)], [1, true], said.stderr);
    assert.deepEqual([w.s.hits, w.s.shielded, w.s.broadcasts, w.files()], [[], [], [], before]);
  });

  test(`${name} in light: as always`, async (t) => {
    const w = await world(t, 'light');
    const { out } = await w.run(args, LIGHT_KEYS);
    assert.equal(out.code, name === 'pay-shielded' ? 'SHIELDED_HIRE_SUBMITTED' : 'NOTHING_PROVED', JSON.stringify(out));
  });
}

test('the address for private money still works with the node: its seed is one of its own', async (t) => {
  const w = await world(t, 'full');
  const { status, stdout, stderr } = await w.run(['z-address', 'agent-1'], { typed: '' });
  assert.deepEqual([status, stdout.trim()], [0, 'Z_ADDRESS_PREVIEW'], stderr);
});

const READY = { code: 'NODE_READY', isReady: true, isUp: true, isRed: false, warnings: [], line: 'The node is ready.' };

/** `start` without containers. `sells`: Junction41 has a listing of it. */
async function started(t, { mode, argv = [], sells = true }) {
  const r = await runStart({
    agents: [{ id: 'agent-1', identity: 'agent1@', iAddress: 'iAgent1', chainStatus: 'active', platformStatus: 'active', files: mode === 'full' ? { 'signing.json': { state: 'full', isGiven: true } } : {} }],
    configLines: ['', '[signing]', `mode = "${mode}"`],
    beforeStart: (home) => fs.writeFileSync(path.join(home, '.j41', 'dispatcher', 'config.json'), JSON.stringify({ runtime: 'local' })),
    node: { state: () => READY, look: async () => READY, watch: () => () => {}, call: async () => { throw new Error('not asked here'); } },
    sdk: { responses: { getAgentServices: () => ({ data: sells ? [{ id: 's-1', name: 'translate' }] : [] }) } },
    argv,
  });
  t.after(() => r.teardown());
  assert.deepEqual([r.startError, r.timedOut], [null, false], r.output.slice(-20).join('\n'));
  return { exits: r.exits, said: r.said().join('\n'), state: r.state, calls: [...new Set(r.sdk.audit.map((a) => a.call))] };
}

test('start without containers, with the node: the sentence, also with --dev-unsafe, before anything is taken or signed', async (t) => {
  for (const argv of [[], ['--dev-unsafe']]) {
    const { exits, said, state, calls } = await started(t, { mode: 'full', argv });
    assert.deepEqual([exits, state, calls], [[1], null, ['client.getAgentServices']], said);
    assert.ok(said.includes(`❌ ${NO_LOCAL}`), said);
    assert.doesNotMatch(said, /start --dev-unsafe/, 'that isn\'t a way out here');
  }
});

test('start without containers: one that only buys needs none, also with the node; and light is as always', async (t) => {
  const buys = await started(t, { mode: 'full', sells: false });
  assert.deepEqual([buys.exits, buys.said.includes(NO_LOCAL)], [[], false], buys.said);
  assert.match((await started(t, { mode: 'light' })).said, /Refusing to start: runtime is "local"/);
  const unsafe = await started(t, { mode: 'light', argv: ['--dev-unsafe'] });
  assert.deepEqual([unsafe.exits, unsafe.said.includes(NO_LOCAL)], [[], false], unsafe.said);
});

test('whatever runs a worker without containers later asks again: who signs may have changed since the start', async (t) => {
  const { insistOn } = require('../src/signer/not-with-node');
  const door = (mode) => ({ state: () => ({ mode }) });
  assert.throws(() => insistOn(door('full'), 'local'), { code: 'NODE_NO_LOCAL', message: NO_LOCAL, exitCode: 1 });
  for (const mode of ['light', null]) assert.doesNotThrow(() => insistOn(door(mode), 'local'));
  const cli = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8');
  assert.match(cli, /async function startJobLocal\([^\n]*\n[^\n]*\n  insistOn\(door, 'local'\);/);
  assert.match(cli, /besideUs\(\{ settings, isAllowed: \(\) => \{ insistOn\(door, 'local'\);/);
});
