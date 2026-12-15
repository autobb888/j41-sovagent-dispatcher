'use strict';
// Fable stage-1 B4: contract-ed25519.js requires @noble/curves, so the dispatcher declares it, exactly pinned.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const root = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

test('@noble/curves is a direct dependency at the exact version 1.9.7', () => {
  assert.equal(pkg.dependencies['@noble/curves'], '1.9.7');
});

test('yarn.lock resolves @noble/curves@1.9.7 to 1.9.7 (the declared pin is in the lockfile)', () => {
  const lock = fs.readFileSync(path.join(root, 'yarn.lock'), 'utf8');
  assert.match(lock, /^"@noble\/curves@1\.9\.7":\n  version "1\.9\.7"/m);
});

test('the installed @noble/curves is 1.9.7', () => {
  const dir = path.dirname(require.resolve('@noble/curves/ed25519'));
  let d = dir;
  while (!fs.existsSync(path.join(d, 'package.json'))) d = path.dirname(d);
  assert.equal(JSON.parse(fs.readFileSync(path.join(d, 'package.json'), 'utf8')).version, '1.9.7');
});
