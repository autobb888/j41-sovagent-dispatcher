'use strict';
/**
 * Owner round (1F): every contract Ed25519 check, on both sides, is @noble/curves 1.9.7 strict (zip215: false). The
 * edge vectors are written by test/fixtures/make-ed25519-vectors.js and copied byte for byte to the backend, whose
 * test pins the same sha256: both sides give each one the same verdict.
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { verifyEd25519 } = require('../src/contract-ed25519.js');

const file = path.join(__dirname, 'fixtures', 'contract-ed25519-vectors.json');
const raw = fs.readFileSync(file);
const V = JSON.parse(raw.toString('utf8'));
const B = (h) => Buffer.from(h, 'hex');

test('the edge vectors are the ones the backend pins', () => {
  assert.equal(crypto.createHash('sha256').update(raw).digest('hex'), '919f3886c9d0238b19260b22ec057414455a50966c6474376c4c33ea4db5358c');
});

test('the check is noble 1.9.7, the version the SDK pins and the backend installs', () => {
  const pkg = path.join(path.dirname(require.resolve('@noble/curves/ed25519')), 'package.json');
  assert.equal(JSON.parse(fs.readFileSync(pkg, 'utf8')).version, '1.9.7');
});

for (const v of V) {
  test(`${v.name} gives ${v.strict}`, () => {
    assert.equal(verifyEd25519(B(v.sig), B(v.msg), B(v.pub)), v.strict);
  });
}

test('the vectors hold cases noble\'s default (zip215) accepts and the strict check refuses', () => {
  assert.deepEqual(V.filter((v) => v.permissive && !v.strict).map((v) => v.name).sort(),
    ['identity_key', 'noncanonical_identity_key', 'noncanonical_r', 'order8_key']);
});

test('malformed lengths and non-bytes are refused, not thrown', () => {
  const ok = V.find((v) => v.name === 'valid');
  assert.equal(verifyEd25519(B(ok.sig).subarray(1), B(ok.msg), B(ok.pub)), false);
  assert.equal(verifyEd25519(B(ok.sig), B(ok.msg), B(ok.pub).subarray(1)), false);
  assert.equal(verifyEd25519('not bytes', B(ok.msg), B(ok.pub)), false);
});

test('every Ed25519 check in the contract code goes through the strict helper', () => {
  const src = path.join(__dirname, '..', 'src');
  const hits = [];
  for (const f of fs.readdirSync(src).filter((n) => n.endsWith('.js') && n !== 'contract-ed25519.js')) {
    const text = fs.readFileSync(path.join(src, f), 'utf8');
    if (/ed25519\.verify\s*\(/.test(text)) hits.push(f);
  }
  assert.deepEqual(hits, [], 'a direct ed25519.verify takes noble\'s default (zip215: true)');
  const serve = fs.readFileSync(path.join(src, 'access-contract-serve.js'), 'utf8');
  const buyer = fs.readFileSync(path.join(src, 'access-contract-buyer.js'), 'utf8');
  assert.equal((serve.match(/verifyEd25519\(/g) || []).length, 1, 'the seller checks the buyer\'s checkpoint signature');
  assert.equal((buyer.match(/verifyEd25519\(/g) || []).length, 4, 'the buyer checks the seller\'s three countersignatures and its statement');
});
