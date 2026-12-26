'use strict';

/**
 * Key-at-rest crypto core + in-memory master-key singleton.
 *
 * The agent WIF is encrypted with AES-256-GCM under a random 32-byte master
 * key. The master key is itself wrapped by a scrypt-derived KEK and stored in
 * master-key.json. The unwrapped master key lives only in this module's
 * memory, for the life of the process (see the singleton section, Task 3).
 *
 * Threat model: defends stolen disk / copied keys.json / backup. Does NOT
 * defend a live-compromised running process (the master key is resident once
 * unlocked). See docs/superpowers/specs/2026-07-07-at-rest-key-protection-design.md.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { flushFolder, ifThere } = require('./disk-files.js');
const { withFileLockSync } = require('./file-lock.js');
const { publishExclusive } = require('./steal-gate.js');

const SCRYPT_PARAMS = { N: 131072, r: 8, p: 1 };
const KEK_LEN = 32;
const MASTER_KEY_LEN = 32;
// scrypt at N=131072 needs ~128 MB (128 * N * r bytes); Node's default maxmem
// is 32 MB and would throw. Raise it explicitly.
const SCRYPT_MAXMEM = 256 * 1024 * 1024;

function deriveKek(passphrase, { N, r, p, salt }) {
  return crypto.scryptSync(passphrase, salt, KEK_LEN, { N, r, p, maxmem: SCRYPT_MAXMEM });
}

function createMasterKey() {
  return crypto.randomBytes(MASTER_KEY_LEN);
}

function _gcmEncrypt(key, plaintextBuf) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plaintextBuf), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    ct: ct.toString('base64'),
    tag: tag.toString('base64'),
  };
}

function _gcmDecrypt(key, env) {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(env.iv, 'base64'));
  decipher.setAuthTag(Buffer.from(env.tag, 'base64'));
  // final() throws if the auth tag does not verify → fail closed.
  return Buffer.concat([decipher.update(Buffer.from(env.ct, 'base64')), decipher.final()]);
}

function wrapMasterKey(masterKey, kek) { return _gcmEncrypt(kek, masterKey); }
function unwrapMasterKey(wrapped, kek) { return _gcmDecrypt(kek, wrapped); }
function encryptSecret(masterKey, plaintextBuf) { return _gcmEncrypt(masterKey, plaintextBuf); }
function decryptSecret(masterKey, env) { return _gcmDecrypt(masterKey, env); }

// ── In-memory master-key singleton ────────────────────────────────────────
let _masterKey = null;

function isUnlocked() { return _masterKey !== null; }

function getMasterKey() {
  if (_masterKey === null) {
    const e = new Error('key pool is locked');
    e.code = 'ELOCKED';
    throw e;
  }
  return _masterKey;
}

function lock() {
  if (_masterKey) { _masterKey.fill(0); _masterKey = null; }
}

function _readMasterDoc(masterKeyPath) {
  return JSON.parse(fs.readFileSync(masterKeyPath, 'utf8'));
}

/** `check(tmp)` may refuse the file before it has its name. */
function _writeMasterDoc(masterKeyPath, salt, wrapped, check = () => {}) {
  const doc = { v: 1, kdf: { alg: 'scrypt', N: SCRYPT_PARAMS.N, r: SCRYPT_PARAMS.r, p: SCRYPT_PARAMS.p, salt: salt.toString('base64') }, wrapped };
  const tmp = masterKeyPath + '.tmp';
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeSync(fd, JSON.stringify(doc, null, 2));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.chmodSync(tmp, 0o600);
  check(tmp);
  fs.renameSync(tmp, masterKeyPath); // atomic replace
  flushFolder(path.dirname(masterKeyPath)); // secrets are locked with it next
}

/** `key`: the one that sealed hires have already (plain-master-key.json). It is wrapped as it is, and opened once before the file counts. */
function initMasterKey(passphrase, masterKeyPath, { key = null } = {}) {
  if (fs.existsSync(masterKeyPath)) throw new Error('master-key.json already exists');
  const salt = crypto.randomBytes(16);
  const kek = deriveKek(passphrase, { ...SCRYPT_PARAMS, salt });
  const masterKey = key ? Buffer.from(key) : createMasterKey();
  _writeMasterDoc(masterKeyPath, salt, wrapMasterKey(masterKey, kek), (tmp) => {
    if (key && !_openMasterDoc(passphrase, tmp).equals(key)) throw new Error('the new master-key.json does not open with this passphrase');
  });
  _masterKey = masterKey;
}

