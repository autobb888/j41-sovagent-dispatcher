'use strict';
/**
 * What a sovagent says that it can keep (X-J41-Reads): the word for computers and the one for models stand there only while one can be given. Else a buyer would pay for something
 * that nobody could give them.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
process.env.HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-can-take-'));
os.homedir = () => process.env.HOME;
process.env.NODE_ENV = 'test';
process.env.J41_ALLOW_INSECURE = '1';

const assert = require('node:assert/strict');
const http = require('node:http');
const { test } = require('node:test');
const { READS } = require('../src/app-id');
const { registerProvider } = require('../src/providers');
const { getAgentSession, pollForJobs } = require('../src/cli.js');
const { WHY, createCanTake, notNow } = require('../src/sealed-hires/can-take');
const { createModels } = require('../src/sealed-hires/models');
const { createRentals } = require('../src/sealed-hires/rentals');
const { newAgent } = require('../src/signer/session');

test('a word stands there while its kind is sold and can be given, by the last look. Only the first look is waited for', async () => {
  const its = { computer: null, model: null };
  const types = { gpu: ['gpu-rental'], both: ['agent', 'api-endpoint', 'gpu-rental'], writer: ['agent'], new: ['gpu-rental'] };
  const can = createCanTake({ sells: ({ id }) => types[id], trouble: { computer: () => its.computer, model: async () => its.model } });
  assert.deepEqual(can.words('gpu'), [], 'before the first look');
  for (const id of ['gpu', 'both', 'writer']) await can.freshen({ id });
  assert.deepEqual([can.words('gpu'), can.words('both'), can.words('writer')], [['computer-1'], ['computer-1', 'model-1'], []]);
  its.computer = 'RENTAL_PASSWORD_ONLY';
  its.model = new Promise(() => {});
  await can.freshen({ id: 'both' });
  assert.deepEqual(can.words('both'), ['computer-1', 'model-1'], 'the look before counts until this one is done');
  await can.freshen({ id: 'gpu' });
  await new Promise(setImmediate);
  assert.deepEqual(can.words('gpu'), []);
  its.computer = Promise.reject(new Error('broken'));
  await can.freshen({ id: 'new' }).catch(() => assert.fail('it never throws'));
  assert.deepEqual(can.words('new'), []);
});

test('why nobody can order now is one sentence with what to do, said once until it changes', async () => {
  let its = null;
  const lines = [];
  const can = createCanTake({ sells: () => ['api-endpoint'], trouble: { model: () => its }, log: (line) => lines.push(line) });
  const look = async (code) => { its = code; await can.freshen({ id: 'm' }); await new Promise(setImmediate); };
  for (const code of [null, 'MODEL_AWAY', 'MODEL_AWAY', 'MODEL_NO_ADDRESS', null]) await look(code);
  assert.deepEqual(lines, [
    '[Sealed hire] Nobody can order its model from m now. The model behind it doesn\'t answer. Look whether its program runs. Once it answers, orders come again by themselves',
    '[Sealed hire] Nobody can order its model from m now. Buyers call the model at an address of this dispatcher, and it has none on the internet. Give it one: j41-dispatcher tunnel-setup m --help',
    '[Sealed hire] Its model can be ordered from m again',
  ]);
  assert.deepEqual(can.notNow('m'), []);
  await look('MODEL_NOT_SET');
  assert.equal(can.notNow('m').length, 1);
  // Every code that the parts give has a sentence, and names a command that is there.
  const commands = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8');
  for (const [code, [why, todo]] of Object.entries(WHY)) {
    assert.doesNotMatch(notNow('m', 'model', code), /undefined|<sovagent>|[A-Z]{3,}_/, code);
    assert.ok(!why.endsWith('.') && !todo.endsWith('.'), code);
    for (const [, name] of todo.matchAll(/j41-dispatcher ([a-z-]+)/g)) assert.match(commands, new RegExp(`\\.command\\('${name}[ ']`), name);
  }
  assert.match(notNow('m', 'computer', 'SOMETHING_NEW'), /SOMETHING_NEW.*j41-dispatcher doctor/);
});

test('a model can be called where its door is set, has an address of its own, and the model answers', async (t) => {
  const answers = { status: 200, body: { service: 'dispatcher', status: 'ok' } };
  let asked = 0;
  const front = http.createServer((req, res) => { asked += 1; res.writeHead(answers.status, { 'content-type': 'application/json' }); res.end(JSON.stringify(answers.body)); });
  const port = await new Promise((r) => { front.listen(0, '127.0.0.1', () => r(front.address().port)); });
  t.after(() => { front.closeAllConnections(); front.close(); });
  let door = null;
  let health;
  let at = 0;
  const models = createModels({ doorOf: () => door, health: () => health, now: () => at });
  const trouble = () => models.trouble({ id: 'model' });
  assert.equal(await trouble(), 'MODEL_NOT_SET');
  door = { endpointUrl: 'http://10.0.0.5:8000/v1' };
  assert.equal(await trouble(), 'MODEL_NO_ADDRESS');
  door.publicUrl = 'http://10.0.0.5:9000';
  assert.equal(await trouble(), 'MODEL_NO_ADDRESS', 'the address of the model itself is none for buyers');
  door.publicUrl = `http://127.0.0.1:${port}/some/path`;
  assert.equal(await trouble(), null);
  health = { healthy: false };
  assert.equal(await trouble(), 'MODEL_AWAY');
  health = { healthy: true };
  assert.deepEqual([await trouble(), asked], [null, 1], 'one look counts for a while');
  at += 6 * 60_000;
  Object.assign(answers, { status: 530, body: {} });
  assert.deepEqual([await trouble(), asked], ['MODEL_ADDRESS_DEAD', 2]);
  at += 6 * 60_000;
  Object.assign(answers, { status: 200, body: { service: 'something else' } });
  assert.equal(await trouble(), 'MODEL_ADDRESS_DEAD');
  door.publicUrl = 'http://127.0.0.1:9';
  assert.equal(await trouble(), null, 'where nothing answers from inside, others may still get in');
});

test('a computer can be given where buyers reach it and come in with a key, whether one is free now or not', () => {
  const provider = { capabilities: { canSsh: true, takesKey: true }, trouble: () => null };
  registerProvider('made-up', () => provider);
  const cfg = { compute: { enabled: true, max_usd_per_hour: 1, providers: { home: { type: 'made-up', agent_id: 'gpu', ssh_hostname: 'gpu.example.com', ssh_tunnel_port: 2222 } } } };
  const state = { outboundSshV1: false };
  const rentals = createRentals({ state, settings: () => cfg, clientOf: () => null });
  assert.equal(rentals.trouble({ id: 'gpu' }), null);
  provider.capabilities.takesKey = false;
  assert.equal(rentals.trouble({ id: 'gpu' }), 'RENTAL_PASSWORD_ONLY');
  provider.capabilities.takesKey = true;
  provider.trouble = () => new Error('COMPUTER_NO_IMAGE: build it');
  assert.equal(rentals.trouble({ id: 'gpu' }), 'COMPUTER_NO_IMAGE');
  provider.trouble = () => null;
  cfg.compute.providers.home.ssh_hostname = '192.168.1.5';
  assert.notEqual(rentals.trouble({ id: 'gpu' }), null, 'nobody outside gets there');
  state.outboundSshV1 = true;
  assert.equal(rentals.trouble({ id: 'gpu' }), null, 'but for the relay');
});

test('the running program signs in anew when a word came or went, and asks for its work with the words of now', async () => {
  const key = { reads: () => READS, network: 'verustest' };
  const agentInfo = { id: 'gpu', key, identity: 'gpu@', iAddress: 'iP7b8ubfmUGBf4Bv1G2dFZK18jBVWgKG5D' };
  const own = (reads) => newAgent(key, { apiUrl: 'http://127.0.0.1:1', reads });
  let words = ['computer-1'];
  let looked = 0;
  const state = { agents: [agentInfo], agentSessions: new Map(), canTake: { words: () => words, freshen: async () => { looked += 1; } } };
  const have = (session) => state.agentSessions.set('gpu', { agent: session, authedAt: Date.now() });
  const old = own([...READS, 'computer-1']);
  have(old);
  assert.equal(await getAgentSession(state, agentInfo), old);
  words = [];
  await assert.rejects(() => getAgentSession(state, agentInfo), (e) => e.code !== 'ERR_ASSERTION', 'it signs in, and nobody answers here');
  const asked = [];
  const now = own(READS);
  now.client.request = async (method, url) => { asked.push([looked, url]); throw new Error('nobody'); };
  have(now);
  await pollForJobs(state).catch(() => {});
  assert.equal(asked[0]?.[0], 1, 'the look comes before the question for work');
});
