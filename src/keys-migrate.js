'use strict';

/**
 * Pool-wide migration between plaintext (v1) and encrypted (v2) keys.json, and
 * the same for every other secret under the master key (secretFiles).
 * encryptAllKeys and decryptAllKeys require the keystore to already be unlocked
 * (the CLI command handles passphrase prompting) and the dispatcher to be
 * stopped. decryptAllKeys locks the keystore at the end.
 *
 * What the sealed hires keep stays encrypted either way. Only their key moves: behind the passphrase (master-key.json), or into a plain file of
 * its own (keystore.hireKey). Whoever calls one of the two has the lock for that (keystore.withKeyLock).
 */

const fs = require('fs');
const path = require('path');
const keystore = require('./keystore.js');
const { writeKeysFile } = require('./keys-file.js');
const { cleanUp, flushFolder, ifThere, replace } = require('./disk-files.js');
const { countSealedHires } = require('./sealed-hires/folder.js');

/** Node's own words for a file that isn't JSON have a part of it, and so of a secret. */
const reason = (e) => (e instanceof SyntaxError ? 'it isn\'t valid JSON' : e.message);
/** An error that names its file. */
const about = (file, what, e) => new Error(`${file} can't be ${what} (${reason(e)}).`);

/**
 * Every file with secrets that the master key locks (keystore.encryptSecret), and what its store calls one that is plain;
 * keys.json has its own form. One that is missing here stays plain after encrypt-keys, and can't be opened any more after
 * decrypt-keys. `skip` gets the error of a folder that can't be read.
 */
function secretFiles(agentsDir, skip = (e) => { throw e; }) {
  const namesIn = (folder) => {
    try { return ifThere(() => fs.readdirSync(folder)) || []; } catch (e) { skip(about(folder, 'read', e)); return []; }
  };
  const files = [{ file: path.join(path.dirname(agentsDir), 'harnesses.json'), name: 'hex' }];
  for (const id of namesIn(agentsDir)) {
    const at = (...names) => path.join(agentsDir, id, ...names);
    files.push({ file: at('keys.json') }, { file: at('seal-seed.json'), name: 'seedHex' }, { file: at('intake-keys.json'), name: 'secretHex' });
    for (const f of namesIn(at('contracts'))) if (/^[0-9a-f]{64}\.json$/.test(f)) files.push({ file: at('contracts', f), name: 'hex' });
  }
  return files;
}

/**
 * One file's document if a secret in it is plain, else null. `lock` encrypts each; those of a keys.json (no `name`) are left to
 * writeKeysFile. Throws if it can't be read.
 */
function plainDoc({ file, name }, lock = () => null) {
  const text = ifThere(() => fs.readFileSync(file, 'utf8'));
  if (text === null) return null;
  if (!name) {
    const keys = JSON.parse(text);
    return keys.v === 2 ? null : keys;
  }
  let isPlain = false;
  const doc = JSON.parse(text, (_key, value) => {
    if (!value || typeof value[name] !== 'string') return value;
    isPlain = true;
    const { [name]: hex, ...rest } = value;
    const secret = Buffer.from(hex, 'hex');
    if (!hex || secret.toString('hex') !== hex) throw new Error('a secret in it is damaged');
    return { ...rest, encrypted: lock(secret) };
  });
  return isPlain ? doc : null;
}

/** The key of the sealed hires while there is no passphrase. */
const plainKeyFile = (agentsDir) => path.join(path.dirname(agentsDir), keystore.PLAIN_KEY_FILENAME);

