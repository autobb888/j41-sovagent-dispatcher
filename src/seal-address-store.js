'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { needsKey } = require('./data-purchase-files');
const { ifThere, makeFolder, create, replace } = require('./disk-files');
const keystore = require('./keystore');

const SEED_NAME = 'seal-seed.json';

function jobKeyName(jobId) {
  if (!/^[0-9a-f-]{36}$/i.test(String(jobId || ''))) {
    const err = new Error('Job id is not a uuid');
    err.code = 'SEAL_JOB';
    throw err;
  }
  return `seal-${jobId}.json`;
}

function writeNew(file, obj) {
  const body = JSON.stringify(obj);
  const fd = fs.openSync(file, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, body);
  } finally {
    fs.closeSync(fd);
  }
  fs.chmodSync(file, 0o600);
}

const seedFile = (agentDir) => path.join(agentDir, SEED_NAME);
const isSeed = (hex) => /^[0-9a-f]{64}$/i.test(hex || '');

/** The secret, or null if there is none. Throws when it is there and can't be used: no other may take its place. */
function readSeed(agentDir) {
  const file = seedFile(agentDir);
  const text = ifThere(() => fs.readFileSync(file, 'utf8'));
  if (text === null) return null;
  let hex = null;
  try {
    const { v, seedHex, encrypted } = JSON.parse(text);
    if (v === 1) hex = encrypted ? keystore.decryptSecret(keystore.getMasterKey(), encrypted).toString('hex') : seedHex;
  } catch (e) {
    if (e.code === 'ELOCKED') throw e;
  }
  if (!isSeed(hex)) throw Object.assign(new Error(`${file} is damaged. Put it back from a backup`), { code: 'SEAL_SEED' });
  return Buffer.from(hex, 'hex');
}

/**
 * The secret that the keys for what this agent gets are made from. It is written once, encrypted if the keystore is
 * unlocked, as the other secrets are. Nobody can make it again, so it isn't replaced while a purchase needs the one before.
 */
function ensureSeed(agentDir) {
  const there = readSeed(agentDir);
  if (there) return there;
  if (needsKey(agentDir)) {
    throw Object.assign(new Error(`${seedFile(agentDir)} is missing, and what this agent bought only opens with it. Put it back from a backup. `
      + 'If there is none, move the folder data-purchases beside it away, and order again'), { code: 'SEAL_SEED_MISSING' });
  }
  makeFolder(agentDir);
  const seed = crypto.randomBytes(32);
  const secret = keystore.isUnlocked() ? { encrypted: keystore.encryptSecret(keystore.getMasterKey(), seed) } : { seedHex: seed.toString('hex') };
  return create(seedFile(agentDir), JSON.stringify({ v: 1, ...secret })) ? seed : readSeed(agentDir);
}

/** Reads an encrypted secret now, and returns what writes it plain: for decrypt-keys. */
function plainSeed(agentDir) {
  const seed = readSeed(agentDir);
  return () => { if (seed) replace(seedFile(agentDir), JSON.stringify({ v: 1, seedHex: seed.toString('hex') })); };
}

/**
 * Store the viewing key once. A second call for the same job keeps the first
 * address. The returned object has no viewing key.
 */
function storeJobKey(agentDir, jobId, addressHex, ivk) {
  if (!/^[0-9a-fA-F]{86}$/.test(String(addressHex || ''))) {
    const err = new Error('Seal address must be 86 hex characters');
    err.code = 'SEAL_ADDRESS';
    throw err;
  }
  if (!Buffer.isBuffer(ivk) || ivk.length !== 32) {
    const err = new Error('Seal viewing key was not 32 bytes');
    err.code = 'SEAL_IVK';
    throw err;
  }
  fs.mkdirSync(agentDir, { recursive: true });
  const file = path.join(agentDir, jobKeyName(jobId));
  if (fs.existsSync(file)) {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return { path: file, created: false, addressHex: parsed.addressHex };
  }
  writeNew(file, { v: 1, addressHex, ivkHex: ivk.toString('hex') });
  return { path: file, created: true, addressHex };
}

module.exports = {
  SEED_NAME,
  ensureSeed,
  plainSeed,
  storeJobKey,
};