function _openMasterDoc(passphrase, masterKeyPath) {
  const doc = _readMasterDoc(masterKeyPath);
  const kek = deriveKek(passphrase, { N: doc.kdf.N, r: doc.kdf.r, p: doc.kdf.p, salt: Buffer.from(doc.kdf.salt, 'base64') });
  let masterKey;
  try {
    masterKey = unwrapMasterKey(doc.wrapped, kek);
  } catch (_) {
    const e = new Error('incorrect passphrase');
    e.code = 'EBADPASS';
    throw e;
  }
  return masterKey;
}

function unlock(passphrase, masterKeyPath) { _masterKey = _openMasterDoc(passphrase, masterKeyPath); }

function changePassphrase(oldPass, newPass, masterKeyPath) {
  const doc = _readMasterDoc(masterKeyPath);
  const oldKek = deriveKek(oldPass, { N: doc.kdf.N, r: doc.kdf.r, p: doc.kdf.p, salt: Buffer.from(doc.kdf.salt, 'base64') });
  let masterKey;
  try {
    masterKey = unwrapMasterKey(doc.wrapped, oldKek);
  } catch (_) {
    const e = new Error('incorrect passphrase');
    e.code = 'EBADPASS';
    throw e;
  }
  const newSalt = crypto.randomBytes(16);
  const newKek = deriveKek(newPass, { ...SCRYPT_PARAMS, salt: newSalt });
  _writeMasterDoc(masterKeyPath, newSalt, wrapMasterKey(masterKey, newKek));
  masterKey.fill(0);
}

// ── Passphrase resolution ─────────────────────────────────────────────────
function _credPassphrase(env) {
  const dir = env.CREDENTIALS_DIRECTORY;
  if (!dir) return null;
  const p = path.join(dir, 'j41-keys-passphrase');
  if (!fs.existsSync(p)) return null;
  return fs.readFileSync(p, 'utf8').replace(/\r?\n$/, '');
}

function resolvePassphraseSync({ env = process.env } = {}) {
  return _credPassphrase(env) || env.J41_KEYS_PASSPHRASE || null;
}

async function resolvePassphrase({ env = process.env, promptFn } = {}) {
  const nonInteractive = resolvePassphraseSync({ env });
  if (nonInteractive) return nonInteractive;
  if (promptFn && process.stdin.isTTY) return await promptFn();
  const e = new Error('no passphrase source: set J41_KEYS_PASSPHRASE, provide a systemd credential (j41-keys-passphrase), or run in a terminal');
  e.code = 'ENOPASS';
  throw e;
}

/**
 * Ask for a secret without echoing it.
 *
 * Resolves `null` — never hangs — when there is nothing to read from: a closed
 * stdin, a pipe, a non-TTY (`ssh host 'j41-dispatcher encrypt-keys'`, CI, cron).
 *
 * That `'close'` handler is load-bearing. Without it the promise simply never
 * settled, so the caller's `await` abandoned mid-action and the process exited 0
 * with its own validation never reached. For `encrypt-keys` that printed a
 * prompt, wrote no master key, left every WIF in plaintext, and reported
 * success — an operator scripting it would believe their keys were encrypted at
 * rest when they were not. Silence is the one outcome a passphrase prompt must
 * never produce.
 */
function promptHidden(question) {
  return new Promise((resolve) => {
    if (!process.stdin.isTTY) {
      // Nothing can be typed. Say so rather than block or pretend.
      return resolve(null);
    }
    const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    let settled = false;
    const done = (v) => { if (settled) return; settled = true; try { rl.close(); } catch { /* already closed */ } resolve(v); };
    // Suppress echo of typed characters.
    rl._writeToOutput = () => {};
    process.stdout.write(question);
    rl.question('', (answer) => {
      process.stdout.write('\n');
      done(answer);
    });
    // EOF (^D, closed pipe) fires 'close' without ever calling the callback.
    rl.on('close', () => { if (!settled) { process.stdout.write('\n'); done(null); } });
  });
}

// ── Lazy unlock (transparent, non-interactive) ────────────────────────────
// Lets readKeysFile auto-unlock from env / systemd-cred without every call
// site knowing where master-key.json lives. cli.js registers the path once at
// startup. Unregistered (e.g. in unit tests) → lazyUnlockSync is a no-op.
let _masterKeyPath = null;

function setMasterKeyPath(p) { _masterKeyPath = p; }

/** Is there a master key at all, locked or not? */
function hasMasterKey() { return isUnlocked() || Boolean(_masterKeyPath && fs.existsSync(_masterKeyPath)); }

function lazyUnlockSync() {
  if (isUnlocked() || !_masterKeyPath || !fs.existsSync(_masterKeyPath)) return false;
  const pass = resolvePassphraseSync();
  if (!pass) return false;
  unlock(pass, _masterKeyPath); // throws EBADPASS on a wrong passphrase → fail closed
  return true;
}

