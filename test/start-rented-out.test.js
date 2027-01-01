'use strict';
process.env.NODE_ENV = 'test';
/**
 * The program starts while Junction41's relay isn't on, and a computer that is reached through it is rented out: its sovagent is taken in all the same, and nobody who paid is locked out
 * until somebody starts the program once more.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { runStart } = require('./helpers/dispatcher-harness');

const OFF = { version: '2.40.0', features: ['agent.platform-status-v1'], sealedKinds: ['agent', 'gpu-rental', 'api-endpoint', 'dataset'] };
const CONFIG = ['', '[compute]', 'enabled = true', 'max_usd_per_hour = 1', '', '[compute.providers.home]', 'type = "home-gpu"', 'agent_id = "box"', 'ssh_hostname = "192.168.1.5"', 'ssh_tunnel_port = 2222', 'device_index = 0', 'memory_mb = 8192', 'disk_gb = 40', 'gpu_model = "RTX 4090"', 'vram_gb = 24', 'usd_per_hour = 0.5'];
const agent = (id, kind) => ({
  id, identity: `${id}@`, iAddress: `i${id}`, chainStatus: 'active', platformStatus: 'active',
  files: { 'keys.json': { identity: `${id}@`, iAddress: `i${id}`, address: `R${id}`, wif: 'x', kind }, 'profile.json': { profile: { name: id, kind }, services: [{ name: id }] } },
});

async function started(t, lease) {
  const version = { ...OFF, features: [...OFF.features] };
  const r = await runStart({
    agents: [agent('box', 'compute'), agent('writer', 'agent')], configLines: CONFIG, sdk: { version },
    beforeStart: (home) => {
      if (!lease) return;
      const its = { id: 'home:1', provider: 'home-gpu', providerName: 'home', state: 'ready', jobId: 'job-1', boundAgentId: 'box', expiresAt: Date.now() + 3_600_000, isSealed: true, isRelayed: true, ssh: { host: '192.168.1.5', port: 2222, user: 'renter' }, usdPerHour: 0.5, meta: { deviceIndex: 0, containerId: 'jail-1' }, ...lease };
      fs.writeFileSync(path.join(home, '.j41', 'dispatcher', 'leases.json'), JSON.stringify({ [its.id]: its }));
    },
  });
  t.after(() => r.teardown());
  return { ids: r.state.agents.map(({ id }) => id), said: r.said().join('\n'), r, version };
}

test('somebody has the computer: its sovagent is there, and what waits for the relay is said', async (t) => {
  const { ids, said, r, version } = await started(t, {});
  assert.deepEqual(ids, ['box', 'writer'], said);
  assert.match(said, /box: Junction41's relay isn't on now, and the computer that is rented out is reached through it\. It is tried again until the relay is there, and nobody else can order/);
  assert.doesNotMatch(said, /left out until you start again/);
  assert.equal(r.state.outboundSshV1, false);
  version.features.push('compute.outbound-ssh-v1');
  r.clock.advance(120_000);
  for (let i = 0; i < 2000 && !r.state.outboundSshV1; i++) await new Promise((go) => { setImmediate(go); });
  assert.equal(r.state.outboundSshV1, true, 'it asks again by itself');
});

test('nobody has it, or their time is over: it is left out, as before', async (t) => {
  for (const lease of [null, { expiresAt: 1000 }, { state: 'released' }, { boundAgentId: 'another' }]) {
    const { ids, said } = await started(t, lease);
    assert.deepEqual(ids, ['writer'], JSON.stringify(lease));
    assert.match(said, /left out until you start again/);
  }
});
