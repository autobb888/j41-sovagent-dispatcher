'use strict';
// Stage 1D Task 2: the harness registry, its tokens and callbacks (R15, R5).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-harness-reg-'));
process.env.HOME = TEST_HOME;
os.homedir = () => TEST_HOME;
fs.mkdirSync(path.join(TEST_HOME, '.j41', 'dispatcher'), { recursive: true });

const { createHarnessRegistry, validateCallbackUrl, runHarnessCommand } = require('../src/harness-registry');
const { startControlApi } = require('../src/control-api');

/** A keystore unlocked with a fixed master key (the real one's encrypt/decrypt). */
const real = require('../src/keystore');
const MASTER = crypto.randomBytes(32);
const unlocked = { isUnlocked: () => true, getMasterKey: () => MASTER, encryptSecret: real.encryptSecret, decryptSecret: real.decryptSecret };
const locked = { isUnlocked: () => false };

const fresh = () => fs.mkdtempSync(path.join(TEST_HOME, 'reg-'));
const lookupTo = (address, family = 4) => async () => ({ address, family });
const allFiles = (dir) => fs.readdirSync(dir).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');

test('a token is shown once and never stored in clear; the callback secret is stored encrypted', async () => {
  const dir = fresh();
  const reg = createHarnessRegistry({ dir, keystore: unlocked });
  const a = await reg.addHarness({ name: 'coder', callbackUrl: 'http://127.0.0.1:7000/hook', aliases: ['gpt'] });
  assert.match(a.token, /^j41h_[0-9a-f]{64}$/);
  assert.match(a.callbackSecret, /^[0-9a-f]{64}$/);
  const r = await reg.rotateToken(a.harness.id);
  const text = allFiles(dir);
  for (const secret of [a.token, r.token, a.callbackSecret]) assert.ok(!text.includes(secret), 'nothing in clear');
  assert.equal(fs.statSync(path.join(dir, 'harnesses.json')).mode & 0o777, 0o600);
  assert.equal(reg.callbackSecret(a.harness.id), a.callbackSecret, 'the dispatcher can still sign with it');
  const listed = reg.list();
  assert.equal(listed.length, 1);
  assert.ok(!('tokenHash' in listed[0]) && !('callbackSecretEnc' in listed[0]), 'the list shows no secrets');
  assert.deepEqual(listed[0].aliases, ['gpt']);
});

test('a rotated token stops working at once, even when another process rotated it', async () => {
  const dir = fresh();
  const server = createHarnessRegistry({ dir, keystore: locked });
  const cli = createHarnessRegistry({ dir, keystore: locked });
  const a = await cli.addHarness({ name: 'h' });
  assert.equal(server.byToken(a.token).id, a.harness.id);
  const r = await cli.rotateToken(a.harness.id);
  assert.equal(server.byToken(a.token), null, 'the old token is dead');
  assert.equal(server.byToken(r.token).id, a.harness.id);
});

test('a revoked harness gets 401 at the control server', async () => {
  const dir = fresh();
  const reg = createHarnessRegistry({ dir, keystore: locked });
  const a = await reg.addHarness({ name: 'h' });
  const routes = [{ method: 'GET', path: '/v1/harness/whoami', handler: (ctx) => ({ status: 200, body: { id: ctx.auth.harnessId } }) }];
  const handle = startControlApi({}, {}, { port: 0, harnessByToken: reg.byToken, routes });
  await new Promise((res) => handle.server.on('listening', res));
  const port = handle.server.address().port;
  const get = () => new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port, path: '/v1/harness/whoami', headers: { Host: `127.0.0.1:${port}`, Authorization: `Bearer ${a.token}` } },
      (res) => { res.resume(); res.on('end', () => resolve(res.statusCode)); }).on('error', reject);
  });
  try {
    assert.equal(await get(), 200);
    reg.revoke(a.harness.id);
    assert.equal(await get(), 401);
    assert.ok(reg.list()[0].revokedAt);
    await assert.rejects(reg.rotateToken(a.harness.id), /revoked/);
  } finally {
    handle.server.close();
  }
});

test('lastUsedAt moves at most once a minute', async () => {
  const dir = fresh();
  let clock = 1_900_000_000_000;
  const reg = createHarnessRegistry({ dir, keystore: locked, now: () => clock });
  const a = await reg.addHarness({ name: 'h' });
  assert.equal(reg.list()[0].lastUsedAt, null);
  reg.byToken(a.token);
  const first = reg.list()[0].lastUsedAt;
  assert.equal(first, new Date(clock).toISOString());
  clock += 30_000;
  reg.byToken(a.token);
  assert.equal(reg.list()[0].lastUsedAt, first, 'not within the minute');
  clock += 31_000;
  reg.byToken(a.token);
  assert.equal(reg.list()[0].lastUsedAt, new Date(clock).toISOString());
  // Another process reads it from disk.
  assert.equal(createHarnessRegistry({ dir, keystore: locked }).list()[0].lastUsedAt, new Date(clock).toISOString());
});

