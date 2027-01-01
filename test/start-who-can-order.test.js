'use strict';
process.env.NODE_ENV = 'test';
/**
 * What `start` says of each sovagent that rents out a computer or sells the calls of a model: who can read its orders, or, where nobody can order from it at this moment, why and what
 * to do. By what Junction41 takes sealed: before it takes these kinds, their orders come in the form that it can read.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { entriesOf } = require('../src/offers');
const { runStart } = require('./helpers/dispatcher-harness');

const SELLERS = [['box', 'compute', 'gpu-rental'], ['llama', 'model', 'api-endpoint'], ['writer', 'agent', 'agent']];
const NEW = { version: '2.40.0', features: ['agent.platform-status-v1'], sealedKinds: ['agent', 'gpu-rental', 'api-endpoint', 'dataset'] };
const OLD = { version: '2.29.0', features: ['agent.platform-status-v1'] };
const ssh = (host) => ['', '[compute]', 'enabled = true', 'max_usd_per_hour = 1', '', '[compute.providers.home]', 'type = "home-gpu"', 'agent_id = "box"', `ssh_hostname = "${host}"`, 'ssh_tunnel_port = 2222', 'gpu_model = "RTX 4090"', 'vram_gb = 24', 'usd_per_hour = 0.5'];

/** The lines of `start` about who can order, by sovagent. */
async function said(t, { version, host = '192.168.1.5', hasDoor = false, isPolling = !hasDoor }) {
  const agents = SELLERS.map(([id, kind]) => ({
    id, identity: `${id}@`, iAddress: `i${id}`, chainStatus: 'active', platformStatus: 'active',
    files: { 'keys.json': { identity: `${id}@`, iAddress: `i${id}`, address: `R${id}`, wif: 'x', kind }, 'profile.json': { profile: { name: id, kind }, services: [{ name: id }] }, ...(hasDoor && kind === 'model' && { 'agent-config.json': { publicUrl: 'https://llama.example' } }) },
  }));
  const services = Object.fromEntries(SELLERS.map(([id, , serviceType]) => [id, [{ id: `s-${id}`, name: id, serviceType, price: 1, currency: 'VRSCTEST', status: 'active' }]]));
  const r = await runStart({ agents, ...(!isPolling && { argv: ['--webhook-url', 'https://llama.example'] }), configLines: ssh(host), sdk: { version, responses: { getAgentServices: ([who]) => ({ data: services[SELLERS.map(([id]) => id).find((id) => who === `i${id}`)] ?? [] }) } } });
  t.after(() => r.teardown());
  const lines = r.output.map(String).flatMap((text) => text.split('\n')).filter((line) => /Buyers' orders to|Nobody can order/.test(line)).map((line) => line.replace(/^\W+/, ''));
  const asked = (id) => r.sdk.calls('getMyJobs').filter((call) => call.agent === id && call.args[0]?.role === 'seller');
  return { lines, asked, of: (id) => lines.filter((line) => new RegExp(`\\b${id}\\b`).test(line)) };
}

test('nobody can order now: one sentence for each with what is missing and the next step, and never that Junction41 can read the orders', async (t) => {
  const { of, lines } = await said(t, { version: NEW });
  assert.deepEqual(of('box'), ['Nobody can order its computer from box now. Its address works only at home, and Junction41\'s relay, which would bring buyers there, isn\'t on now. Give it a public ssh_hostname in config.toml, or wait until the relay is on. It is left out until you start again.'], lines.join('\n'));
  assert.deepEqual(of('llama'), ['Nobody can order its model from llama now. Buyers call the model at an address of this dispatcher, and it has none on the internet. Give it one: j41-dispatcher tunnel-setup llama --help. It is left out until you start again.']);
  assert.equal(of('writer').length, 1);
});

test('its computer can be reached, and its key isn\'t at Junction41 yet: nobody can order, and doctor says what to do. A model that isn\'t set up says that instead', async (t) => {
  const { of, lines } = await said(t, { version: NEW, host: 'gpu.example.com', hasDoor: true });
  assert.deepEqual(of('llama'), ['Nobody can order its model from llama now. It isn\'t set up here which model answers. Say it: j41-dispatcher api-setup llama --upstream-url <address of the model>'], lines.join('\n'));
  assert.equal(of('box').length, 1);
  assert.match(of('box')[0], /^Buyers' orders to box: nobody can order from it now, because every order is sealed and it takes none yet\. What to do says j41-dispatcher doctor\.$/);
});

test('the first time that a start asks for a seller\'s work it says that their computer can be ordered: another word is heard only a minute later, and until then buyers are sent away', async (t) => {
  for (const isPolling of [true, false]) {
    const { asked } = await said(t, { version: NEW, host: 'gpu.example.com', isPolling });
    const reads = asked('box').map((call) => call.reads);
    assert.deepEqual(asked('box')[0].args, [{ role: 'seller', limit: 1 }], `${isPolling}: it is said by itself, before anything else of the start asks`);
    assert.ok(reads.length > 1, 'the first one, and the looks after it');
    for (const words of reads) assert.ok(words.includes('computer-1'), `${isPolling}: ${JSON.stringify(reads)}`);
    for (const { reads: words } of asked('llama')) assert.ok(!words.includes('model-1'), 'and it says nothing that it can\'t keep'); // one that nobody can reach may be left out of the looks
  }
});

test('a Junction41 that doesn\'t take these kinds sealed yet: their orders come as before, and it says who can read them', async (t) => {
  const { of, lines } = await said(t, { version: OLD, host: 'gpu.example.com', hasDoor: true });
  assert.deepEqual(of('box'), ['Buyers\' orders to box: Junction41 can read them, and has the login to the computer.'], lines.join('\n'));
  assert.deepEqual(of('llama'), ['Buyers\' orders to llama: Junction41 can read them, but not the calls to your own address.']);
});

test('what this computer has no copy of counts by Junction41: only who has no listing there either reads that nobody can hire them, and no seller of data, skills, a computer or a model', async (t) => {
  const real = (who) => JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'real-answers', `seller-${who}.offer-in-block.me-identity-raw.json`), 'utf8')).answer.data;
  const sellers = [['fruit', 'data'], ['tools', 'skill'], ['writer', 'agent'], ['poet', 'agent', 'agent'], ...SELLERS.slice(0, 2)];
  const agents = sellers.map(([id, kind]) => ({
    id, identity: `${id}@`, iAddress: `i${id}`, chainStatus: 'active', platformStatus: 'active',
    files: { 'keys.json': { identity: `${id}@`, iAddress: `i${id}`, address: `R${id}`, wif: 'x', kind }, 'profile.json': { profile: { name: id, kind }, services: [] } },
  }));
  const offers = Object.fromEntries(sellers.map(([id, kind, serviceType]) => [`i${id}`, kind === 'agent' && !serviceType ? [] : serviceType ? [{ id: `s-${id}`, name: id, serviceType, price: 1, currency: 'VRSCTEST', status: 'active' }] : entriesOf(real(kind)).map((entry) => ({ id: `s-${id}`, price: 0, currency: 'VRSCTEST', ...entry, status: 'active' }))]));
  const r = await runStart({ agents, sdk: { version: NEW, responses: { getAgentServices: ([who]) => ({ data: offers[who] ?? [] }) } } });
  t.after(() => r.teardown());
  const lines = r.output.map(String).flatMap((text) => text.split('\n')).filter((line) => /has no listing|no service/.test(line)).map((line) => line.trim());
  assert.deepEqual(lines, ['writer has no listing, so nobody can hire it.']);
  assert.deepEqual([offers.ifruit.length, offers.itools.length], [1, 1]);
});