/** That file, and what a killed program left of one: the key is readable in each of them. */
function plainKeyFiles(agentsDir) {
  const file = plainKeyFile(agentsDir);
  const names = ifThere(() => fs.readdirSync(path.dirname(file))) || [];
  return names.map((name) => path.join(path.dirname(file), name)).filter((at) => at === file || at.startsWith(`${file}.tmp.`));
}
/** What killed programs left of it, where the key itself is here too. Without that, one of them may be the only one. */
function leftKeyFiles(agentsDir) {
  const file = plainKeyFile(agentsDir);
  const left = plainKeyFiles(agentsDir).filter((at) => at !== file);
  return left.length && (fs.existsSync(path.join(path.dirname(file), 'master-key.json')) || keystore.readPlainKey(file)) ? left : []; // throws where that one can't be read
}
/** Each command does this first: a file with the key that a killed one left protects nothing and is needed by nobody. */
function removeLeftKeys(agentsDir, say = console.error) {
  try {
    if (!leftKeyFiles(agentsDir).length) return;
    const folder = path.dirname(plainKeyFile(agentsDir));
    const gone = keystore.withKeyLock(folder, () => { // a program that writes one just now has this lock
      const left = leftKeyFiles(agentsDir);
      for (const at of left) fs.rmSync(at, { force: true });
      if (left.length) flushFolder(folder);
      return left;
    });
    for (const at of gone) say(`⚠️  A stopped command had left the key of this computer readable in ${at}. That file is deleted now. If you made a backup since, delete it there too.`);
  } catch { /* the next command tries again, and doctor names it */ }
}
const isKeyIn = (file, key) => {
  try { return keystore.readPlainKey(file)?.equals(key) === true; } catch { return false; }
};
/** Another key than the one that counts now, or one that can't be read: it may still open something, so it is kept under another name. */
function putAside(file) {
  const old = `${file}.old-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  fs.renameSync(file, old);
  return old;
}

/** The key of the sealed hires is behind the passphrase now, so no readable file of it stays. The number of files: one or none. */
function hidePlainKey(agentsDir) {
  const file = plainKeyFile(agentsDir);
  const files = plainKeyFiles(agentsDir);
  for (const at of files) {
    if (at !== file || isKeyIn(at, keystore.getMasterKey())) fs.rmSync(at, { force: true }); // what a killed program left is this key too, or one that nothing was sealed with
    else console.error(`⚠️  ${file} held another key than your passphrase opens. It is kept as ${putAside(file)}.`);
  }
  if (files.length) flushFolder(path.dirname(file));
  return files.includes(file) ? 1 : 0;
}

/** Puts the master key where the sealed hires find it without a passphrase. Gives back what undoes that. */
function showPlainKey(agentsDir) {
  const file = plainKeyFile(agentsDir);
  if (isKeyIn(file, keystore.getMasterKey())) return () => {};
  const old = ifThere(() => fs.statSync(file)) && putAside(file);
  const undo = (isMade) => {
    if (isMade) fs.rmSync(file, { force: true });
    if (old) fs.renameSync(old, file);
    flushFolder(path.dirname(file));
  };
  try {
    if (!keystore.writePlainKey(file, keystore.getMasterKey())) throw new Error('another program made it just now');
  } catch (e) { cleanUp(() => undo(false)); throw about(file, 'written', e); }
  return () => undo(true);
}

/** Locks every secret that is plain, file by file, and gives the number of files. One that can't be is named, and doesn't hold up the others. */
function encryptAllKeys(agentsDir) {
  let count = 0;
  const skipped = [];
  const lock = (secret) => keystore.encryptSecret(keystore.getMasterKey(), secret);
  try { count += hidePlainKey(agentsDir); } catch (e) { skipped.push(`${plainKeyFile(agentsDir)} (${reason(e)})`); }
  for (const at of secretFiles(agentsDir, (e) => skipped.push(e.message))) {
    try {
      const doc = plainDoc(at, lock);
      if (fs.existsSync(at.file)) fs.rmSync(`${at.file}.tmp`, { force: true }); // a killed decrypt-keys may have left its plain text there
      if (!doc) continue;
      if (at.name) replace(at.file, JSON.stringify(doc, null, 2));
      else writeKeysFile(at.file, doc); // keystore unlocked → writes v2
      count++;
    } catch (e) {
      skipped.push(`${at.file} (${reason(e)})`);
    }
  }
  if (skipped.length) {
    console.error(`⚠️  ${skipped.length} file(s) with secrets could NOT be encrypted:`);
    for (const s of skipped) console.error(`     ${s}`);
    console.error('   Fix or remove them, then re-run encrypt-keys to finish the pool.');
  }
  return count;
}

/** The files that have a locked secret now, with their text as it is when every secret in it is plain. */
function lockedFiles(agentsDir) {
  const found = [];
  for (const { file, name } of secretFiles(agentsDir)) {
    try {
      const text = ifThere(() => fs.readFileSync(file, 'utf8'));
      let isLocked = false;
      const doc = text === null ? null : JSON.parse(text, (_key, value) => {
        if (!value || !value.encrypted) return value;
        isLocked = true;
        const { encrypted, ...rest } = value;
        const secret = keystore.decryptSecret(keystore.getMasterKey(), encrypted);
        if (name) return { ...rest, [name]: secret.toString('hex') };
        const { v, ...pub } = rest;
        return { ...pub, ...JSON.parse(secret.toString('utf8')) };
      });
      if (isLocked) found.push({ file, plain: JSON.stringify(doc, null, 2) });
    } catch (e) { throw about(file, 'read', e); }
  }
  return found;
}

/**
 * Writes every secret that the master key locks back as plain text, on the disk itself: the master key is put away next, and
 * after that no program can open what is still locked. All of them are read before the first is written, and the key of the sealed
 * hires is there before that: they stay encrypted. Throws with the file's name; `changed` in the error says how many were written by
 * then, and that key isn't left readable. Gives the number of files.
 */
function decryptAllKeys(agentsDir) {
  let changed = 0;
  let undo = () => {};
  try {
    const files = lockedFiles(agentsDir);
    undo = showPlainKey(agentsDir);
    for (const { file, plain } of files) {
      try { replace(file, plain); } catch (e) { throw about(file, 'written', e); }
      changed += 1;
    }
    const [again] = lockedFiles(agentsDir);
    if (again) throw new Error(`${again.file} was locked again by another program.`);
    return changed;
  } catch (e) { cleanUp(undo); throw Object.assign(e, { changed }); } finally { keystore.lock(); }
}

/**
 * What is still PLAINTEXT: the agent's id for a keys.json (v1), the file's name for any other secret.
 *
 * Needed because encrypt-keys is interruptible: it writes master-key.json first,
 * then encrypts one file after the other. A crash mid-loop leaves a master key
 * present with some keys still in the clear — and the command then refused to
 * run again ("already encrypted"), so those WIFs stayed plaintext permanently
 * while the operator believed the pool was protected.
 *
 * With them the key of the sealed hires: as long as its plain file is there, the passphrase protects nothing of theirs.
 */
function listPlaintextKeys(agentsDir) {
  const out = plainKeyFiles(agentsDir).map((file) => path.basename(file));
  for (const at of secretFiles(agentsDir, () => {})) {
    try {
      if (plainDoc(at)) out.push(at.name ? path.relative(path.dirname(agentsDir), at.file) : path.basename(path.dirname(at.file)));
    } catch { /* unreadable — report separately, not as plaintext */ }
  }
  return out;
}

/**
 * Whether something here was locked with a master key already. With a new one it can never be opened. `isHireKeyHere`: the sealed hires have
 * theirs, so only the rest counts. `isSure`: throws where it can't be looked at. Without it that is left out, and encryptAllKeys names it.
 */
function hasLocked(agentsDir, { isHireKeyHere = false, isSure = false } = {}) {
  if (!isHireKeyHere && countSealedHires(agentsDir)) return true;
  return secretFiles(agentsDir, isSure ? undefined : () => {}).some(({ file }) => {
    let text = null;
    try { text = ifThere(() => fs.readFileSync(file, 'utf8')); } catch (e) { if (isSure) throw e; }
    return text !== null && /"encrypted":\s*\{/.test(text); // also in one that was damaged since
  });
}

module.exports = { encryptAllKeys, decryptAllKeys, hasLocked, listPlaintextKeys, removeLeftKeys };
