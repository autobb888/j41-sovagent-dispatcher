'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { daemonIn, openRelease } = require('../src/node/archive');
const { targz, zip } = require('./helpers/node-archives');

const NO = { code: 'NODE_ARCHIVE' };
const inner = () => targz([['verus-cli/', null], ['verus-cli/verus', 'client'], ['verus-cli/verusd', 'the daemon'], ['verus-cli/verusd.signature.txt', '{}']]);
const signed = JSON.stringify({ hash: 'ab'.repeat(32), signature: 'AQ==', signer: 'x' });
const NAME = 'Verus-CLI-Linux-v1.3.0-3-x86_64.tar.gz';

test('an archive as Verus publishes it for Linux and macOS: what is inside, and its signature', async () => {
  const bytes = await inner();
  const r = await openRelease(await targz([[NAME, bytes], [`${NAME}.signature.txt`, signed]]));
  assert.deepEqual(r.inner, bytes);
  assert.equal(r.signature, 'AQ==');
  assert.equal(r.hash, crypto.createHash('sha256').update(bytes).digest('hex'), 'the hash is counted, not read');
  assert.equal((await daemonIn(r.inner)).toString(), 'the daemon');
});

test('one for Windows: a zip in a zip, with a folder', async () => {
  const bytes = zip([['verus-cli/', null], ['verus-cli/verus.exe', 'client'], ['verus-cli/verusd.exe', 'the daemon']]);
  const top = 'Verus-CLI-Windows-v1.3.0-3';
  const r = await openRelease(zip([[`${top}/`, null], [`${top}/${top}.zip.signature.txt`, signed], [`${top}/${top}.zip`, bytes, 'stored']]));
  assert.deepEqual(r.inner, bytes);
  assert.equal((await daemonIn(r.inner)).toString(), 'the daemon');
});

test('refused: something else in it, no signature, two of them, no archive at all, cut off', async () => {
  const bytes = await inner();
  const outer = await targz([[NAME, bytes], [`${NAME}.signature.txt`, signed]]);
  for (const [why, bad] of [
    ['a third file', await targz([[NAME, bytes], [`${NAME}.signature.txt`, signed], ['run.sh', 'x']])],
    ['no signature', await targz([[NAME, bytes]])],
    ['the signature of another', await targz([[NAME, bytes], ['other.tar.gz.signature.txt', signed]])],
    ['two archives', await targz([[NAME, bytes], ['b.tar.gz', bytes]])],
    ['a signature that isn\'t one', await targz([[NAME, bytes], [`${NAME}.signature.txt`, 'no']])],
    ['no archive', Buffer.from('<html>Not found</html>')],
    ['nothing', Buffer.alloc(0)],
    ['cut off', outer.subarray(0, outer.length - 40)],
  ]) await assert.rejects(openRelease(bad), NO, why);
});

test('refused: an archive that grows without end, and one without the daemon, or with two', async () => {
  const bomb = await targz([[NAME, Buffer.alloc(300 * 1024 * 1024)], [`${NAME}.signature.txt`, signed]]);
  assert.ok(bomb.length < 1024 * 1024);
  await assert.rejects(openRelease(bomb), NO);
  await assert.rejects(daemonIn(await targz([['verus-cli/verus', 'client']])), NO);
  await assert.rejects(daemonIn(await targz([['verus-cli/verusd', 'a'], ['other/verusd', 'b']])), NO);
  await assert.rejects(daemonIn(await targz([['verus-cli/verusd', { type: 'symlink', linkname: '/bin/sh' }]])), NO);
});

test('a zip that lies about its sizes is refused, not read beyond its end', async () => {
  const good = zip([['verus-cli/verusd.exe', 'the daemon']]);
  const beyond = Buffer.from(good);
  beyond.writeUInt32LE(0x7fffffff, good.length - 6); // where the list of files begins
  await assert.rejects(daemonIn(beyond), NO);
  const small = Buffer.from(good);
  const entry = small.indexOf(Buffer.from('PK\x01\x02'));
  small.writeUInt32LE(3, entry + 24); // "3 bytes long", and it unpacks to ten
  await assert.rejects(daemonIn(small), NO);
});
