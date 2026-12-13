'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { buildStoredZip, readStoredZip } = require('../src/delivery-package');
const { sealOuterZip, descriptorBytes } = require('../src/seal-package');
const { storeJobKey } = require('../src/seal-address-store');
const { openSealedPackage, SMALL_ORDER_Y_HEX } = require('../src/seal-open');

const JOB_ID = '7f74d5d3-13c2-49c0-9024-a405ad7319b4';
const Q = BigInt('0x73eda753299d7d483339d80809a1d80553bda402fffe5bfeffffffff00000001');

async function fixture(innerText = 'the maple sentence') {
  const { webcrypto } = require('node:crypto');
  if (!globalThis.crypto) globalThis.crypto = webcrypto;
  const { pathToFileURL } = require('url');
  const { z_getEncryptionAddress } = await import(pathToFileURL(path.join(__dirname, '../src/vendor/veruszsupportlib/index.mjs')).href);
  const keys = z_getEncryptionAddress({
    seed: Uint8Array.from({ length: 32 }, (_, i) => i + 1),
    fromId: new Uint8Array(20).fill(2),
    toId: new Uint8Array(20).fill(3),
    encryptionIndex: 0,
    returnSecret: false,
  });
  const addressHex = Buffer.from(keys.address).toString('hex');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'j41-open-'));
  const out = path.join(dir, 'out');
  fs.mkdirSync(out);
  storeJobKey(dir, JOB_ID, addressHex, Buffer.from(keys.ivk));
  const inner = buildStoredZip([{ name: 'answer.txt', data: Buffer.from(innerText) }]);
  const pkg = await sealOuterZip(inner, addressHex);
  return { dir, out, addressHex, outer: pkg.body, signedHash: pkg.hash };
}

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/** A delivery.zip whose seal.bin carries the given 32-byte epk. */
function zipWithEpk(epk) {
  const seal = descriptorBytes(Buffer.alloc(64, 7), epk);
  return buildStoredZip([
    { name: 'README.txt', data: Buffer.from('sealed') },
    { name: 'seal.bin', data: seal },
  ]);
}

function yEncoding(y, signBit) {
  const b = Buffer.alloc(32);
  let v = y;
  for (let i = 0; i < 32; i++) { b[i] = Number(v & 0xffn); v >>= 8n; }
  if (signBit) b[31] |= 0x80;
  return b;
}

test('seal-open opens the signed delivery.zip and does not return the viewing key', async () => {
  const f = await fixture();
  fs.writeFileSync(path.join(f.out, 'delivery.zip'), f.outer);
  const result = await openSealedPackage({ agentDir: f.dir, jobId: JOB_ID, outDir: f.out, signedHash: f.signedHash });
  assert.equal(result.code, 'SEAL_OPENED');
  assert.deepEqual(result.files, ['answer.txt']);
  assert.equal(fs.readFileSync(path.join(f.out, 'answer.txt'), 'utf8'), 'the maple sentence');
  const onDisk = JSON.parse(fs.readFileSync(path.join(f.dir, `seal-${JOB_ID}.json`), 'utf8'));
  assert.equal(JSON.stringify(result).includes(onDisk.ivkHex), false);
});

test('seal-open refuses without the signed delivery hash', async () => {
  const f = await fixture();
  fs.writeFileSync(path.join(f.out, 'delivery.zip'), f.outer);
  await assert.rejects(openSealedPackage({ agentDir: f.dir, jobId: JOB_ID, outDir: f.out }), { code: 'SEAL_NO_SIGNED_HASH' });
});

test('seal-open refuses when delivery.zip is missing, even with a loose seal.bin', async () => {
  const f = await fixture();
  const loose = readStoredZip(f.outer).find((e) => e.name === 'seal.bin').data;
  fs.writeFileSync(path.join(f.out, 'seal.bin'), loose);
  await assert.rejects(openSealedPackage({ agentDir: f.dir, jobId: JOB_ID, outDir: f.out, signedHash: f.signedHash }), { code: 'SEAL_PACKAGE_MISSING' });
});

test('seal-open refuses a delivery.zip whose sha256 is not the signed hash', async () => {
  const f = await fixture();
  const other = await fixture('a substituted answer');
  fs.writeFileSync(path.join(f.out, 'delivery.zip'), other.outer);
  await assert.rejects(openSealedPackage({ agentDir: f.dir, jobId: JOB_ID, outDir: f.out, signedHash: f.signedHash }), { code: 'SEAL_HASH_MISMATCH' });
});

test('seal-open reads seal.bin from the verified zip, never a loose file beside it', async () => {
  const f = await fixture();
  const other = await fixture('a substituted answer');
  fs.writeFileSync(path.join(f.out, 'delivery.zip'), f.outer);
  fs.writeFileSync(path.join(f.out, 'seal.bin'), readStoredZip(other.outer).find((e) => e.name === 'seal.bin').data);
  await openSealedPackage({ agentDir: f.dir, jobId: JOB_ID, outDir: f.out, signedHash: f.signedHash });
  assert.equal(fs.readFileSync(path.join(f.out, 'answer.txt'), 'utf8'), 'the maple sentence');
});

test('seal-open refuses every small-order epk encoding, with either sign bit', async () => {
  assert.equal(SMALL_ORDER_Y_HEX.length, 5);
  const f = await fixture();
  for (const yHex of SMALL_ORDER_Y_HEX) {
    for (const signBit of [false, true]) {
      const zip = zipWithEpk(yEncoding(BigInt('0x' + yHex), signBit));
      fs.writeFileSync(path.join(f.out, 'delivery.zip'), zip);
      await assert.rejects(
        openSealedPackage({ agentDir: f.dir, jobId: JOB_ID, outDir: f.out, signedHash: sha256(zip) }),
        { code: 'SEAL_EPK' },
        `y=${yHex} sign=${signBit}`,
      );
    }
  }
});

test('seal-open refuses a non-canonical epk (y >= q)', async () => {
  const f = await fixture();
  const zip = zipWithEpk(yEncoding(Q + 5n, false));
  fs.writeFileSync(path.join(f.out, 'delivery.zip'), zip);
  await assert.rejects(
    openSealedPackage({ agentDir: f.dir, jobId: JOB_ID, outDir: f.out, signedHash: sha256(zip) }),
    { code: 'SEAL_EPK' },
  );
});
