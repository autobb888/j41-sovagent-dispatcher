'use strict';
/** The real `start` of the dispatcher beside a node that was set up and is off: it is started, and it lives on when the dispatcher ends. */
process.env.NODE_ENV = 'test';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createNode } = require('../src/node');
const { createConnection } = require('../src/node/connection');
const s = require('../src/node/settings');
const { fake } = require('./helpers/node-fake');
const { createCliScene } = require('./helpers/sealed-cli-scene');

const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

test('the running dispatcher starts its node, which lives on without it; one that was stopped stays off', { skip: process.platform === 'win32' }, async (t) => {
  const x = await createCliScene(t);
  fs.writeFileSync(path.join(x.dir, 'config.json'), JSON.stringify({ runtime: 'local' }));
  x.front = ({ at }) => (at.startsWith('GET /v1/services/agent/') ? { data: [] } : undefined);
  const root = path.join(x.dir, 'verus', 'verustest');
  fs.mkdirSync(path.join(root, 'bin', 'v1.3.0-3'), { recursive: true });
  fs.mkdirSync(s.dataDir(root), { recursive: true });
  fs.writeFileSync(path.join(root, 'bin', 'v1.3.0-3', 'verusd'), fake('1.3.0-3'), { mode: 0o700 });
  s.writeNote(root, { network: 'verustest', service: 'process', version: 'v1.3.0-3', isSetUp: true, isWanted: true, port: await s.freePort(root, null) });
  const node = createNode({ root, network: 'verustest', junction41: async () => null, ask: null, say: () => {} });
  t.after(() => node.stop().catch(() => {}));
  const answers = () => createConnection({ root, network: 'verustest' })('getinfo').then(() => true, () => false);

  const { NODE_ENV: _, ...env } = process.env;
  /** `start`, until `is` comes true; then the dispatcher is killed. */
  const start = async (is) => {
    const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'cli.js'), 'start'], {
      env: { ...env, HOME: x.home, J41_API_URL: x.url, J41_CHAIN_RPC_URL: `${x.url}/chain`, J41_ALLOW_INSECURE: '1', J41_KEYS_PASSPHRASE: 'a passphrase for a test', J41_CONTROL_API_PORT: '0' },
    });
    let said = '';
    child.stdout.on('data', (c) => { said += c; });
    child.stderr.on('data', (c) => { said += c; });
    const over = new Promise((r) => { child.on('close', r); });
    try {
      for (const end = Date.now() + 40_000; !(await is(said));) {
        assert.ok(Date.now() < end && child.exitCode === null, said);
        await wait(100);
      }
    } finally { child.kill('SIGKILL'); await over; }
    return said;
  };
  await start(answers);
  assert.equal(await answers(), true, 'it runs on when the dispatcher is gone');

  await node.stop();
  const said = await start((so) => so.includes('[Node]'));
  assert.match(said, /\[Node\] The node is stopped\. j41-dispatcher node start/);
  assert.equal(await answers(), false);
});
