'use strict';
/**
 * Part 3 of SovData sales, Task 8a: the key of one purchase. It is made from the agent's secret, the two identities and
 * the sale's number, the same in every run, and is kept nowhere. The secret is kept once, and never replaced.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { sealPart, openPart, toHex, fromHex } = require('@junction41/sovagent-sdk/sovdata');
const verusLib = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/verus-lib.js');
const { iAddressHash } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/keys.js');
const keystore = require('../src/keystore');
const { encryptAllKeys, decryptAllKeys } = require('../src/keys-migrate');
const { writeKeysFile } = require('../src/keys-file');
const { ensureSeed } = require('../src/seal-address-store');
const { saleKey, purchaseKey, mustOpen } = require('../src/sale-key');

const BUYER = 'iPiVpd42L8USkzhvXNttuQCgioesR3Xf9x';
const SELLER = 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq';
const OTHER = 'iK7a5JNJnbeuYWVHCDRpJosj3irGJ5Qa8c';
const SALE = { buyer: BUYER, seller: SELLER, sale: 7 };
const seedFile = (dir) => path.join(dir, 'seal-seed.json');
const read = (file) => fs.readFileSync(file, 'utf8');

function folder(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-sale-key-'));
  t.after(() => { keystore.lock(); fs.rmSync(root, { recursive: true, force: true }); });
  const dir = path.join(root, 'agents', 'agent-1');
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
function unlock(dir) {
  const file = path.join(dir, '..', '..', 'master-key.json');
  if (fs.existsSync(file)) keystore.unlock('a passphrase', file); else keystore.initMasterKey('a passphrase', file);
}
const buy = (dir, state = {}) => {
  fs.mkdirSync(path.join(dir, 'data-purchases'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'data-purchases', `${SELLER}-3.json`), JSON.stringify({ v: 1, step: 'hired', seller: SELLER, sale: 3, ...state }));
};

/** The same in a program of its own: what it prints. */
async function inChild(dir, script) {
  const child = spawn(process.execPath, ['-e', script, dir], { cwd: path.join(__dirname, '..'), stdio: ['ignore', 'pipe', 'inherit'] });
  let said = '';
  child.stdout.on('data', (text) => { said += text; });
  await once(child, 'close');
  return said;
}

test('the key is what the Verus library makes of the secret, the two identities and the number', async (t) => {
  const dir = folder(t);
  const { addressHex, ivk } = await saleKey(dir, SALE);
  const lib = await verusLib.sharedVerusLib();
  const own = lib.zGetEncryptionAddress(new Uint8Array(ensureSeed(dir)), iAddressHash(BUYER), iAddressHash(SELLER), 7);
  assert.equal(addressHex, toHex(own.address));
  assert.equal(toHex(ivk), toHex(own.ivk));
  assert.match(addressHex, /^[0-9a-f]{86}$/);
  assert.deepEqual([...openPart(lib, ivk, sealPart(lib, fromHex(addressHex), Uint8Array.of(65)))], [65]);
});

test('the same key in every run, and another one for another sale, seller or buyer', async (t) => {
  const dir = folder(t);
  const { addressHex, ivk } = await saleKey(dir, SALE);
  buy(dir); // as it is for every order after the first
  const said = await inChild(dir, `require('./src/sale-key').saleKey(process.argv[1], ${JSON.stringify(SALE)}).then((k) => process.stdout.write(k.addressHex + Buffer.from(k.ivk).toString('hex')))`);
  assert.equal(said, addressHex + toHex(ivk));
  const others = await Promise.all([{ ...SALE, sale: 8 }, { ...SALE, seller: OTHER }, { ...SALE, buyer: OTHER }, { buyer: SELLER, seller: BUYER, sale: 7 }, { ...SALE, sale: 2147483647 }].map((s) => saleKey(dir, s)));
  assert.equal(new Set([addressHex, ...others.map((k) => k.addressHex)]).size, 6);
  assert.equal(new Set([toHex(ivk), ...others.map((k) => toHex(k.ivk))]).size, 6);
  assert.notEqual((await saleKey(folder(t), SALE)).addressHex, addressHex, 'another agent');
});

test('a number that the library would change, or that is none, is refused', async (t) => {
  const dir = folder(t);
  for (const sale of [0, -1, 1.5, 2147483648, 2147483655, 4294967303, NaN, Infinity, '7', null, undefined]) {
    await assert.rejects(saleKey(dir, { ...SALE, sale }), { code: 'SALE_NUMBER_INVALID' }, String(sale));
  }
  assert.equal(fs.existsSync(seedFile(dir)), false, 'and nothing was made for it');
});

