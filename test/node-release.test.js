'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const r = require('../src/node/release');
const { serve } = require('./helpers/node-server');
const { release, daemon, sha256, SIGNER, STRANGER } = require('./helpers/node-release');

const at = { signer: SIGNER };

test('the newest release, and the file of each system', async (t) => {
  const s = await serve({ '/latest': { location: 'https://github.com/VerusCoin/VerusCoin/releases/tag/v1.3.0-3' }, '/odd': { location: 'https://github.com/VerusCoin/VerusCoin/releases/tag/../../x' }, '/none': { status: 500 } });
  t.after(s.close);
  assert.equal(await r.newest(`${s.url}/latest`), 'v1.3.0-3');
  await assert.rejects(r.newest(`${s.url}/odd`), { code: 'NODE_DOWNLOAD' });
  await assert.rejects(r.newest(`${s.url}/none`), { code: 'NODE_DOWNLOAD' });
  assert.equal(r.fileOf('v1.3.0-3', 'linux-x64'), 'Verus-CLI-Linux-v1.3.0-3-x86_64.tgz');
  assert.equal(r.fileOf('v1.3.0-3', 'linux-arm64'), 'Verus-CLI-Linux-v1.3.0-3-arm64.tgz');
  assert.equal(r.fileOf('v1.3.0-3', 'darwin-arm64'), 'Verus-CLI-MacOS-v1.3.0-3.tgz');
  assert.equal(r.fileOf('v1.3.0-3', 'darwin-x64'), 'Verus-CLI-MacOS-v1.3.0-3.tgz');
  assert.equal(r.fileOf('v1.3.0-3', 'win32-x64'), 'Verus-CLI-Windows-v1.3.0-3.zip');
  assert.equal(r.fileOf('v1.3.0-3', 'linux-ia32'), null);
});

test('which one is newer', () => {
  assert.ok(r.isNewer('v1.3.0-3', 'v1.3.0-2') && r.isNewer('v1.3.0-1', 'v1.3.0') && r.isNewer('v1.3.10', 'v1.3.9-5') && r.isNewer('v2.0.0', 'v1.9.9'));
  assert.ok(!r.isNewer('v1.3.0-3', 'v1.3.0-3') && !r.isNewer('v1.3.0', 'v1.3.0-1') && !r.isNewer('v1.2.18', 'v1.3.0'));
});

test('a good one is opened', async () => {
  const is = await r.checkRelease(await release({ height: 1200 }), at);
  assert.equal(is.height, 1200);
  assert.equal(is.isByHand, false);
});

test('refused: a changed byte, a stranger\'s signature, one older than the oldest, one older than what is here', async () => {
  const good = await release();
  let refused = 0;
  for (let i = 0; i < good.length; i += 97) {
    const bad = Buffer.from(good);
    bad[i] ^= 1;
    // Some bytes of a .gz mean nothing: then it is the same archive.
    await r.checkRelease(bad, at).then((is) => assert.equal(is.hash, sha256(is.inner).toString('hex')), (e) => { refused += 1; assert.ok(['NODE_ARCHIVE', 'NODE_SIGNATURE'].includes(e.code), e.message); });
  }
  assert.ok(refused > good.length / 97 / 2);
  await assert.rejects(r.checkRelease(await release({ key: STRANGER }), at), (e) => e.code === 'NODE_SIGNATURE' && !e.message.includes('--sha256'), 'and nobody is told how to take it all the same');
  await assert.rejects(r.checkRelease(await release({ height: 999 }), at), { code: 'NODE_OLD_RELEASE' });
  await assert.rejects(r.checkRelease(await release({ height: 1500 }), { ...at, installed: 1501 }), { code: 'NODE_OLD_RELEASE' });
  assert.equal((await r.checkRelease(await release({ height: 1501 }), { ...at, installed: 1501 })).height, 1501, 'the same one again is fine');
});

test('by hand: a signature that nobody here knows needs the hash of that very file', async () => {
  const file = await release({ key: STRANGER });
  const hash = sha256(file).toString('hex');
  await assert.rejects(r.checkRelease(file, { ...at, isFile: true }), (e) => e.code === 'NODE_SIGNATURE' && e.message.includes(hash) && e.message.includes('--sha256'));
  await assert.rejects(r.checkRelease(file, { ...at, isFile: true, sha256: 'ab'.repeat(32) }), { code: 'NODE_SIGNATURE' });
  const is = await r.checkRelease(file, { ...at, isFile: true, sha256: hash.toUpperCase() });
  assert.deepEqual([is.isByHand, is.height], [true, null]);
  await assert.rejects(r.checkRelease(await release({ height: 5 }), { ...at, isFile: true, sha256: sha256(await release({ height: 5 })).toString('hex') }), { code: 'NODE_OLD_RELEASE' }, 'an old one of Verus stays an old one');
});

test('the second source: the same keys, other keys, a revoked VerusID, no answer', async () => {
  const says = (more) => async (method, params) => { assert.deepEqual([method, params], ['getidentity', [SIGNER.identity]]); return { status: 'active', identity: { identityaddress: SIGNER.identity, primaryaddresses: SIGNER.keys, minimumsignatures: 1 }, ...more }; };
  assert.equal(await r.askSigner(SIGNER, says()), 'same');
  for (const more of [
    { status: 'revoked' },
    { identity: { identityaddress: SIGNER.identity, primaryaddresses: [STRANGER.address], minimumsignatures: 1 } },
    { identity: { identityaddress: SIGNER.identity, primaryaddresses: [...SIGNER.keys, STRANGER.address], minimumsignatures: 1 } },
    { identity: { identityaddress: SIGNER.identity, primaryaddresses: SIGNER.keys, minimumsignatures: 2 } },
  ]) await assert.rejects(r.askSigner(SIGNER, says(more)), { code: 'NODE_SIGNER_CHANGED' }, JSON.stringify(more));
  assert.equal(await r.askSigner(SIGNER, async () => { throw new Error('away'); }), 'unknown');
  assert.equal(await r.askSigner(SIGNER, async () => null), 'unknown');
  assert.equal(await r.askSigner(SIGNER, null), 'unknown');
});

test('it is tried before it gets its place, and must be the version that was asked for', { skip: process.platform === 'win32' }, async (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'node-bin-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const bin = path.join(home, 'bin');
  const put = async (o, more) => r.putInPlace({ inner: (await r.checkRelease(await release(o), at)).inner, bin, home, ...more });
  assert.equal(await put({}, { tag: 'v1.3.0-3' }), 'v1.3.0-3');
  assert.deepEqual(fs.readdirSync(bin), ['v1.3.0-3']);
  assert.equal(fs.statSync(path.join(bin, 'v1.3.0-3', 'verusd')).mode & 0o777, 0o700);
  assert.equal(await put({}), 'v1.3.0-3', 'by hand: it says itself which one it is');
  await assert.rejects(put({ version: '1.2.9' }, { tag: 'v1.3.0-4' }), { code: 'NODE_OLD_RELEASE' });
  await assert.rejects(put({ verusd: '#!/bin/sh\necho "libgomp.so.1: not found" >&2\nexit 127\n' }, { tag: 'v1.3.0-4' }), (e) => e.code === 'NODE_DOES_NOT_RUN' && e.message.includes('libgomp.so.1'));
  await assert.rejects(put({ verusd: daemon('../../x') }), { code: 'NODE_DOES_NOT_RUN' });
  assert.deepEqual(fs.readdirSync(bin), ['v1.3.0-3'], 'what was refused leaves nothing');
});
