'use strict';
/**
 * Every SDK session of the dispatcher is made by src/signer/session.js, with a key handle and never with a key. The stand-in
 * SDK of the harness (test/helpers/sdk-stub.js) refuses a session with a key in the clear, so every scenario checks it too.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { inspect } = require('node:util');
const { newAgent } = require('../src/signer/session');
const { keyOf } = require('./helpers/key-of');
const { runStart } = require('./helpers/dispatcher-harness');
const { scene } = require('./helpers/pay-scene');
const { GOLDEN_ADDRESS, goldenWif } = require('./helpers/signing-goldens');
const { withoutComments } = require('./helpers/without-comments');

const apiUrl = 'https://api.example.com';
const NAMES = { identity: 'mine.agentplatform@', iAddress: 'i-mine' };

test('a session has the handle, its names and its network, and shows no key', (t) => {
  for (const network of ['verus', 'verustest']) {
    const key = keyOf({ wif: goldenWif(network), network, ...NAMES });
    const agent = newAgent(key, { apiUrl });
    t.after(() => agent.stop());
    assert.deepEqual([agent.keyHolder === key, agent.identityName, agent.iAddress, agent.networkType], [true, NAMES.identity, NAMES.iAddress, network]);
    assert.equal(inspect(agent, { depth: 6, showHidden: true }).includes(goldenWif(network)), false);
  }
});

test('a session isn\'t a broker session', () => {
  assert.equal(newAgent(keyOf({ wif: goldenWif() }), { apiUrl }).usesRemoteSigner, false);
});

test('the names that are given go first, also when there is none yet; without a key it is a session that can\'t sign', async () => {
  const key = keyOf({ wif: goldenWif(), ...NAMES });
  const named = newAgent(key, { apiUrl, identityName: 'new.agentplatform@', iAddress: undefined });
  assert.deepEqual([named.identityName, named.iAddress], ['new.agentplatform@', null]);
  await assert.rejects(newAgent(null, { apiUrl, identityName: 'x@' }).authenticate(), /key/i);
});

test('a session without a key runs with the network that it is given, one with a key with the key\'s', () => {
  for (const network of ['verus', 'verustest']) {
    assert.equal(newAgent(null, { apiUrl, network }).networkType, network);
    const other = network === 'verus' ? 'verustest' : 'verus';
    assert.equal(newAgent(keyOf({ wif: goldenWif(other), network: other }), { apiUrl, network }).networkType, other);
  }
});

test('cli.js makes a session without a key on the network that it is set to', () => {
  for (const network of ['verus', 'verustest']) {
    const said = execFileSync(process.execPath, ['--require', path.join(__dirname, 'helpers', 'no-network.js'), '-e',
      `console.log('network ' + require(${JSON.stringify(path.join(__dirname, '..', 'src', 'cli.js'))}).sessionOf({}).networkType); process.exit(0);`],
    { encoding: 'utf8', env: { ...process.env, NODE_ENV: 'test', J41_NETWORK: network } });
    assert.match(said, new RegExp(`^network ${network}$`, 'm'));
  }
});

test('nothing else in src makes a session with a key', () => {
  const src = path.join(__dirname, '..', 'src');
  const made = fs.readdirSync(src, { recursive: true }).filter((f) => f.endsWith('.js'))
    .flatMap((f) => [...withoutComments(fs.readFileSync(path.join(src, f), 'utf8')).matchAll(/new J41Agent\(/g)].map(() => f));
  // In the job image: the worker, twice (one asks the signing broker, one is local mode), and the host's executors, which are given the handle.
  assert.deepEqual(made.sort(), ['broker-executors.js', 'job-agent.js', 'job-agent.js', path.join('signer', 'session.js')]);
});

test('a dispatcher that starts makes its sessions with the handles of its sovagents', async () => {
  const r = await runStart({ agents: ['agent-1', 'agent-2'].map((id, n) => ({ id, identity: `${id}.agentplatform@`, iAddress: `i-${n}`, chainStatus: 'active', platformStatus: 'active' })) });
  try {
    assert.ok(r.sdk.sessions.length >= 2);
    for (const s of r.sdk.sessions) {
      assert.deepEqual([s.keyHolder?.id, s.network, 'wif' in s, 'signer' in s], [s.identityName.split('.')[0], 'verustest', false, false], s.identityName);
    }
    assert.equal(new Set(r.sdk.sessions.map((s) => s.keyHolder.id)).size, 2);
  } finally { await r.teardown?.(); }
});

const fixture = (name) => path.join(__dirname, 'fixtures', name);
for (const args of [['z-address', 'agent-1'], ['shield-proof', 'agent-1', '--amount', '0.1']]) {
  test(`${args[0]} logs in with the key handle`, async (t) => {
    const me = { wif: goldenWif(), address: GOLDEN_ADDRESS };
    const { s, run } = await scene(t, { me });
    const { out, stderr } = await run(args, { env: { NODE_OPTIONS: `--require ${fixture('buyer-kill.js')} --require ${fixture('shielded-wallet.js')}` } });
    assert.ok(s.hits.includes('POST /auth/consent/verify'), `${JSON.stringify(out)}\n${stderr}`);
    if (args[0] === 'shield-proof') assert.equal(out.by, me.address, 'and shields with it');
  });
}
