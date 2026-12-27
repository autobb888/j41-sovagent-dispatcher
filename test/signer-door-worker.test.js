'use strict';
/**
 * A worker container is started with the sovagent's key handle: the channel signs with it, the executors and the lookup of
 * the job sign in with it, and nothing that goes to the container has the key. Docker and the SDK's agent are stand-ins.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'door-worker-'));
Object.assign(process.env, { HOME, NODE_ENV: 'test', PATH: HOME, TMPDIR: HOME }); // no docker command to be found
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const PAIR = require('../src/keygen').generateKeypair('verustest');
const JOB = { id: '7d0f5c1e-1111-4222-8333-444455556666', jobHash: 'ab'.repeat(32), buyerVerusId: 'buyer@', amount: 5, currency: 'VRSCTEST', status: 'in_progress', description: 'x', payment: { verified: true } };

const [containers, channels, signedIn, networks] = [[], [], [], []];
const load = Module._load;
Module._load = function standIn(name, ...rest) {
  if (name === 'dockerode') return class { async createContainer(o) { containers.push(o); throw new Error('far enough'); } };
  const real = load.call(this, name, ...rest);
  if (/sovagent-sdk\/dist\/(?:index|agent)\.js$/.test(name)) {
    return new Proxy(real, { get: (t, k) => (k !== 'J41Agent' ? t[k] : class { constructor(o) { signedIn.push(o); this.client = { getJob: async () => JOB }; } async authenticate() {} stop() {} }) });
  }
  if (/sign-channel-host\.js$/.test(name)) return { ...real, SignChannelHost: class extends real.SignChannelHost { constructor(o) { super(o); channels.push(o); } } };
  for (const [file, make] of [['access-contract-keycheck', 'createKeyChecker'], ['access-contract-seller', 'createSellerEngine']]) {
    if (name.endsWith(file)) return { ...real, [make]: (o) => { networks.push([make, o.network]); return real[make](o); } };
  }
  return real;
};
test.after(() => { Module._load = load; });

test('a worker gets a channel that signs with the handle, and never the key', async (t) => {
  const dir = path.join(HOME, '.j41', 'dispatcher', 'agents', 'agent-1');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({ ...PAIR, network: 'verustest', identity: 'mine@', iAddress: 'i-mine' }), { mode: 0o600 });
  fs.writeFileSync(path.join(dir, 'SOUL.md'), 'x');
  const said = [];
  for (const how of ['log', 'warn', 'error']) t.mock.method(console, how, (...a) => said.push(a.join(' ')));
  process.env.J41_FORCE_BRIDGE = '1'; // else docker is asked for its network, and there is none here
  const cli = require('../src/cli.js');
  const agentInfo = { id: 'agent-1', identity: 'mine@', iAddress: 'i-mine', address: PAIR.address };
  const state = {
    hireChecks: require('./helpers/signed-hire').AS_SIGNED, paymentLook: require('./helpers/signed-hire').AS_PAID, agents: [agentInfo], available: [], active: new Map(), seen: new Map(), retries: new Map(), agentSessions: new Map(), _lastSentStatus: new Map(), _agentErrors: new Map(),
    _testAgentSession: { client: { getJob: async () => JOB } },
  };
  await cli.startJob(state, JOB, agentInfo).catch((e) => said.push(e.message));

  assert.equal(channels.length, 1, said.join('\n'));
  const { key, jobId, getJob, executors } = channels[0];
  assert.deepEqual([key.id, key.address, key.network, jobId, Object.keys(executors)], ['agent-1', PAIR.address, 'verustest', JOB.id, ['jobCompletionUpdate']]);
  assert.equal(await getJob(), JOB);
  await assert.rejects(executors.jobCompletionUpdate({ jobRecord: { jobHash: JOB.jobHash } }, { key, jobId, getJob }), /getJobWitness/); // signed in, and this stand-in goes no further
  assert.ok(signedIn.length >= 2);
  for (const o of signedIn) assert.deepEqual([o.keyHolder === key, 'wif' in o, o.identityName, o.iAddress], [true, false, 'mine@', 'i-mine']);
  assert.equal(containers.length, 1, said.join('\n'));
  assert.ok(containers[0].Env.includes('J41_IADDRESS=i-mine') && containers[0].Env.includes('J41_SIGNING_BROKER=1'));
  assert.equal([JSON.stringify([containers, channels]), ...said].join('\n').includes(PAIR.wif), false);

  // Without a key there is no channel and no container.
  fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({ address: PAIR.address, network: 'verustest', identity: 'mine@', iAddress: 'i-mine' }));
  await cli.startJob(state, { ...JOB, id: '7d0f5c1e-1111-4222-8333-444455557777' }, agentInfo).catch((e) => said.push(e.message));
  assert.deepEqual([channels.length, containers.length], [1, 1]);
  assert.match(said.join('\n'), /agent-1 has no key/);
});

test('a contract runtime checks signatures on the network of its key', () => {
  const { createContractRuntime } = require('../src/access-contract-runtime');
  for (const network of ['verus', 'verustest']) {
    networks.length = 0;
    const rt = createContractRuntime({ iAddress: 'iPn5RFgDZ1QJ6dPPGe1nJRa8bbJUTHhKkk', address: PAIR.address, key: require('./helpers/key-of').keyOf({ ...PAIR, network }), agentDir: fs.mkdtempSync(path.join(HOME, 'rt-')), keystore: { isUnlocked: () => false }, client: {}, setIntervalFn: () => 0, setTimeoutFn: () => 0 });
    rt.stop();
    assert.deepEqual(networks.sort(), [['createKeyChecker', network], ['createSellerEngine', network]]);
  }
});