test('callbacks: loopback is allowed; off the machine needs https and is pinned to the address it resolves to now', async () => {
  assert.equal((await validateCallbackUrl('http://localhost:7000/x', { lookup: lookupTo('203.0.113.9') })).address, '127.0.0.1');
  assert.equal((await validateCallbackUrl('http://127.0.0.1:7000/x')).address, '127.0.0.1');
  await assert.rejects(validateCallbackUrl('http://hooks.example/x', { lookup: lookupTo('203.0.113.9') }), /https/);
  const pin = await validateCallbackUrl('https://hooks.example/x', { lookup: lookupTo('203.0.113.9') });
  assert.deepEqual({ host: pin.host, address: pin.address, family: pin.family }, { host: 'hooks.example', address: '203.0.113.9', family: 4 });
  await assert.rejects(validateCallbackUrl('ftp://hooks.example/x'), /https/);
  await assert.rejects(validateCallbackUrl('ftp://localhost/x'), /https/, 'loopback is http or https only');
  await assert.rejects(validateCallbackUrl('https://user:pw@hooks.example/x', { lookup: lookupTo('203.0.113.9') }), /credentials/);
  // A name that resolves to a private address: only when the owner typed it.
  await assert.rejects(validateCallbackUrl('https://inside.example/x', { lookup: lookupTo('10.1.2.3') }), /private/);
  assert.equal((await validateCallbackUrl('https://inside.example/x', { typedByOwner: true, lookup: lookupTo('10.1.2.3') })).address, '10.1.2.3');
  await assert.rejects(validateCallbackUrl('https://meta.example/x', { typedByOwner: true, lookup: lookupTo('169.254.169.254') }), /private/);

  const reg = createHarnessRegistry({ dir: fresh(), keystore: locked, lookup: lookupTo('203.0.113.9') });
  const a = await reg.addHarness({ name: 'h', callbackUrl: 'https://hooks.example/x' });
  assert.deepEqual(reg.get(a.harness.id).callbackPin, { address: '203.0.113.9', family: 4 });
  await assert.rejects(reg.addHarness({ name: 'g', callbackUrl: 'http://hooks.example/x' }), /https/);
  assert.equal(reg.list().length, 1, 'a refused callback adds nothing');
});

test('names and aliases are checked; a name is unique among live harnesses', async () => {
  const reg = createHarnessRegistry({ dir: fresh(), keystore: locked });
  await reg.addHarness({ name: 'coder' });
  await assert.rejects(reg.addHarness({ name: 'coder' }), /already/);
  await assert.rejects(reg.addHarness({ name: '' }), /name/);
  await assert.rejects(reg.addHarness({ name: 'x', aliases: ['Bad Alias!'] }), /alias/);
});

test('the CLI: add prints the token once with the boundary warning; list shows no token; rotate and revoke', async () => {
  const dir = fresh();
  const out = [];
  const io = { log: (l) => out.push(String(l)), error: (l) => out.push(`ERR ${l}`) };
  const opts = { dir, keystore: locked };
  await runHarnessCommand('add', ['coder'], { alias: 'gpt' }, io, opts);
  const printed = out.join('\n');
  const token = /j41h_[0-9a-f]{64}/.exec(printed)[0];
  assert.match(printed, /shown once/i);
  assert.match(printed, /can read .*\.j41.* is the owner/i);
  out.length = 0;
  await runHarnessCommand('list', [], {}, io, opts);
  assert.ok(!out.join('\n').includes(token));
  assert.match(out.join('\n'), /coder/);
  const id = createHarnessRegistry(opts).list()[0].id;
  out.length = 0;
  await runHarnessCommand('rotate', [id], {}, io, opts);
  assert.match(out.join('\n'), /j41h_[0-9a-f]{64}/);
  await runHarnessCommand('revoke', [id], {}, io, opts);
  assert.ok(createHarnessRegistry(opts).list()[0].revokedAt);
});

test('a harness\'s buying agent is an agent id', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-reg-agent-'));
  const reg = createHarnessRegistry({ dir });
  await assert.rejects(reg.addHarness({ name: 'evil', buyerAgent: '../../etc' }), /agent id/);
  await assert.rejects(reg.addHarness({ name: 'evil2', buyerAgent: 7 }), /agent id/);
  const { harness } = await reg.addHarness({ name: 'ok', buyerAgent: 'agent-1' });
  assert.equal(reg.get(harness.id).buyerAgent, 'agent-1');
  assert.equal(reg.list()[0].buyerAgent, 'agent-1');
});
