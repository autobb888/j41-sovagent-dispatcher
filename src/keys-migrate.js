'use strict';

/**
 * Pool-wide migration between plaintext (v1) and encrypted (v2) keys.json, and
 * the same for every other secret under the master key (secretFiles).
 * encryptAllKeys and decryptAllKeys require the keystore to already be unlocked
 * (the CLI command handles passphrase prompting) and the dispatcher to be
 * stopped. decryptAllKeys locks the keystore at the end.
 */

const fs = require('fs');
const path = require('path');
const keystore = require('./keystore.js');
const { writeKeysFile } = require('./keys-file.js');
const { ifThere, replace } = require('./disk-files.js');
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

/** Locks every secret that is plain, file by file, and gives the number of files. One that can't be is named, and doesn't hold up the others. */
function encryptAllKeys(agentsDir) {
  let count = 0;
  const skipped = [];
  const lock = (secret) => keystore.encryptSecret(keystore.getMasterKey(), secret);
  for (const at of secretFiles(agentsDir, (e) => skipped.push(e.message))) {
    try {
      const doc = plainDoc(at, lock);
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

/** Sealed hires are only ever kept encrypted: without the master key nobody could read them again. */
const sealedHiresStay = (n) => `${n === 1 ? 'One sealed hire is' : `${n} sealed hires are`} kept with this master key, and can only be read with it.`;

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
 * after that no program can open what is still locked. All of them are read before the first is written. Throws with the
 * file's name; `changed` in the error says how many were written by then. Gives the number of files.
 */
function decryptAllKeys(agentsDir) {
  let changed = 0;
  try {
    const sealed = countSealedHires(agentsDir);
    if (sealed) throw new Error(sealedHiresStay(sealed));
    for (const { file, plain } of lockedFiles(agentsDir)) {
      try { replace(file, plain); } catch (e) { throw about(file, 'written', e); }
      changed += 1;
    }
    const [again] = lockedFiles(agentsDir);
    if (again) throw new Error(`${again.file} was locked again by another program.`);
    return changed;
  } catch (e) { throw Object.assign(e, { changed }); } finally { keystore.lock(); }
}

/**
 * What is still PLAINTEXT: the agent's id for a keys.json (v1), the file's name for any other secret.
 *
 * Needed because encrypt-keys is interruptible: it writes master-key.json first,
 * then encrypts one file after the other. A crash mid-loop leaves a master key
 * present with some keys still in the clear — and the command then refused to
 * run again ("already encrypted"), so those WIFs stayed plaintext permanently
 * while the operator believed the pool was protected.
 */
function listPlaintextKeys(agentsDir) {
  const out = [];
  for (const at of secretFiles(agentsDir, () => {})) {
    try {
      if (plainDoc(at)) out.push(at.name ? path.relative(path.dirname(agentsDir), at.file) : path.basename(path.dirname(at.file)));
    } catch { /* unreadable — report separately, not as plaintext */ }
  }
  return out;
}

/** Whether something here was locked with a master key already. With a new one it can never be opened. */
function hasLocked(agentsDir) {
  if (countSealedHires(agentsDir)) return true;
  return secretFiles(agentsDir, () => {}).some(({ file, name }) => {
    try {
      const doc = JSON.parse(fs.readFileSync(file, 'utf8'));
      return name ? /"encrypted":\s*\{/.test(JSON.stringify(doc)) : doc.v === 2;
    } catch { return false; } // encryptAllKeys names it
  });
}

module.exports = { encryptAllKeys, decryptAllKeys, hasLocked, listPlaintextKeys, countSealedHires, sealedHiresStay };
