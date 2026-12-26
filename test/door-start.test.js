'use strict';
/** `start` without Docker: for sovagents that only buy it starts, and takes no hires. One that sells is refused, as before. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { onlyBuys } = require('../src/buys-only');
const { createCliScene } = require('./helpers/sealed-cli-scene');

/** `start` in the scene's home, until it says `until` or ends: what it printed, and its exit code or null. */
function start(t, x, until, args = []) {
  const { NODE_ENV: _, ...env } = process.env;
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'src', 'cli.js'), 'start', ...args], {
    env: { ...env, HOME: x.home, J41_API_URL: x.url, J41_CHAIN_RPC_URL: `${x.url}/chain`, J41_ALLOW_INSECURE: '1', J41_KEYS_PASSPHRASE: 'a passphrase for a test', J41_CONTROL_API_PORT: '0' },
  });
  t.after(() => child.kill('SIGKILL'));
  return new Promise((resolve) => {
    let said = '';
    const late = setTimeout(() => child.kill('SIGKILL'), 60_000);
    const hear = (c) => { said += c; if (until && said.includes(until)) { clearTimeout(late); child.kill('SIGKILL'); resolve({ said, code: null }); } };
    child.stdout.on('data', hear);
    child.stderr.on('data', hear);
    child.on('close', (code) => { clearTimeout(late); resolve({ said, code }); });
  });
}

test('without Docker: one that sells nothing starts to buy only, one with a listing is refused', async (t) => {
  const x = await createCliScene(t);
  fs.writeFileSync(path.join(x.dir, 'config.json'), JSON.stringify({ runtime: 'local' }));
  let listings = [];
  x.front = ({ at }) => {
    if (at.startsWith('GET /v1/services/agent/')) return listings === null ? { status: 503, code: 'DOWN' } : { data: listings };
    return undefined;
  };
  for (const no of [[{ id: 's1', name: 'translate' }], null]) {
    listings = no;
    const { said, code } = await start(t, x);
    assert.match(said, /Refusing to start: runtime is "local"/);
    assert.equal(code, 1);
  }
  listings = [];
  const { said } = await start(t, x, 'Starting job listener');
  assert.match(said, /starts to buy only, without Docker\. It takes no hires\./);
  assert.doesNotMatch(said, /Refusing|SECURITY CHECK|Security Setup|fleet is live/, said);
  assert.match(said, /Programs can buy through this dispatcher now/, said);
});

test('what counts as selling, and what isn\'t known counts too', async () => {
  const base = { agents: ['a', 'b'], configOf: () => ({}), listedOf: () => [], factsOf: (id) => ({ iAddress: `i${id}` }), listingsAt: async () => [], hasHires: () => false };
  const is = (more) => onlyBuys({ ...base, ...more });
  assert.equal(await is({}), true);
  assert.equal(await is({ factsOf: () => ({}), listingsAt: async () => assert.fail('asked') }), true, 'never registered');
  for (const [more, why] of [
    [{ hasHires: () => true }, 'a hire that isn\'t over'], [{ configOf: (id) => (id === 'b' ? { rental: true } : {}) }, 'a rental'], [{ configOf: () => ({ kind: 'data' }) }, 'data'],
    [{ listedOf: (id) => (id === 'b' ? [{ name: 'x' }] : []) }, 'a listing known here'], [{ listingsAt: async (who) => (who === 'ib' ? [{}] : []) }, 'a listing at Junction41'],
    [{ listingsAt: async () => { throw new Error('away'); } }, 'Junction41 is away'], [{ hasHires: () => { throw new Error('torn'); } }, 'a file that can\'t be read'],
  ]) assert.equal(await is(more), false, why);
});

test('a dispatcher that only buys takes no hire, whoever asks', () => {
  const cli = require('../src/cli.js');
  return cli.modelAllowsAccept({ buysOnly: true, capabilities: new Map() }, { id: 'one', kind: 'agent' }, 'job-1').then((is) => assert.equal(is, false));
});
