'use strict';

/**
 * Pool-wide migration between plaintext (v1) and encrypted (v2) keys.json.
 * All functions require the keystore to already be unlocked (the CLI command
 * handles passphrase prompting). decryptAllKeys does it for every other secret
 * under the master key too, and locks the keystore at the end.
 */

const fs = require('fs');
const path = require('path');
const keystore = require('./keystore.js');
const { writeKeysFile } = require('./keys-file.js');
const { ifThere, replace } = require('./disk-files.js');

function listAgentDirs(agentsDir) {
  if (!fs.existsSync(agentsDir)) return [];
  return fs.readdirSync(agentsDir).filter((id) => fs.existsSync(path.join(agentsDir, id, 'keys.json')));
}

function encryptAllKeys(agentsDir) {
  let count = 0;
  const skipped = [];
  for (const id of listAgentDirs(agentsDir)) {
    const p = path.join(agentsDir, id, 'keys.json');
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch (e) {
      // One unreadable file must not abort the loop. It used to throw uncaught,
      // stopping mid-pool — which in the new-passphrase path manufactured the
      // exact half-encrypted state this function exists to repair, and in the
      // resume path left every agent sorted after it plaintext forever, with a
      // stack trace as the only explanation.
      skipped.push(`${id} (${e.message})`);
      continue;
    }
    if (raw.v === 2) continue; // already encrypted
    writeKeysFile(p, raw); // keystore unlocked → writes v2
    count++;
  }
  if (skipped.length) {
    console.error(`⚠️  ${skipped.length} key file(s) could NOT be read and remain unencrypted:`);
    for (const s of skipped) console.error(`     ${s}`);
    console.error('   Fix or remove them, then re-run encrypt-keys to finish the pool.');
  }
  return count;
}

/** An error that names its file. */
const about = (file, what, e) => new Error(`${file} can't be ${what} (${e.message}).`);
const namesIn = (folder) => {
  try { return ifThere(() => fs.readdirSync(folder)) || []; } catch (e) { throw about(folder, 'read', e); }
};

/**
 * Every file with secrets that the master key locks (keystore.encryptSecret), and what its store calls one that is plain;
 * keys.json has its own form. One that is missing here can never be opened again after decrypt-keys.
 */
function secretFiles(agentsDir) {
  const files = [{ file: path.join(path.dirname(agentsDir), 'harnesses.json'), name: 'hex' }];
  for (const id of namesIn(agentsDir)) {
    const at = (...names) => path.join(agentsDir, id, ...names);
    files.push({ file: at('keys.json') }, { file: at('seal-seed.json'), name: 'seedHex' }, { file: at('intake-keys.json'), name: 'secretHex' });
    for (const f of namesIn(at('contracts'))) if (/^[0-9a-f]{64}\.json$/.test(f)) files.push({ file: at('contracts', f), name: 'hex' });
  }
  return files;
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
 * Writes every secret that the master key locks back as plain text, on the disk itself: the master key is deleted next, and
 * after that nobody can open what is still locked. All of them are read before the first is written. Throws with the
 * file's name; `changed` in the error says how many were written by then. Gives the number of files.
 */
function decryptAllKeys(agentsDir) {
  let changed = 0;
  try {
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
 * Agent ids whose keys.json is still PLAINTEXT (v1).
 *
 * Needed because encrypt-keys is interruptible: it writes master-key.json first,
 * then re-encrypts each agent in turn. A crash mid-loop leaves a master key
 * present with some keys still in the clear — and the command then refused to
 * run again ("already encrypted"), so those WIFs stayed plaintext permanently
 * while the operator believed the pool was protected.
 */
function listPlaintextKeys(agentsDir) {
  const out = [];
  for (const id of listAgentDirs(agentsDir)) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(agentsDir, id, 'keys.json'), 'utf8'));
      if (raw.v !== 2) out.push(id);
    } catch { /* unreadable — report separately, not as plaintext */ }
  }
  return out;
}

module.exports = { listAgentDirs, encryptAllKeys, decryptAllKeys, listPlaintextKeys };
