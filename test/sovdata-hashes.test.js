'use strict';
/** Stage 3 plan 2 Task 5: the two sets of hashes the shared SovData code is given, and what it makes of them here. */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { buildTree, treeRoot, rowLeaf, saleTerms, saleAmount, saleLines, toHex } = require('@junction41/sovagent-sdk/sovdata');
const { hashes, treeHashes } = require('../src/sovdata-hashes');

test('the hashes are Verus\'s: an independent blake2b gives the same', () => {
  // RFC 7693's "abc" has no personalisation, so this one is Python's: hashlib.blake2b(b'abc', digest_size=32, person=b'VerusDefaultHash').
  assert.equal(toHex(hashes.sha256(Buffer.from('abc'))), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(toHex(hashes.blake2b(Buffer.from('abc'))), '1afb51fc986ddb007ed78fd2ebd0977dd65714c41174981739a88c16f30fd4eb');
});

test('the fast hashes for a tree give what the ordinary ones give, for every length up to three blocks', async () => {
  const fast = await treeHashes();
  for (let n = 0; n <= 385; n++) {
    const b = crypto.randomBytes(n);
    assert.deepEqual(fast.blake2b(b), hashes.blake2b(b), `${n} bytes`);
    assert.deepEqual(fast.sha256(b), hashes.sha256(b), `${n} bytes`);
  }
  const leaves = crypto.randomBytes(1000 * 32);
  const tree = buildTree(leaves, fast);
  assert.deepEqual(tree, buildTree(leaves, hashes));
  assert.deepEqual(treeRoot(tree, 1000, fast), treeRoot(tree, 1000, hashes));
});

test('an answer keeps its bytes when the next one is made', async () => {
  for (const h of [hashes, await treeHashes()]) {
    for (const name of ['sha256', 'blake2b']) {
      const first = h[name](Buffer.from('one'));
      const copy = Buffer.from(first);
      h[name](Buffer.from('two'));
      assert.ok(first instanceof Uint8Array && first.length === 32);
      assert.deepEqual(Buffer.from(first), copy, name);
    }
  }
});

test('the root of 7 and of 15 rows is the one a Verus node worked out', async () => {
  const h = await treeHashes();
  const { answers } = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'sovdata-row-root.json'), 'utf8'));
  assert.equal(answers.length, 2);
  for (const a of answers) {
    const leaves = Buffer.concat(a.rows.map((r) => rowLeaf(Buffer.from(r.message), Buffer.from(r.salt, 'hex'), h)));
    assert.equal(toHex(treeRoot(buildTree(leaves, h), a.rows.length, h)), a.root);
  }
});

// The vendored SDK build still gives the terms of a sale as the other programs have them. The sale itself is plan 3's.
test('the terms of a sale: every golden the four programs share', () => {
  const raw = fs.readFileSync(path.join(__dirname, 'fixtures', 'dataset-terms-goldens.json'));
  assert.equal(crypto.createHash('sha256').update(raw).digest('hex'), '93e92a804e19ebc12550b2ae2f5cf9f4349f9ae1cb5f1dd0910bc3840e9106a2');
  const V = JSON.parse(raw.toString('utf8'));
  assert.deepEqual([V.v2.length, V.v2Refused.length], [37, 119]);
  for (const g of V.v2) {
    const r = saleTerms(g.input, V.records[g.record], hashes);
    assert.deepEqual([r.ok, r.canonical, r.hash], [true, g.canonical, g.hash], g.name);
    assert.deepEqual([saleAmount(r.terms), saleLines(r.terms)], [g.amount, g.lines], g.name);
  }
  for (const g of V.v2Refused) assert.deepEqual(saleTerms(g.input, V.records[g.record], hashes), { ok: false, message: g.message }, g.name);
});
