'use strict';
/**
 * A firewall on the host (ufw drops incoming packets by default) can keep the job containers from
 * the proxy, their only way out. `start` must find that out before anybody pays for a hire.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { checkContainerEgress, blockedEgressLines, subnetOf } = require('../src/egress-check.js');

const at = { image: 'j41/job-agent:latest', gateway: '172.18.0.1', port: 9847 };
const exits = (code, stderr = '') => async (args) => {
  exits.args = args;
  if (code) throw Object.assign(new Error('Command failed'), { code, stderr });
};

test('a container that reaches the proxy is fine, and is started as a job is', async () => {
  assert.deepEqual(await checkContainerEgress({ ...at, run: exits(0) }), { state: 'open' });
  const args = exits.args.join(' ');
  assert.match(args, /^run --rm --network j41-isolated /);
  assert.match(args, /--read-only --cap-drop ALL/);
  assert.match(args, /--entrypoint node j41\/job-agent:latest -e /);
  assert.match(args, / 172\.18\.0\.1 9847$/);
});

test('no answer means blocked; a docker that fails means unknown, never blocked', async () => {
  assert.deepEqual(await checkContainerEgress({ ...at, run: exits(7) }), { state: 'blocked' });
  assert.deepEqual(await checkContainerEgress({ ...at, run: exits(125, 'docker: no such image\nmore') }),
    { state: 'unknown', why: 'docker: no such image' });
  assert.deepEqual(await checkContainerEgress({ ...at, run: async () => { throw Object.assign(new Error('timed out'), { killed: true }); } }),
    { state: 'unknown', why: 'timed out' });
});

test('the way out is named: the exact ufw command where ufw is on, the network and port everywhere', () => {
  const ufw = blockedEgressLines({ gateway: '172.18.0.1', port: 9847, subnet: '172.18.0.0/16', ufw: true }).join('\n');
  assert.match(ufw, /sudo ufw allow proto tcp from 172\.18\.0\.0\/16 to 172\.18\.0\.1 port 9847$/m);
  assert.match(ufw, /never answered, so the dispatcher does not start\./);
  const dev = blockedEgressLines({ gateway: '172.18.0.1', port: 9847, subnet: '172.18.0.0/16', ufw: true, goesOn: true }).join('\n');
  assert.match(dev, /never answered\. It starts all the same, because you said --dev-unsafe\./);
  const other = blockedEgressLines({ gateway: '172.18.0.1', port: 9847, subnet: '172.18.0.0/16', ufw: false }).join('\n');
  assert.doesNotMatch(other, /ufw/);
  assert.match(other, /172\.18\.0\.0\/16.*172\.18\.0\.1.*9847/s);
});

test('the network is read from docker, and nothing else gets into the command', () => {
  assert.equal(subnetOf(() => '172.18.0.0/16\n', '172.18.0.1'), '172.18.0.0/16');
  assert.equal(subnetOf(() => 'fd00::/64172.18.0.0/16', '172.18.0.1'), '172.18.0.1/16');
  assert.equal(subnetOf(() => { throw new Error('no docker'); }, '172.18.0.1'), '172.18.0.1/16');
});

test('start asks once the proxy listens, only for jobs that go through it and where a sovagent sells something, and refuses when it is blocked', () => {
  const cli = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
  const listening = cli.indexOf('[egress] proxy listening on');
  const part = cli.slice(listening, cli.indexOf('// ── Load on-chain capabilities', listening));
  assert.match(part, /RUNTIME === 'docker' && !buysOnly && getDispatcherNetworkMode\(\) !== 'bridge'/);
  assert.match(part, /await checkContainerEgress\(\{ image: JOB_IMAGE, gateway: state\.gatewayIp, port: EGRESS_PROXY_PORT \}\)/);
  assert.match(part, /blockedEgressLines\(\{[^\n]*goesOn: state\._devUnsafe \}\)/);
  assert.match(part, /state === 'blocked'[\s\S]*if \(!state\._devUnsafe\) process\.exit\(1\)/);
});
