'use strict';

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { readStoredZip, PACKAGE_FILENAME } = require('./delivery-package');

const LIB_URL = pathToFileURL(path.join(__dirname, 'vendor', 'veruszsupportlib', 'index.mjs')).href;

function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function loadViewingKey(agentDir, jobId) {
  if (!/^[0-9a-f-]{36}$/i.test(String(jobId || ''))) throw fail('SEAL_JOB', 'Job id is not a uuid.');
  const file = path.join(agentDir, `seal-${jobId}.json`);
  if (!fs.existsSync(file)) throw fail('SEAL_KEY_MISSING', 'No viewing key is stored for this job.');
  const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
  const ivk = Buffer.from(parsed && parsed.ivkHex ? parsed.ivkHex : '', 'hex');
  if (ivk.length !== 32) throw fail('SEAL_IVK', 'The stored viewing key was not 32 bytes.');
  return ivk;
}

function readDescriptor(buf) {
  const { DataDescriptor } = require('verus-typescript-primitives');
  const dd = new DataDescriptor();
  dd.fromBuffer(buf);
  if (!dd.hasEncryptedData() || !dd.hasEPK() || dd.ivk || dd.ssk) {
    throw fail('SEAL_DESCRIPTOR', 'seal.bin is not an opaque descriptor.');
  }
  return { objectdata: Buffer.from(dd.objectdata), epk: Buffer.from(dd.epk) };
}

// Jubjub's base field modulus.
const JUBJUB_Q = BigInt('0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001');

// The y-coordinates of Jubjub's eight small-order points (8P = identity).
// A ciphertext whose epk is one of these opens under any viewing key, so a
// party that only serves the file could forge one the buyer's key accepts.
// Both sign bits are refused for each y.
const SMALL_ORDER_Y_HEX = [
  '0000000000000000000000000000000000000000000000000000000000000000',
  '0000000000000000000000000000000000000000000000000000000000000001',
  '2a94e9a11036e51a1c98a7d25c54659ec2b6b5720c79b75d00f2df96100b6924',
  '4958bdb21966982e16a13035ad4d72669106ee90f384a4a1ff0d2068eff496dd',
  '73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000000',
];
const SMALL_ORDER_Y = new Set(SMALL_ORDER_Y_HEX.map((h) => BigInt('0x' + h)));

/** Refuse an epk that is non-canonical (y >= q) or a small-order point. */
function assertSafeEpk(epk) {
  if (!Buffer.isBuffer(epk) || epk.length !== 32) throw fail('SEAL_EPK', 'seal.bin has an epk that is not 32 bytes.');
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(i === 31 ? epk[i] & 0x7f : epk[i]);
  if (y >= JUBJUB_Q) throw fail('SEAL_EPK', 'seal.bin has a non-canonical epk.');
  if (SMALL_ORDER_Y.has(y)) throw fail('SEAL_EPK', 'seal.bin has a small-order epk; refusing it.');
}

/**
 * Read delivery.zip from outDir, require its sha256 to be the delivery hash
 * the seller signed, and return the seal.bin inside it. A loose seal.bin
 * beside the zip is never read.
 */
function readVerifiedSeal(outDir, signedHash) {
  const expected = String(signedHash || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(expected)) {
    throw fail('SEAL_NO_SIGNED_HASH', 'The job has no signed delivery hash; refusing to open.');
  }
  const zipPath = path.join(outDir, PACKAGE_FILENAME);
  if (!fs.existsSync(zipPath)) {
    throw fail('SEAL_PACKAGE_MISSING', `${PACKAGE_FILENAME} is not in --out. Fetch the job's artifacts first.`);
  }
  const zip = fs.readFileSync(zipPath);
  const actual = crypto.createHash('sha256').update(zip).digest('hex');
  if (actual !== expected) {
    throw fail('SEAL_HASH_MISMATCH', `${PACKAGE_FILENAME} is not the package the seller signed.`);
  }
  let entries;
  try {
    entries = readStoredZip(zip);
  } catch (e) {
    throw fail('SEAL_PACKAGE', `${PACKAGE_FILENAME} could not be read.`);
  }
  const names = entries.map((entry) => entry.name).sort();
  if (names.length !== 2 || names[0] !== 'README.txt' || names[1] !== 'seal.bin') {
    throw fail('SEAL_PACKAGE', `${PACKAGE_FILENAME} is not a sealed package (README.txt and seal.bin).`);
  }
  return entries.find((entry) => entry.name === 'seal.bin').data;
}

function safeJoin(root, entryName) {
  const parts = String(entryName || '').replace(/\\/g, '/').split('/');
  if (!parts.length || parts.some((part) => !part || part === '.' || part === '..')) {
    throw fail('SEAL_BAD_NAME', 'Refusing a zip entry that leaves --out.');
  }
  const dest = path.resolve(root, ...parts);
  const prefix = root.endsWith(path.sep) ? root : root + path.sep;
  if (!dest.startsWith(prefix)) throw fail('SEAL_BAD_NAME', 'Refusing a zip entry that leaves --out.');
  return dest;
}

/**
 * Decrypt the seal.bin inside delivery.zip with the viewing key stored for
 * this job. delivery.zip must hash to `signedHash`, the delivery hash in the
 * seller's signed J41-DELIVER message. Writes the inner zip and its entries.
 * The returned object has no key.
 */
async function openSealedPackage({ agentDir, jobId, outDir, signedHash }) {
  if (!/^[0-9a-f-]{36}$/i.test(String(jobId || ''))) throw fail('SEAL_JOB', 'Job id is not a uuid.');
  const { objectdata, epk } = readDescriptor(readVerifiedSeal(outDir, signedHash));
  assertSafeEpk(epk);
  const ivk = loadViewingKey(agentDir, jobId);
  const { webcrypto } = require('node:crypto');
  if (!globalThis.crypto) globalThis.crypto = webcrypto;
  const lib = await import(LIB_URL);
  let plain;
  try {
    plain = Buffer.from(lib.decryptData({
      ivk: new Uint8Array(ivk),
      epk: new Uint8Array(epk),
      objectdata: new Uint8Array(objectdata),
    }));
  } finally {
    ivk.fill(0);
  }
  const root = path.resolve(outDir);
  fs.mkdirSync(root, { recursive: true });
  const innerName = 'inner.zip';
  fs.writeFileSync(path.join(root, innerName), plain);
  const entries = readStoredZip(plain);
  const names = [];
  for (const entry of entries) {
    const dest = safeJoin(root, entry.name);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, entry.data);
    names.push(entry.name);
  }
  return {
    ok: true,
    code: 'SEAL_OPENED',
    jobId,
    out: root,
    innerZip: innerName,
    files: names,
  };
}

module.exports = {
  openSealedPackage,
  SMALL_ORDER_Y_HEX,
};
