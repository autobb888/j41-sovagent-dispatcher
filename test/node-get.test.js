'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { getChain, getParams, getRelease } = require('../src/node/get');
const { serve } = require('./helpers/node-server');
const { targz } = require('./helpers/node-archives');
const { release, sign, sha256, SIGNER, KEY, STRANGER } = require('./helpers/node-release');

const hashOf = (b) => sha256(b).toString('hex');
const same = async () => ({ status: 'active', identity: { identityaddress: SIGNER.identity, primaryaddresses: SIGNER.keys, minimumsignatures: 1 } });
const changed = async () => ({ status: 'active', identity: { identityaddress: SIGNER.identity, primaryaddresses: [STRANGER.address], minimumsignatures: 1 } });
const away = async () => { throw new Error('away'); };

async function place(t, files = {}) {
  const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'node-get-'));
  const s = await serve(files);
  t.after(async () => { await s.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const lines = [];
  return { root, s, lines, d: { root, signer: SIGNER, say: (l) => lines.push(l), onProgress: () => {}, from: { github: s.url, params: s.url, chain: `${s.url}/chain.tar.gz` } } };
}
const isPosix = process.platform !== 'win32';
const FILE = '/releases/download/v1.3.0-3/Verus-CLI-Linux-v1.3.0-3-x86_64.tgz';
const LATEST = { location: '/VerusCoin/VerusCoin/releases/tag/v1.3.0-3' };

test('the release: the newest, checked, and its keys asked of a second source', { skip: !isPosix }, async (t) => {
  const { root, d, lines } = await place(t, { '/releases/latest': LATEST, [FILE]: { bytes: await release({ height: 1500 }) } });
  assert.deepEqual(await getRelease({ ...d, system: 'linux-x64', ask: same }), { version: 'v1.3.0-3', height: 1500 });
  assert.ok(fs.existsSync(path.join(root, 'bin', 'v1.3.0-3', 'verusd')));
  assert.equal(lines.some((l) => /second source/.test(l)), false);
});

test('the release: the second source away is a warning, other keys there end it, and nothing is unpacked', { skip: !isPosix }, async (t) => {
  const { root, d, lines } = await place(t, { '/releases/latest': LATEST, [FILE]: { bytes: await release({ height: 1500 }) } });
  await assert.rejects(getRelease({ ...d, system: 'linux-x64', ask: changed }), { code: 'NODE_SIGNER_CHANGED' });
  assert.equal(fs.existsSync(path.join(root, 'bin')), false);
  await getRelease({ ...d, system: 'linux-x64', ask: away });
  assert.ok(lines.some((l) => /couldn't be asked/.test(l)), lines.join('\n'));
});

test('the release: what isn\'t good never reaches the disk, and never runs', { skip: !isPosix }, async (t) => {
  const mark = path.join(os.tmpdir(), `ran-${process.pid}`);
  const verusd = `#!/bin/sh\ntouch ${mark}\necho "Verus Daemon version 1.3.0-3"\n`;
  const { root, d, s } = await place(t, { '/releases/latest': LATEST, [FILE]: { bytes: await release({ key: STRANGER, verusd }) } });
  const get = (more) => getRelease({ ...d, system: 'linux-x64', ask: same, ...more });
  await assert.rejects(get(), { code: 'NODE_SIGNATURE' });
  s.files[FILE] = { bytes: await release({ height: 999, verusd }) };
  await assert.rejects(get(), { code: 'NODE_OLD_RELEASE' });
  s.files[FILE] = { bytes: await release({ height: 1500, verusd }) };
  await assert.rejects(get({ installed: 1501 }), { code: 'NODE_OLD_RELEASE' });
  assert.ok(!fs.existsSync(mark) && !fs.existsSync(path.join(root, 'bin')));
  await get();
  assert.ok(fs.existsSync(mark), 'the test would see it');
  fs.rmSync(mark);
});

test('a file by hand: checked like the others, and with a new key only against its hash, said loudly', { skip: !isPosix }, async (t) => {
  const { root, d, lines } = await place(t);
  const file = path.join(root, 'given.tgz');
  fs.writeFileSync(file, await release({ height: 1500 }));
  assert.deepEqual(await getRelease({ ...d, file, ask: same }), { version: 'v1.3.0-3', height: 1500 });
  const bytes = await release({ key: STRANGER });
  fs.writeFileSync(file, bytes);
  await assert.rejects(getRelease({ ...d, file, ask: same }), { code: 'NODE_SIGNATURE' });
  assert.deepEqual(await getRelease({ ...d, file, sha256: hashOf(bytes), ask: changed }), { version: 'v1.3.0-3', height: null });
  assert.ok(lines.some((l) => /⚠️/.test(l) && /isn't checked/.test(l)));
  await assert.rejects(getRelease({ ...d, file: path.join(root, 'none'), ask: same }), { code: 'NODE_FILE' });
});

test('the parameters: fetched once, and a wrong one is refused', async (t) => {
  const bytes = crypto.randomBytes(5000);
  const { d, s, root } = await place(t, { '/a.params': { bytes } });
  const params = [{ name: 'a.params', bytes: 5000, sha256: hashOf(bytes) }];
  const dir = path.join(root, 'p');
  await getParams({ ...d, params, dir });
  assert.deepEqual(fs.readdirSync(dir), ['a.params']);
  const asked = s.asked.length;
  await getParams({ ...d, params, dir });
  assert.equal(s.asked.length, asked);
  fs.writeFileSync(path.join(dir, 'a.params'), 'spoiled');
  await getParams({ ...d, params, dir });
  assert.deepEqual(fs.readFileSync(path.join(dir, 'a.params')), bytes);
  fs.rmSync(path.join(dir, 'a.params'));
  s.files['/a.params'] = { bytes: crypto.randomBytes(5000) };
  await assert.rejects(getParams({ ...d, params, dir }), { code: 'NODE_HASH' });
  assert.deepEqual(fs.readdirSync(dir), []);
});

// ── the chain ──
const chainFiles = async (entries = [['blocks/', null], ['blocks/blk00000.dat', 'B'], ['blocks/index/', null], ['blocks/index/000005.ldb', 'I'], ['chainstate/', null], ['chainstate/CURRENT', 'C']], o = {}) => {
  const bytes = await targz(entries);
  const hash = hashOf(bytes);
  return { '/chain.tar.gz': { bytes, etag: `"${hash.slice(0, 8)}"` }, '/chain.tar.gz.verusid': { bytes: Buffer.from(JSON.stringify({ hash, signature: sign(hash, [o.key ?? KEY], SIGNER, 7), signee: 'x' })) } };
};

test('the chain: signature first, then the file, then its hash, and only then it is unpacked', async (t) => {
  const { d, root } = await place(t, await chainFiles());
  fs.mkdirSync(path.join(root, 'data'));
  fs.writeFileSync(path.join(root, 'data', 'wallet.dat'), 'keys');
  await getChain({ ...d, ask: same });
  assert.equal(fs.readFileSync(path.join(root, 'data', 'blocks', 'index', '000005.ldb'), 'utf8'), 'I');
  assert.equal(fs.readFileSync(path.join(root, 'data', 'chainstate', 'CURRENT'), 'utf8'), 'C');
  assert.equal(fs.readFileSync(path.join(root, 'data', 'wallet.dat'), 'utf8'), 'keys');
  assert.deepEqual(fs.readdirSync(root), ['data'], 'the 8 GB are gone again');
});

test('the chain: a stranger\'s signature is refused before the large file is asked for', async (t) => {
  const { d, s, root } = await place(t, await chainFiles(undefined, { key: STRANGER }));
  await assert.rejects(getChain({ ...d, ask: same }), { code: 'NODE_SIGNATURE' });
  await assert.rejects(getChain({ ...d, ask: changed }), { code: 'NODE_SIGNATURE' });
  assert.deepEqual(s.asked.filter(([, p]) => p === '/chain.tar.gz'), []);
  assert.deepEqual(fs.readdirSync(root), []);
});

test('the chain: a changed byte is refused, nothing of it is unpacked, and it isn\'t kept', async (t) => {
  const files = await chainFiles();
  const { d, s, root } = await place(t, files);
  const good = s.files['/chain.tar.gz'].bytes;
  const bad = Buffer.from(good);
  bad[Math.floor(bad.length / 2)] ^= 1;
  s.files['/chain.tar.gz'] = { bytes: bad, etag: '"x"' };
  await assert.rejects(getChain({ ...d, ask: same }), { code: 'NODE_HASH' });
  assert.equal(fs.existsSync(path.join(root, 'data')), false);
  assert.deepEqual(fs.readdirSync(root), []);
  s.files['/chain.tar.gz'].bytes = good;
  await getChain({ ...d, ask: same });
  assert.ok(fs.existsSync(path.join(root, 'data', 'blocks')));
});

test('the chain: cut off while it is unpacked, the next call begins with the file that is there', async (t) => {
  const { d, s, root } = await place(t, await chainFiles());
  const stop = new AbortController();
  await assert.rejects(getChain({ ...d, ask: same, signal: stop.signal, onProgress: (what) => { if (what === 'unpack') stop.abort(); } }), { code: 'NODE_CUT_OFF' });
  assert.equal(fs.existsSync(path.join(root, 'data', 'blocks')), false);
  const asked = s.asked.length;
  await getChain({ ...d, ask: same });
  assert.equal(s.asked.length, asked, 'nothing is fetched again');
  assert.ok(fs.existsSync(path.join(root, 'data', 'blocks')));
  assert.deepEqual(fs.readdirSync(root), ['data']);
});

test('the chain: Verus put a newer one there in the meantime: it begins anew with that one', async (t) => {
  const { d, s, root } = await place(t, await chainFiles());
  const next = await chainFiles([['blocks/', null], ['blocks/blk00000.dat', 'NEW'], ['chainstate/', null], ['chainstate/CURRENT', 'C']]);
  const stop = new AbortController();
  await assert.rejects(getChain({ ...d, ask: same, signal: stop.signal, onProgress: () => stop.abort() }));
  Object.assign(s.files, next);
  await getChain({ ...d, ask: same });
  assert.equal(fs.readFileSync(path.join(root, 'data', 'blocks', 'blk00000.dat'), 'utf8'), 'NEW');
  assert.deepEqual(fs.readdirSync(root), ['data']);
});

test('the chain: names that lead elsewhere, links, and a wallet in it', async (t) => {
  const whole = [['blocks/', null], ['blocks/b', 'x'], ['chainstate/', null], ['chainstate/c', 'x']]; // so nothing but the last one is wrong
  for (const bad of [
    ['blocks/../../out', 'x'], ['/blocks/x', 'x'], ['blocks//x', 'x'], ['blocks/a', { type: 'symlink', linkname: '/etc' }], ['blocks/a', { type: 'link', linkname: 'blocks/b' }],
    ['blocks', { type: 'symlink', linkname: '/tmp' }], ['chainstate/a\\..\\b', 'x'], ['blocks/.hidden', 'x'],
  ]) {
    const { d, root } = await place(t, await chainFiles([...whole, bad]));
    await assert.rejects(getChain({ ...d, ask: same }), { code: 'NODE_ARCHIVE' }, JSON.stringify(bad));
    assert.deepEqual(fs.readdirSync(root), [], 'nothing of it is kept, and nothing lies beside it');
  }
  const { d, root } = await place(t, await chainFiles([['blocks/', null], ['blocks/a', 'x'], ['chainstate/', null], ['chainstate/a', 'x'], ['wallet.dat', 'theirs'], ['vrsctest.conf', 'rpcallowip=0.0.0.0/0'], ['komodostate', 's']]));
  await getChain({ ...d, ask: same });
  assert.deepEqual(fs.readdirSync(path.join(root, 'data')).sort(), ['blocks', 'chainstate'], 'what the node keeps for itself doesn\'t come from outside');
  const half = await place(t, await chainFiles([['blocks/', null], ['blocks/a', 'x']]));
  await assert.rejects(getChain({ ...half.d, ask: same }), { code: 'NODE_ARCHIVE' }, 'a chain has both folders');
});
