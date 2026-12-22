'use strict';
// Stage 1C Task 2: the dispatcher runs the SDK build that carries seal-v2 and stage 1B's contract pieces (map §2, M2).
// That build is a packed tarball under vendor/, testnet only; a publish is refused while any SDK dependency is a
// file: one.
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SDK = '@junction41/sovagent-sdk/dist';
const seal = require(`${SDK}/crypto/seal-v2/index.js`);
const BUYER = 'iG711VyeYrRLBWoH88yMQuB6XFrB6TY2Km';
const SELLER = 'iPiVpd42L8USkzhvXNttuQCgioesR3Xf9x';

test('seal-v2 exports the suite the contract engines use', () => {
  for (const name of ['wrapSecret', 'unwrapSecret', 'sealFrame', 'openFrame', 'verifyFrank', 'ReplayWindow', 'generateSealKeys', 'deriveDirectionKeys']) {
    assert.equal(typeof seal[name], 'function', name);
  }
});

test("stage 1B's terms, texts, wire forms and units resolve from the same build", () => {
  const terms = require(`${SDK}/contracts/terms.js`);
  const texts = require(`${SDK}/signing/contract-messages.js`);
  const wire = require(`${SDK}/contracts/wire.js`);
  const units = require(`${SDK}/contracts/units.js`);
  for (const [mod, names] of [
    [terms, ['parseContractTerms', 'termsHash']],
    [texts, ['buildContractText', 'buildContractAcceptText', 'buildContractFullText', 'buildContractTopupText', 'buildContractPauseText',
      'buildContractEndText', 'buildContractCheckpointText', 'buildContractStatementText', 'buildContractNotServedText',
      'buildKeyBindingText', 'buildFreshnessText', 'contractRef']],
    [wire, ['encodeWrap', 'decodeWrap', 'wrapHash', 'encodeSealPublicKey', 'decodeSealPublicKey']],
    [units, ['countUnits']],
  ]) for (const n of names) assert.equal(typeof mod[n], 'function', n);
  assert.deepEqual(units.countUnits('j41-utf8-4', [{ role: 'user', content: 'abcdefgh' }], 'abcde'), { unitsIn: 2, unitsOut: 2 });
});

test('a wrap round trip and a frame round trip work in the dispatcher process', async () => {
  const me = await seal.generateSealKeys(new Uint8Array(randomBytes(32)), { fromIAddr: BUYER, toIAddr: SELLER, index: 0 });
  const ctx = { jobRef: 'contract-1', senderIAddr: BUYER, recipientIAddr: SELLER, recipientKeyId: me.pub.keyId, purpose: 'contract-key' };
  const S = new Uint8Array(randomBytes(32));
  const w = await seal.wrapSecret(S, me.pub, ctx);
  assert.deepEqual(Buffer.from(await seal.unwrapSecret(w, me, ctx)), Buffer.from(S));

  const { ed25519 } = require('@noble/curves/ed25519');
  const keys = seal.deriveDirectionKeys(S);
  const signSecret = new Uint8Array(randomBytes(32));
  const header = { channel: 'contract-1', dir: 'b2s', seq: 0, requestId: 'req-0' };
  const f = seal.sealFrame({ key: keys.b2s, signSecret, header, plaintext: Buffer.from('question') });
  const opened = seal.openFrame(seal.decodeFrame(seal.encodeFrame(f)), {
    key: keys.b2s, senderPub: ed25519.getPublicKey(signSecret), window: new seal.ReplayWindow(64), expect: { channel: 'contract-1', dir: 'b2s' },
  });
  assert.equal(Buffer.from(opened.plaintext).toString(), 'question');
});

test('the SDK is one exact version from npm, or a packed file of vendor/, and a publish is refused while it is that', () => {
  const pkg = require('../package.json');
  const spec = pkg.dependencies['@junction41/sovagent-sdk'];
  assert.match(spec, /^(\d+\.\d+\.\d+|file:vendor\/.+\.tgz)$/);
  assert.match(pkg.scripts.prepublishOnly, /scripts\/no-file-deps\.js/);
  const guard = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'no-file-deps.js')], { encoding: 'utf8' });
  assert.equal(guard.status, spec.startsWith('file:') ? 1 : 0);
  if (guard.status) assert.match(guard.stderr, /@junction41\/sovagent-sdk/);
});

test('the guard refuses a link: or file: spec in optional and peer dependencies too', () => {
  const guard = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'no-file-deps.js')], {
    encoding: 'utf8', env: { ...process.env, NO_FILE_DEPS_PACKAGE_JSON: JSON.stringify({ dependencies: { a: '1.2.3' }, optionalDependencies: { b: 'link:../b' }, peerDependencies: { c: 'file:../c' } }) },
  });
  assert.notEqual(guard.status, 0);
  assert.match(guard.stderr, /b \(optionalDependencies: link:\.\.\/b\)/);
  assert.match(guard.stderr, /c \(peerDependencies: file:\.\.\/c\)/);
});

test('the guard passes a package whose dependencies are all from the registry', () => {
  const guard = spawnSync(process.execPath, [path.join(__dirname, '..', 'scripts', 'no-file-deps.js')], {
    encoding: 'utf8', env: { ...process.env, NO_FILE_DEPS_PACKAGE_JSON: JSON.stringify({ dependencies: { a: '1.2.3' }, optionalDependencies: { b: '^2.0.0' } }) },
  });
  assert.equal(guard.status, 0, guard.stderr);
});
