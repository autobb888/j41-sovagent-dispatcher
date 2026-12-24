'use strict';
/** The limits per caller, where all callers come through a tunnel on this machine: one of them can't use up the others' share. */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'caller-address-'));
process.env.HOME = HOME;
os.homedir = () => HOME;
for (const name of ['J41_BEHIND_CLOUDFLARE', 'J41_WEBHOOK_URL']) delete process.env[name];
const DIR = path.join(HOME, '.j41', 'dispatcher');
fs.mkdirSync(DIR, { recursive: true });
test.after(() => fs.rmSync(HOME, { recursive: true, force: true }));

const { startWebhookServer, setOrchardDoor } = require('../src/webhook-server');
const { createOrchardDoor } = require('../src/dataset-door');
const { runTunnelSetup } = require('../src/tunnel-setup');

/** A door for data, and a proxy for models, as buyers reach them through a program on this machine. */
async function door(t) {
  setOrchardDoor(createOrchardDoor({ getJob: async () => null, secret: 'x'.repeat(32), verifyMessage: () => false, sellers: [] }));
  const server = startWebhookServer(0, new Map(), () => {}, { agentConfigs: new Map(), onAccessRequest: async () => ({ ok: true }) });
  t.after(() => { setOrchardDoor(null); server.close(); server.closeAllConnections(); });
  if (!server.listening) await new Promise((resolve) => { server.once('listening', resolve); });
  const { port } = server.address();
  return (at, ip) => new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method: 'POST', path: at, headers: { 'content-type': 'application/json', 'cf-connecting-ip': ip } }, (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
    req.end('{}');
  });
}
const OPEN = '/j41/datasets/open';
const ACCESS = '/j41/discovery/request-access';
const STRANGER = '203.0.113.9';
const BUYER = '2001:db8::7';
async function useUp(ask, at) {
  let last;
  for (let i = 0; i < 60 && last !== 429; i++) last = await ask(at, STRANGER);
  assert.equal(last, 429, `${at}: there is a limit`);
}

test('with a Cloudflare tunnel each caller has their own limit', async (t) => {
  await runTunnelSetup({ agentId: 'agent-1', httpHost: 'shop.example.com', sshHost: 'ssh.example.com', homedir: HOME, saveDispatcherConfig: () => {}, updateProfile: async () => ({}) });
  const ask = await door(t);
  for (const at of [OPEN, ACCESS]) {
    await useUp(ask, at);
    assert.notEqual(await ask(at, BUYER), 429, at);
  }
});

test('without one the header is anybody\'s word, and changes nothing', async (t) => {
  fs.rmSync(path.join(DIR, 'tunnels'), { recursive: true });
  const ask = await door(t);
  await useUp(ask, OPEN);
  assert.equal(await ask(OPEN, BUYER), 429);
});

test('who counts as whom', () => {
  const { createCallerAddress, hasCloudflareTunnel } = require('../src/caller-address');
  const { invalidateConfigCache } = require('../src/config-loader');
  const of = (from, said, hasTunnel = true) => createCallerAddress({ hasTunnel: () => hasTunnel })({ socket: { remoteAddress: from }, headers: said === undefined ? {} : { 'cf-connecting-ip': said } });
  for (const here of ['127.0.0.1', '::1', '::ffff:127.0.0.1']) assert.equal(of(here, STRANGER), STRANGER);
  assert.equal(of('192.0.2.4', STRANGER), '192.0.2.4', 'who comes from elsewhere didn\'t come through the tunnel');
  assert.equal(of('127.0.0.1', STRANGER, false), '127.0.0.1');
  for (const said of [undefined, '', 'me', `${STRANGER}, 192.0.2.4`]) assert.equal(of('127.0.0.1', said), '127.0.0.1');
  const set = (name, value) => { process.env[name] = value; invalidateConfigCache(); const is = hasCloudflareTunnel(); delete process.env[name]; invalidateConfigCache(); return is; };
  assert.deepEqual([hasCloudflareTunnel(), set('J41_BEHIND_CLOUDFLARE', '1'), set('J41_WEBHOOK_URL', 'https://red-apple.trycloudflare.com'), hasCloudflareTunnel('https://red-apple.trycloudflare.com'), set('J41_WEBHOOK_URL', 'https://trycloudflare.com.example.com')], [false, true, true, true, false]);
  fs.mkdirSync(path.join(DIR, 'tunnels', 'agent-1'), { recursive: true });
  fs.writeFileSync(path.join(DIR, 'tunnels', 'agent-1', 'config.yml'), '');
  assert.deepEqual([hasCloudflareTunnel(), set('J41_BEHIND_CLOUDFLARE', '0')], [true, false]);
});
