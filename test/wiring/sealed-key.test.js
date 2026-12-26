'use strict';
// A dispatcher on which nobody set a passphrase: the real `start` makes the key of the sealed hires by itself, asks nothing, and leaves
// every other secret as it was. A computer on which that key is missing gets no second one.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { rig } = require('./lib/rig.js');

test('start makes the key once, asks for no passphrase, and keys.json stays as it is', async (t) => {
  const r = await rig('sealed-key', { who: ['buyer'], webhook: false });
  t.after(() => r.close());
  const [plain, master] = ['plain-master-key.json', 'master-key.json'].map((f) => path.join(r.dir, f));
  const keysFile = path.join(r.dir, 'agents', 'agent-buyer', 'keys.json');
  const keys = fs.readFileSync(keysFile, 'utf8');
  const made = () => r.grep(/Made the key for your sealed hires/);

  await r.start();
  await r.until(() => made().length, 20000, 'the key');
  const key = fs.readFileSync(plain, 'utf8');
  assert.ok(made()[0].includes(plain), made()[0]);
  assert.ok(!r.out.includes(JSON.parse(key).masterKey));
  assert.doesNotMatch(r.out, /passphrase/i);
  assert.deepEqual([fs.existsSync(master), fs.readFileSync(keysFile, 'utf8') === keys, fs.statSync(plain).mode & 0o777], [false, true, 0o600]);
  await r.kill('SIGTERM');

  await r.start();
  await r.until(() => /agent-buyer .*(?:sealed hires|KEYSTORE)/.test(r.out), 20000, 'what it says of sealed hires');
  assert.deepEqual([made().length, fs.readFileSync(plain, 'utf8') === key], [0, true]);
  await r.kill('SIGTERM');

  // A copy of agents/ without it, and a sealed hire in there.
  fs.rmSync(plain);
  fs.mkdirSync(path.join(r.dir, 'agents', 'agent-buyer', 'sealed-hires', 'c'.repeat(64)), { recursive: true });
  await r.start();
  await r.until(() => /The key that opens your sealed hires isn't here/.test(r.out), 20000, 'what is missing');
  assert.deepEqual([made().length, fs.existsSync(plain), fs.existsSync(master)], [0, false, false]);
});