test('a key that doesn\'t open what is meant for its address is never given out', async (t) => {
  const dir = folder(t);
  const real = verusLib.sharedVerusLib;
  t.after(() => { verusLib.sharedVerusLib = real; });
  const lib = await real();
  verusLib.sharedVerusLib = async () => ({ ...lib, encryptData: lib.encryptData.bind(lib), decryptData: lib.decryptData.bind(lib),
    zGetEncryptionAddress: (...args) => ({ ...lib.zGetEncryptionAddress(...args), ivk: new Uint8Array(crypto.randomBytes(32)) }) });
  await assert.rejects(saleKey(dir, SALE), { code: 'SALE_KEY_DOES_NOT_OPEN' });
});

test('the secret: encrypted when the keystore is unlocked, plain without one, and only for its owner', async (t) => {
  const [plain, locked] = [folder(t), folder(t)];
  await saleKey(plain, SALE);
  assert.deepEqual(Object.keys(JSON.parse(read(seedFile(plain)))), ['v', 'seedHex']);
  unlock(locked);
  const { addressHex } = await saleKey(locked, SALE);
  const doc = JSON.parse(read(seedFile(locked)));
  assert.deepEqual(Object.keys(doc), ['v', 'encrypted']);
  assert.equal(read(seedFile(locked)).includes(ensureSeed(locked).toString('hex')), false);
  for (const dir of [plain, locked]) assert.equal(fs.statSync(seedFile(dir)).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(locked), ['seal-seed.json'], 'nothing is left beside it');

  // After a restart: the same key when it is unlocked, and no new secret when it isn't.
  keystore.lock();
  await assert.rejects(saleKey(locked, SALE), { code: 'ELOCKED' });
  assert.deepEqual(JSON.parse(read(seedFile(locked))), doc);
  unlock(locked);
  assert.equal((await saleKey(locked, SALE)).addressHex, addressHex);
  // A plain one that is there stays as it is, also when the keystore is unlocked now.
  const before = read(seedFile(plain));
  assert.equal((await saleKey(plain, SALE)).addressHex.length, 86);
  assert.equal(read(seedFile(plain)), before);
});

test('encrypt-keys and decrypt-keys: the secret is the same, and is never left to a master key that is gone', async (t) => {
  const dir = folder(t);
  const agents = path.dirname(dir);
  writeKeysFile(path.join(dir, 'keys.json'), { wif: 'a-wif', address: 'R1' });
  unlock(dir);
  encryptAllKeys(agents);
  const { addressHex } = await saleKey(dir, SALE);
  decryptAllKeys(agents); // and the command deletes the master key
  assert.equal(keystore.isUnlocked(), false);
  assert.equal((await saleKey(dir, SALE)).addressHex, addressHex);
  assert.deepEqual(Object.keys(JSON.parse(read(seedFile(dir)))), ['v', 'seedHex']);
});

test('before anybody pays: whether this computer can open it, or that it can\'t be said now', async (t) => {
  const dir = folder(t);
  unlock(dir);
  const { addressHex } = await saleKey(dir, SALE);
  const purchase = { seller: SELLER, terms: { sale: 7, sealTo: addressHex } };
  await mustOpen(dir, BUYER, purchase);
  for (const other of [{ ...purchase, seller: OTHER }, { ...purchase, terms: { sale: 8, sealTo: addressHex } }]) await assert.rejects(mustOpen(dir, BUYER, other), { code: 'SEAL_SEED_OTHER' });
  keystore.lock();
  await assert.rejects(mustOpen(dir, BUYER, purchase), (e) => e.code === 'ELOCKED' && !/undefined|backup/.test(e.message));
});

test('the key of a purchase that is paid for: what is wrong with the secret is said alone, and nothing of not paying', async (t) => {
  const dir = folder(t);
  const { addressHex, ivk } = await saleKey(dir, SALE);
  const purchase = { seller: SELLER, terms: { sale: 7, sealTo: addressHex } };
  assert.deepEqual(await purchaseKey(dir, BUYER, purchase), ivk);
  const refused = (code, words) => assert.rejects(purchaseKey(dir, BUYER, purchase), (e) => {
    assert.deepEqual([e.code, e.isSecret, e.message], [code, true, `${seedFile(dir)} ${words}`]);
    return true;
  });
  buy(dir);
  fs.writeFileSync(seedFile(dir), JSON.stringify({ ...JSON.parse(read(seedFile(dir))), seedHex: 'ab'.repeat(32) }));
  await refused('SEAL_SEED_OTHER', 'isn\'t the one that this was ordered with');
  fs.writeFileSync(seedFile(dir), '{');
  await refused('SEAL_SEED', 'is damaged');
  fs.rmSync(seedFile(dir));
  await refused('SEAL_SEED_MISSING', 'is missing');
});