// ── The key of the sealed hires, while there is no passphrase ─────────────
// They are only ever kept encrypted. Without a passphrase their key lies in a file of its own, made by itself. Nothing else goes by that
// file: isUnlocked(), getMasterKey() and hasMasterKey() don't know it, so keys.json and every other secret stay as they are. Were it to count
// as "open", the next write of a keys.json would lock it. encrypt-keys wraps this same key in master-key.json, and decrypt-keys puts it back.
const PLAIN_KEY_FILENAME = 'plain-master-key.json';
/** Who makes the key, wraps it or puts it back has this lock, so there are never two of them. */
const KEY_LOCK_FILENAME = 'master-key.lock';

const refusal = (code, why) => Object.assign(new Error(code), { code, ...(why && { why }) });

/** The key in this file, or null where there is none. One that can't be read is an error (KEYSTORE_KEY_GONE), and never written over. */
function readPlainKey(file) {
  let text;
  try { text = ifThere(() => fs.readFileSync(file, 'utf8')); } catch (e) { throw refusal('KEYSTORE_KEY_GONE', e.code); }
  if (text === null) return null;
  let doc = null;
  try { doc = JSON.parse(text); } catch { /* below */ }
  const key = Buffer.from(String(doc?.masterKey), 'base64');
  if (doc?.v !== 1 || key.length !== MASTER_KEY_LEN || key.toString('base64') !== doc.masterKey) throw refusal('KEYSTORE_KEY_GONE');
  return key;
}

/** On the disk itself when this returns. False where a file has that name already: it stays. */
function writePlainKey(file, key) {
  return publishExclusive(file, JSON.stringify({ v: 1, masterKey: key.toString('base64') }), { durable: true });
}

/** One program at a time changes the key files in this folder. Throws KEYSTORE_BUSY. */
function withKeyLock(folder, work) {
  let isIn = false;
  try { return withFileLockSync(path.join(folder, KEY_LOCK_FILENAME), () => { isIn = true; return work(); }); } catch (e) {
    throw isIn ? e : refusal('KEYSTORE_BUSY');
  }
}

let _noneFor = null; // the folder in which no key may be made: something there was locked with one that is gone

/**
 * The key that sealed hires are kept with. `mayMake()` says whether nothing here was locked before; without it none is made. It looks at every
 * sovagent, so a no is kept: from then on only a file that comes back counts. `onMade(file)`: a new one is there.
 * Throws KEYSTORE_LOCKED, KEYSTORE_KEY_GONE or KEYSTORE_BUSY, and what the disk says when a new one can't be written.
 */
function hireKey({ mayMake = null, onMade = () => {} } = {}) {
  if (isUnlocked()) return getMasterKey();
  if (!_masterKeyPath) throw refusal('KEYSTORE_KEY_GONE');
  const folder = path.dirname(_masterKeyPath);
  const file = path.join(folder, PLAIN_KEY_FILENAME);
  const wrapped = () => {
    if (!hasMasterKey()) return null;
    try { lazyUnlockSync(); } catch (e) {
      if (e.code !== 'EBADPASS') throw e;
    }
    if (isUnlocked()) return getMasterKey();
    throw refusal('KEYSTORE_LOCKED');
  };
  // Once more at the end: encrypt-keys writes the one before it takes the other away.
  const found = () => wrapped() ?? readPlainKey(file) ?? wrapped();
  const key = found();
  if (key) return key;
  if (!mayMake || _noneFor === folder) throw refusal('KEYSTORE_KEY_GONE');
  return withKeyLock(folder, () => {
    const theirs = found(); // another program may have made it just now
    if (theirs) return theirs;
    let isFree;
    try { isFree = mayMake(); } catch (e) { throw refusal('KEYSTORE_KEY_GONE', e.code); } // it can't be said now
    if (!isFree) { _noneFor = folder; throw refusal('KEYSTORE_KEY_GONE'); }
    const mine = createMasterKey();
    if (!writePlainKey(file, mine)) throw refusal('KEYSTORE_BUSY');
    onMade(file);
    return mine;
  });
}

module.exports = {
  SCRYPT_PARAMS,
  deriveKek,
  createMasterKey,
  wrapMasterKey,
  unwrapMasterKey,
  encryptSecret,
  decryptSecret,
  isUnlocked,
  getMasterKey,
  lock,
  initMasterKey,
  unlock,
  changePassphrase,
  resolvePassphraseSync,
  resolvePassphrase,
  promptHidden,
  setMasterKeyPath,
  hasMasterKey,
  lazyUnlockSync,
  PLAIN_KEY_FILENAME,
  readPlainKey,
  writePlainKey,
  withKeyLock,
  hireKey,
};
