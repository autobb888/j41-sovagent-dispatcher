'use strict';
/** The address of a rented computer: `doctor <sovagent>` looks at it as `doctor` does, by the same function. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { scene } = require('./helpers/pay-scene');

test('doctor of a sovagent that rents out a card says what doctor says of its address', async (t) => {
  const { s, run, home } = await scene(t);
  const dir = path.join(home, '.j41', 'dispatcher');
  const keys = path.join(dir, 'agents', 'agent-1', 'keys.json');
  fs.writeFileSync(keys, JSON.stringify({ ...JSON.parse(fs.readFileSync(keys, 'utf8')), kind: 'compute' }), { mode: 0o600 });
  const at = (host) => fs.writeFileSync(path.join(dir, 'config.toml'), `[compute]\nenabled = true\n[compute.providers.card0]\ntype = "home-gpu"\nagent_id = "agent-1"\nssh_hostname = "${host}"\nssh_tunnel_port = 2222\n`, { mode: 0o600 });
  const both = async () => {
    const [all, one] = [JSON.parse((await run(['doctor', '--json'], { typed: '' })).stdout), JSON.parse((await run(['doctor', 'agent-1', '--json'], { typed: '' })).stdout)[0]];
    const check = all.checks.find((c) => c.id === 'rental.ssh_public');
    assert.deepEqual(one.checks, [check]);
    return { check, one };
  };

  at('192.168.1.50');
  const { check, one } = await both();
  assert.deepEqual([check.status, one.diagnosis.hireable, one.diagnosis.blockers.filter((b) => b.code === 'rental_lan_host')], ['fail', false, [{ code: 'rental_lan_host', problem: check.detail, fix: check.nextCommand }]]);
  const read = await run(['doctor', 'agent-1'], { typed: '' });
  assert.equal(read.status, 1);
  assert.ok(read.stdout.includes(`  ✗ [rental_lan_host] ${check.detail} → ${check.nextCommand}\n`), read.stdout);

  at('gpu.example.com');
  const open = await both();
  assert.deepEqual([open.check.status, open.one.diagnosis.blockers.some((b) => b.code === 'rental_lan_host')], ['pass', false]);
  assert.match((await run(['doctor', 'agent-1'], { typed: '' })).stdout, /\n {2}✓ Rental SSH: ssh_hostname is public\n/);

  at('192.168.1.50');
  s.answers = ({ at: asked, send }) => asked === 'GET /v1/version' && (send(200, { data: { features: ['compute.outbound-ssh-v1'] } }), true);
  assert.equal((await both()).check.status, 'pass', 'Junction41 gives it an address that everybody reaches');
});

test('a sovagent that rents out nothing has no such line', async (t) => {
  const { run } = await scene(t);
  assert.equal('checks' in JSON.parse((await run(['doctor', 'agent-1', '--json'], { typed: '' })).stdout)[0], false);
});