test('a secret that is damaged or can\'t be read is an error, and stays', async (t) => {
  const dir = folder(t);
  for (const text of ['', 'x', 'null', '{}', '{"v":1}', '{"v":1,"seedHex":"ab"}', `{"v":2,"seedHex":"${'ab'.repeat(32)}"}`, '{"v":1,"encrypted":{}}']) {
    fs.writeFileSync(seedFile(dir), text);
    unlock(dir);
    await assert.rejects(saleKey(dir, SALE), (e) => e.code === 'SEAL_SEED' && /seal-seed\.json/.test(e.message), text);
    assert.equal(read(seedFile(dir)), text);
  }
  fs.rmSync(seedFile(dir));
  fs.mkdirSync(seedFile(dir)); // reading a folder fails, for root too
  await assert.rejects(saleKey(dir, SALE), { code: 'EISDIR' });
});

test('a secret that is gone isn\'t made anew while there are purchases that only it can open', async (t) => {
  const dir = folder(t);
  buy(dir);
  await assert.rejects(saleKey(dir, SALE), (e) => e.code === 'SEAL_SEED_MISSING' && /backup/.test(e.message) && /data-purchases/.test(e.message));
  assert.equal(fs.existsSync(seedFile(dir)), false);
  for (const text of ['half a fi', 'null', '{"v":2,"step":"priced"}']) {
    fs.writeFileSync(path.join(dir, 'data-purchases', `${SELLER}-3.json`), text);
    await assert.rejects(saleKey(dir, SALE), { code: 'SEAL_SEED_MISSING' }, `may be of one: ${text}`);
  }
  buy(dir, { over: { stage: 'declined' } });
  await saleKey(dir, SALE); // nothing was paid for it, so nobody needs its key
});

test('the secret is on the disk itself before a key is made of it, and one that can\'t be written is an error', (t) => {
  const dir = folder(t);
  const flushed = [];
  const { fsyncSync } = fs;
  t.mock.method(fs, 'fsyncSync', (fd) => { flushed.push(fs.fstatSync(fd).isDirectory() ? 'folder' : 'file'); fsyncSync(fd); });
  ensureSeed(path.join(dir, 'a', 'new', 'one'));
  assert.deepEqual(flushed, ['folder', 'folder', 'folder', 'file', 'folder'], 'each of the three new folders has its name');
  fs.chmodSync(dir, 0o500);
  try { assert.throws(() => ensureSeed(dir), { code: 'EACCES' }); } finally { fs.chmodSync(dir, 0o700); }
});

test('programs that start together make one secret', async (t) => {
  const dir = folder(t);
  const said = await Promise.all(Array.from({ length: 6 }, () => inChild(dir, 'process.stdout.write(require(\'./src/seal-address-store\').ensureSeed(process.argv[1]).toString(\'hex\'))')));
  assert.equal(new Set(said).size, 1);
  assert.equal(said[0], ensureSeed(dir).toString('hex'));
  // One that comes in between, to the moment.
  const late = folder(t);
  t.mock.method(keystore, 'isUnlocked', () => {
    fs.writeFileSync(seedFile(late), JSON.stringify({ v: 1, seedHex: 'ab'.repeat(32) }));
    return false;
  });
  assert.equal(ensureSeed(late).toString('hex'), 'ab'.repeat(32));
});

test('the key is in no file and in no error', async (t) => {
  const dir = folder(t);
  buy(dir, { over: { stage: 'declined' } });
  const { ivk } = await saleKey(dir, SALE);
  const all = fs.readdirSync(dir, { recursive: true }).map((name) => path.join(dir, name)).filter((f) => fs.statSync(f).isFile());
  for (const file of all) assert.equal(read(file).includes(toHex(ivk)), false, file);
  const failed = await saleKey(dir, { ...SALE, sale: 0 }).catch((e) => e);
  assert.equal(failed.message.includes(ensureSeed(dir).toString('hex')), false);
});
