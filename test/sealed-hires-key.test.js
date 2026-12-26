'use strict';
/**
 * The key of the sealed hires where nobody has set a passphrase: made by itself, once, and nothing else changes for it. A key that isn't here, or
 * is another one, is never replaced, and nobody is told that a hire is lost because of it.
 */
process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const keystore = require('../src/keystore');
const { writeKeysFile } = require('../src/keys-file');
const { ensureSeed } = require('../src/seal-address-store');
const { hasLocked } = require('../src/keys-migrate');
const { createLoop } = require('../src/sealed-hires/loop');
const { createFolders } = require('../src/sealed-hires/folder');
const { createScene, reader, unlock } = require('./helpers/sealed-scene');

const MINUTE = 60_000;
const plainOf = (root) => path.join(root, 'plain-master-key.json');
const isCode = (code) => (e) => { assert.equal(e.code, code, e.stack); return true; };
const filesIn = (dir) => Object.fromEntries(fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile())
  .map((e) => path.join(e.parentPath ?? e.path, e.name)).sort().map((f) => [f, `${fs.statSync(f).mtimeMs} ${fs.readFileSync(f, 'utf8')}`]));
const isNew = { isNew: true };
const open = (t) => createScene(t, { hasPassphrase: false });

test('nothing here yet: the first order makes the key by itself, both sides go on with it, and nothing else is locked', async (t) => {
  const s = await open(t);
  fs.mkdirSync(path.join(s.root, 'buyer'), { recursive: true });
  const keysFile = path.join(s.root, 'buyer', 'keys.json');
  writeKeysFile(keysFile, { wif: 'a-wif', address: 'R1' });
  const before = fs.readFileSync(keysFile, 'utf8');

  const { buyer, seller } = await s.hire();
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(plainOf(s.root), 'utf8'))), ['v', 'masterKey']);
  assert.equal(fs.statSync(plainOf(s.root)).mode & 0o777, 0o600);
  assert.deepEqual([fs.existsSync(path.join(s.root, 'master-key.json')), keystore.isUnlocked(), keystore.hasMasterKey()], [false, false, false], 'nothing asks for a passphrase now');
  assert.throws(() => keystore.getMasterKey(), { code: 'ELOCKED' });
  const said = s.lines.filter((l) => /Made the key/.test(l));
  assert.deepEqual([said.length, said[0].includes(plainOf(s.root))], [1, true]);

  // Every other secret is written as before: 2.42.0 has to read it.
  writeKeysFile(keysFile, { wif: 'a-wif', address: 'R1' });
  assert.equal(fs.readFileSync(keysFile, 'utf8'), before);
  ensureSeed(path.join(s.root, 'buyer'));
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(s.root, 'buyer', 'seal-seed.json'), 'utf8'))), ['v', 'seedHex']);

  await buyer.say({ id: '1', kind: 'chat', text: 'after a restart' });
  const got = reader();
  await s.again('seller').open(seller.ref).receive(got);
  assert.deepEqual(got.texts(), ['after a restart']);
  await s.hire('Another one.');
  assert.equal(s.lines.filter((l) => /Made the key/.test(l)).length, 1);
});

test('looking makes no key: only a hire that is about to come does', async (t) => {
  const s = await open(t);
  assert.equal(s.buyer.canKeep().code, 'KEYSTORE_KEY_GONE');
  assert.equal(fs.existsSync(plainOf(s.root)), false);
  assert.equal(s.buyer.canKeep(isNew), null);
  assert.equal(fs.existsSync(plainOf(s.root)), true);
  assert.equal(s.buyer.canKeep(), null);
});

