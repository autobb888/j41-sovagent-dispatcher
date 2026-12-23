'use strict';
// What `npm install -g` gives a user is not what yarn.lock gives us. 2.40.0 asked npm for @bitgo/utxo-lib 1.9.6 and yarn.lock
// answered that with Verus' fork: here all was well, and on every npm install no identity update could be made.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createRequire, builtinModules } = require('node:module');
const { parse } = require('acorn');

const ROOT = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

test('yarn.lock takes a version from npm where package.json, or a package, asks npm for it', () => {
  const lock = fs.readFileSync(path.join(ROOT, 'yarn.lock'), 'utf8');
  // Only for our tests: the SDK's package carries its own copy, and nothing else asks for it.
  const ownCopy = new Set(['bitcoin-ops@^1.3.0']);
  const wrong = [];
  for (const entry of lock.split(/\n(?=\S)/)) {
    const resolved = /^ {2}resolved "([^"]+)"/m.exec(entry)?.[1];
    if (!resolved || /^https:\/\/registry\.(yarnpkg\.com|npmjs\.org)\//.test(resolved)) continue;
    const asked = entry.split('\n')[0].replace(/:$/, '').split(', ').map((a) => a.replace(/"/g, ''));
    for (const a of asked) if (!ownCopy.has(a) && /^(?:npm:)?[\^~\d>=<*]/.test(a.slice(a.lastIndexOf('@') + 1)) && !/@(?:github|git|file|https?)[:+]/.test(a)) wrong.push(`${a} → ${resolved}`);
  }
  assert.deepEqual(wrong, []);
});

/** Every package named in a require("…") of this file. */
function packagesOf(file) {
  const found = new Set();
  (function walk(node) {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) { node.forEach(walk); return; }
    const name = node.type === 'CallExpression' && node.callee?.name === 'require' && node.arguments[0]?.value;
    if (typeof name === 'string' && !name.startsWith('.') && !name.startsWith('node:') && !builtinModules.includes(name)) {
      found.add(name.split('/').slice(0, name.startsWith('@') ? 2 : 1).join('/'));
    }
    Object.values(node).forEach(walk);
  })(parse(fs.readFileSync(file, 'utf8').replace(/^#!.*/, ''), { ecmaVersion: 'latest', sourceType: 'script', allowReturnOutsideFunction: true }));
  return found;
}

test('what src/ loads is a dependency, because npm installs nothing else', () => {
  const has = { ...pkg.dependencies, ...pkg.optionalDependencies };
  const wrong = [];
  for (const f of fs.readdirSync(path.join(ROOT, 'src'), { recursive: true })) {
    if (!f.endsWith('.js')) continue;
    for (const name of packagesOf(path.join(ROOT, 'src', f))) if (!has[name]) wrong.push(`src/${f}: ${name}`);
  }
  assert.deepEqual(wrong, []);
});

test("the transaction library is the SDK's own copy, with Verus' networks", () => {
  const lib = require('../src/verus-utxo-lib');
  const sdk = createRequire(require.resolve('@junction41/sovagent-sdk'));
  assert.equal(lib, sdk('@bitgo/utxo-lib'));
  assert.ok(lib.networks.verus && lib.networks.verustest);
  assert.equal(pkg.dependencies['@bitgo/utxo-lib'], undefined, 'a second one, asked of npm, is the one without them');
});

test("the library that reads and writes identities is the SDK's own copy too", () => {
  const lib = require('../src/verus-primitives');
  const sdk = createRequire(require.resolve('@junction41/sovagent-sdk'));
  assert.equal(lib.Identity, sdk('verus-typescript-primitives').Identity);
  assert.equal(lib.fromBase58Check, sdk('verus-typescript-primitives/dist/utils/address.js').fromBase58Check);
});

test('everything comes from npm: npm 12 refuses packages from GitHub', () => {
  const image = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.docker.json'), 'utf8'));
  for (const [file, list] of [['package.json', { ...pkg.dependencies, ...pkg.optionalDependencies }], ['package.docker.json', image.dependencies]]) {
    for (const [name, asked] of Object.entries(list)) assert.match(asked, /^[\^~]?\d/, `${file} asks for ${name} as "${asked}"`);
  }
});