test('programs that need it at the same moment make one key', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'one-key-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const code = `const k = require(${JSON.stringify(path.join(__dirname, '..', 'src', 'keystore.js'))}); k.setMasterKeyPath(${JSON.stringify(path.join(root, 'master-key.json'))});
    while (Date.now() < ${Date.now() + 2500}); let made = 0; const key = k.hireKey({ mayMake: () => true, onMade: () => { made += 1; } });
    console.log(require('node:crypto').createHash('sha256').update(key).digest('hex'), made);`;
  const said = await Promise.all(Array.from({ length: 8 }, () => new Promise((resolve) => {
    const child = spawn(process.execPath, ['-e', code], { stdio: ['ignore', 'pipe', 'inherit'] });
    let out = '';
    child.stdout.on('data', (d) => { out += d; });
    child.on('close', () => resolve(out.trim().split(' ')));
  })));
  assert.equal(new Set(said.map(([id]) => id)).size, 1, JSON.stringify(said));
  assert.equal(said.filter(([, made]) => made === '1').length, 1);
  assert.deepEqual(fs.readdirSync(root), ['plain-master-key.json'], 'no lock and no half file is left');
});

test('a sealed hire is here and its key isn\'t, as in a copy of agents/ alone: no new key, nobody is told anything, and it goes on once the key is back', async (t) => {
  let time = Date.now();
  const s = await createScene(t, { hasPassphrase: false, now: () => time });
  const { buyer, seller, job } = await s.hire();
  await buyer.say({ id: '1', kind: 'chat', text: 'x' });
  const key = fs.readFileSync(plainOf(s.root), 'utf8');
  fs.rmSync(plainOf(s.root));
  s.again('seller');
  const before = filesIn(s.root);

  for (const o of [undefined, isNew]) assert.equal(s.seller.canKeep(o).code, 'KEYSTORE_KEY_GONE');
  assert.match(s.seller.canKeep().message, /plain-master-key\.json.*back into ~\/\.j41\/dispatcher.*nobody was told/);
  await assert.rejects(s.order(), isCode('KEYSTORE_KEY_GONE'));
  assert.throws(() => s.seller.open(seller.ref), isCode('KEYSTORE_KEY_GONE'));
  assert.throws(() => s.seller.where({ jobHash: seller.ref }, []), isCode('KEYSTORE_KEY_GONE'));
  await assert.rejects(s.seller.lose({ ref: seller.ref, jobId: job.id }), isCode('KEYSTORE_KEY_GONE'));

  const got = reader();
  const loop = createLoop({ sovagents: () => [s.seller], handlers: () => got, log: () => {}, now: () => time, firstWaitMs: 5 });
  t.after(() => loop.stop());
  const list = () => [{ id: job.id, jobHash: job.ref, status: 'in_progress', sealed: { last: job.last } }];
  for (let i = 0; i < 30; i++) { time += MINUTE; await loop.tick(); await loop.heard(s.seller, list()); }
  assert.deepEqual([job.entries.map((e) => e.event ?? 'message'), s.seller.lost()], [['message'], []], 'only what was there before');
  const health = loop.health();
  assert.deepEqual([health.isDegraded, health.troubles[0].code], [true, 'KEYSTORE_KEY_GONE']);
  assert.deepEqual(filesIn(s.root), before);

  fs.writeFileSync(plainOf(s.root), key, { mode: 0o600 });
  time += 10 * MINUTE;
  await loop.heard(s.seller, list());
  assert.deepEqual(got.texts(), ['x']);
});

test('something else was locked with a master key that isn\'t here: no key is made either, and all is looked through once', async (t) => {
  const s = await open(t);
  const dir = path.join(s.root, 'third');
  fs.mkdirSync(dir);
  for (const [name, text] of [['keys.json', '{"v":2,"address":"R1","encrypted":{"alg":"aes-256-gcm"}}'], ['seal-seed.json', '{"v":1,"encrypted":{"alg":"aes-256-gcm"}}'], ['keys.json', '{"v":2,"address":"R1","encrypted": {"alg"']]) {
    fs.writeFileSync(path.join(dir, name), text);
    assert.equal(hasLocked(s.root), true, text);
    fs.rmSync(path.join(dir, name));
  }
  fs.writeFileSync(path.join(dir, 'keys.json'), '{"v":2,"address":"R1","encrypted":{"alg":"aes-256-gcm"}}');
  assert.equal(s.seller.canKeep(isNew).code, 'KEYSTORE_KEY_GONE');
  const { readdirSync } = fs;
  let looks = 0;
  fs.readdirSync = (...a) => { looks += 1; return readdirSync(...a); };
  try { for (let i = 0; i < 5; i++) assert.equal(s.buyer.canKeep(isNew).code, 'KEYSTORE_KEY_GONE'); } finally { fs.readdirSync = readdirSync; }
  assert.deepEqual([looks, fs.existsSync(plainOf(s.root))], [0, false]);
});

test('a folder that can\'t be looked into may hold something locked, so no key is made', { skip: process.getuid() === 0 ? 'root can do everything' : false }, async (t) => {
  const s = await open(t);
  const dir = path.join(s.root, 'third', 'contracts');
  fs.mkdirSync(dir, { recursive: true });
  fs.chmodSync(dir, 0);
  const said = s.seller.canKeep(isNew)?.code;
  fs.chmodSync(dir, 0o700);
  assert.deepEqual([said, fs.existsSync(plainOf(s.root))], ['KEYSTORE_KEY_GONE', false]);
  assert.equal(s.seller.canKeep(isNew), null, 'it is asked again: that was no answer');
});

test('a file that can\'t be read is never written over', async (t) => {
  const s = await open(t);
  const { seller } = await s.hire();
  const good = fs.readFileSync(plainOf(s.root), 'utf8');
  const { masterKey } = JSON.parse(good);
  for (const bad of ['', '{', '[]', 'null', JSON.stringify({ v: 2, masterKey }), JSON.stringify({ v: 1, masterKey: masterKey.slice(4) }), JSON.stringify({ v: 1, masterKey: `${masterKey}AAAA` }), JSON.stringify({ v: 1 })]) {
    fs.writeFileSync(plainOf(s.root), bad);
    s.again('seller');
    for (const o of [undefined, isNew]) assert.equal(s.seller.canKeep(o)?.code, 'KEYSTORE_KEY_GONE', bad);
    assert.throws(() => s.seller.open(seller.ref), isCode('KEYSTORE_KEY_GONE'));
    assert.equal(fs.readFileSync(plainOf(s.root), 'utf8'), bad);
  }
  fs.rmSync(path.join(s.root, 'buyer'), { recursive: true });
  fs.rmSync(path.join(s.root, 'seller'), { recursive: true });
  fs.writeFileSync(plainOf(s.root), '{');
  assert.equal(s.seller.canKeep(isNew).code, 'KEYSTORE_KEY_GONE', 'also where no hire is here: nobody knows what it opens');
  assert.equal(fs.readFileSync(plainOf(s.root), 'utf8'), '{');
});

test('another key than the hire\'s is no damage: nobody is told, nothing is written with it, no new hire begins, and the right one opens it again', async (t) => {
  let time = Date.now();
  const s = await createScene(t, { hasPassphrase: false, now: () => time });
  const { seller, job } = await s.hire();
  const good = fs.readFileSync(plainOf(s.root), 'utf8');
  const running = s.seller; // has the hire in its memory
  fs.writeFileSync(plainOf(s.root), JSON.stringify({ v: 1, masterKey: crypto.randomBytes(32).toString('base64') }));
  s.again('seller');
  const before = filesIn(path.join(s.root, 'seller'));

  assert.throws(() => s.seller.open(seller.ref), isCode('KEYSTORE_KEY_GONE'));
  await assert.rejects(running.open(seller.ref).keep({ a: 1 }), isCode('KEYSTORE_KEY_GONE'));
  assert.throws(() => running.open(seller.ref).encrypted({ a: 1 }), isCode('KEYSTORE_KEY_GONE'));
  assert.equal(s.seller.canKeep(), null, 'hires that fit go on');
  assert.equal(s.seller.canKeep(isNew).code, 'KEYSTORE_KEY_GONE');
  await assert.rejects(s.order(), isCode('KEYSTORE_KEY_GONE'));
  const loop = createLoop({ sovagents: () => [s.seller], handlers: () => reader(), log: () => {}, now: () => time, firstWaitMs: 5 });
  t.after(() => loop.stop());
  for (let i = 0; i < 30; i++) { time += MINUTE; await loop.heard(s.seller, [{ id: job.id, jobHash: job.ref, status: 'in_progress', sealed: { last: 0 } }]); }
  assert.deepEqual([job.entries, s.seller.lost(), loop.health().troubles.map((x) => x.code)], [[], [], ['KEYSTORE_KEY_GONE']]);
  assert.deepEqual(filesIn(path.join(s.root, 'seller')), before);

  fs.writeFileSync(plainOf(s.root), good);
  assert.equal(s.again('seller').open(seller.ref).jobId, job.id);
  assert.equal(s.seller.canKeep(isNew), null);
});

test('a hire of 2.42.0 says nothing about its key: it opens as before, and one that was changed is damaged as before', async (t) => {
  const s = await createScene(t);
  const { seller } = await s.hire();
  const file = path.join(seller.dir, 'hire-keys.json');
  const { keyId, ...old } = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.match(keyId, /^[0-9a-f]{16}$/);
  fs.writeFileSync(file, JSON.stringify(old));
  assert.equal(s.again('seller').open(seller.ref).ref, seller.ref);
  assert.equal(s.seller.canKeep(isNew), null);
  await s.seller.open(seller.ref).keep({ a: 1 });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).keyId, keyId);
  fs.writeFileSync(file, JSON.stringify({ ...old, encrypted: { ...old.encrypted, tag: Buffer.alloc(16).toString('base64') } }));
  assert.throws(() => s.again('seller').open(seller.ref), isCode('HIRE_FOLDER_DAMAGED'));
});

test('a full disk: no key, no hire, no half file, and the next try makes it', async (t) => {
  const s = await open(t);
  const { fsyncSync } = fs;
  fs.fsyncSync = () => { throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC', syscall: 'write' }); };
  try { await assert.rejects(s.order(), isCode('ENOSPC')); } finally { fs.fsyncSync = fsyncSync; }
  assert.deepEqual(fs.readdirSync(s.root).filter((n) => n.includes('key')), []);
  assert.equal(s.j41.jobs.size, 0);
  await s.hire();
  assert.equal(fs.existsSync(plainOf(s.root)), true);
});

test('the key is on the disk itself before anything is sealed with it', async (t) => {
  const s = await open(t);
  const real = { linkSync: fs.linkSync, fsyncSync: fs.fsyncSync };
  const done = [];
  fs.linkSync = (from, to) => { real.linkSync(from, to); if (to === plainOf(s.root)) done.push('its name'); };
  fs.fsyncSync = (fd) => { done.push(fs.fstatSync(fd).isDirectory() ? 'folder' : 'file'); return real.fsyncSync(fd); };
  try { assert.equal(s.buyer.canKeep(isNew), null); } finally { Object.assign(fs, real); }
  assert.deepEqual(done, ['file', 'its name', 'folder']);
});

test('who has set a passphrase notices nothing: it counts, locked or not, and no file is made or changed', async (t) => {
  const s = await createScene(t);
  const { seller } = await s.hire();
  const before = filesIn(s.root);
  assert.equal(s.seller.canKeep(isNew), null);
  keystore.lock();
  s.again('seller');
  for (const o of [undefined, isNew]) assert.equal(s.seller.canKeep(o).code, 'KEYSTORE_LOCKED');
  // Also beside a plain file, as decrypt-keys or encrypt-keys leaves it when it is cut off.
  fs.writeFileSync(plainOf(s.root), JSON.stringify({ v: 1, masterKey: crypto.randomBytes(32).toString('base64') }));
  assert.equal(s.seller.canKeep(isNew).code, 'KEYSTORE_LOCKED');
  fs.rmSync(plainOf(s.root));
  assert.deepEqual(filesIn(s.root), before);
  unlock(s.root);
  assert.equal(s.seller.open(seller.ref).ref, seller.ref);
});

test('the lock of another program that works on the key: nothing is made, and that is said', async (t) => {
  const s = await open(t);
  const lock = path.join(s.root, 'master-key.lock');
  fs.writeFileSync(lock, require('../src/steal-gate').ownerToken());
  assert.equal(s.buyer.canKeep(isNew).code, 'KEYSTORE_BUSY');
  assert.equal(fs.existsSync(plainOf(s.root)), false);
  fs.rmSync(lock);
  assert.equal(s.buyer.canKeep(isNew), null);
  assert.ok(createFolders);
});
