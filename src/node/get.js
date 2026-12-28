'use strict';
/**
 * Fetches what a node needs: the program, the Zcash parameters and, for testnet, the chain. Each is checked before it is used, and each can be
 * cut off and called again.
 */
const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const zlib = require('node:zlib');
const tar = require('tar-stream');
const files = require('../disk-files');
const { fetchLarge, fetchSmall, sha256Of } = require('./download');
const refuse = require('./refuse');
const release = require('./release');
const { dataDir } = require('./settings');
const { checkSignature } = require('./signature');

const FROM = {
  github: 'https://github.com/VerusCoin/VerusCoin',
  params: 'https://verus.io/zcparams',
  chain: 'https://bootstrap.verustest.net/vrsctest-bootstrap.tar.gz',
};
const ARCHIVE_MS = 15 * 60_000;
const MOST_CHAIN = 40e9; // today 7.7

const unasked = (signer) => `  ⚠️  The second source couldn't be asked whether ${signer.name} still has the keys that this program knows. The signature itself is good.`;

/**
 * The program, into `bin/<version>/`. The newest one, or `file`, which a person gave. Returns {version, height}.
 * `installed`: when the one that is here was signed, `inUse`: its version. `ask`: a node of Verus' main chain, where the signer's VerusID is.
 */
async function getRelease({ root, from = FROM, signer, ask, say, version = null, system = `${process.platform}-${process.arch}`, installed = 0, inUse = null, file = null, sha256 = null }) {
  let tag = null;
  let bytes;
  if (file) {
    try {
      if (fs.statSync(file).size > release.MAX_ARCHIVE) throw new Error('it is too large for a release of Verus');
      bytes = fs.readFileSync(file);
    } catch (e) { throw refuse('NODE_FILE', `${file} can't be read: ${e.code ?? e.message}.`); }
  } else {
    tag = version ?? await release.newest(`${from.github}/releases/latest`);
    say(`  Fetching Verus ${tag} from GitHub.`);
    bytes = await fetchSmall(`${from.github}/releases/download/${tag}/${release.fileOf(tag, system)}`, { maxBytes: release.MAX_ARCHIVE, timeoutMs: ARCHIVE_MS });
  }
  const is = await release.checkRelease(bytes, { signer, installed, isFile: file !== null, sha256 });
  if (is.isByHand) say('  ⚠️  You vouched for this file with its hash. Its signature isn\'t checked against the chain, so what is in it is as good as the page where you found the hash.');
  else if (await release.askSigner(signer, ask) === 'unknown') say(unasked(signer));
  const got = await release.putInPlace({ inner: is.inner, bin: path.join(root, 'bin'), home: root, tag, inUse });
  say(`  Verus ${got}: ${is.height === null ? 'taken at your word' : `signed by ${signer.name}`}.`);
  return { version: got, height: is.height };
}

/** The Zcash parameters, 777 MB. Verus' own program looks at their hashes too. */
async function getParams({ dir, params, from = FROM, say, onProgress, signal }) {
  files.makeFolder(dir);
  for (const p of params) {
    const to = path.join(dir, p.name);
    if (files.ifThere(() => fs.statSync(to))?.size === p.bytes && await sha256Of(to) === p.sha256) continue;
    say(`  Fetching ${p.name} (${Math.ceil(p.bytes / 1e6)} MB).`);
    await fetchLarge({ url: `${from.params}/${p.name}`, to: `${to}.new`, bytes: p.bytes, signal, onProgress: (n) => onProgress('fetch', n) });
    if (await sha256Of(`${to}.new`) !== p.sha256) {
      fs.rmSync(`${to}.new`);
      throw refuse('NODE_HASH', `${p.name} isn't the file that it should be, so it was deleted. Try again later.`);
    }
    fs.renameSync(`${to}.new`, to);
  }
}

// ── the chain ──
const SAFE_NAME = /^[A-Za-z0-9_-][A-Za-z0-9_.-]*$/;
/** What a chain consists of. Anything else in the archive stays there: above all no wallet and no settings from outside. */
const TAKEN = new Set(['blocks', 'chainstate', 'komodostate', 'notarisations', 'signedmasks']);
const badChain = (why) => refuse('NODE_ARCHIVE', `The chain that Verus offers can't be unpacked: ${why}.`);

async function unpackChain(archive, to, { signal, onProgress }) {
  const total = fs.statSync(archive).size;
  const extract = tar.extract();
  extract.on('entry', (header, stream, next) => {
    const take = async () => {
      const parts = header.name.replace(/\/$/, '').split('/');
      if (!parts.every((p) => SAFE_NAME.test(p)) || !['file', 'directory'].includes(header.type)) throw badChain('it has a name in it that doesn\'t belong there');
      if (!TAKEN.has(parts[0])) { stream.resume(); return; }
      const at = path.join(to, ...parts);
      if (header.type === 'directory') { files.makeFolder(at); stream.resume(); return; }
      files.makeFolder(path.dirname(at));
      await pipeline(stream, fs.createWriteStream(at, { flags: 'wx', mode: 0o600 }));
    };
    take().then(() => next(), (e) => { stream.resume(); extract.destroy(e); });
  });
  const read = fs.createReadStream(archive, { highWaterMark: 1024 * 1024 });
  read.on('data', () => onProgress('unpack', { done: read.bytesRead, total }));
  try { await pipeline(read, zlib.createGunzip({ chunkSize: 256 * 1024 }), extract, { signal }); } catch (e) {
    if (signal?.aborted) throw refuse('NODE_CUT_OFF', 'It was cut off while the chain was unpacked. The same command goes on with that.');
    if (['ENOSPC', 'EDQUOT'].includes(e.code)) throw refuse('NODE_DISK', 'The disk is full. Make room, and call the same command again: what was fetched is kept.');
    throw e.code?.startsWith('NODE_') ? e : badChain(e.code ?? 'it is damaged');
  }
  for (const f of ['blocks', 'chainstate']) if (!fs.existsSync(path.join(to, f))) throw badChain('a part of it is missing');
}

/**
 * The chain of testnet, as Verus offers it for download, about 8 GB. The signature comes first, so nothing large is fetched that nobody signed.
 * An older copy isn't refused: the node fetches what is missing from the network, and checks that itself. `onThere` runs when the chain is in its
 * place, before the download is deleted: a cut in between must not cost another 8 GB.
 */
async function getChain({ root, from = FROM, signer, ask, say, onProgress, signal, onThere = () => {} }) {
  const archive = path.join(root, 'chain.tar.gz');
  const note = path.join(root, 'chain.json');
  const drop = () => { for (const f of [archive, `${archive}.part`, `${archive}.part.json`, note]) fs.rmSync(f, { force: true }); };
  const saved = () => files.ifThere(() => JSON.parse(fs.readFileSync(note, 'utf8')));
  const check = (s) => { checkSignature({ hash: s?.hash, signature: s?.signature, signer }); return s; };

  if (!fs.existsSync(archive)) {
    for (let tries = 1; ; tries += 1) {
      let signed = null;
      try { signed = JSON.parse(await fetchSmall(`${from.chain}.verusid`, { maxBytes: 10_000 })); } catch (e) { if (e.code) throw e; }
      check(signed);
      if (await release.askSigner(signer, ask) === 'unknown') say(unasked(signer));
      if (saved()?.hash !== signed.hash) {
        drop();
        files.makeFolder(root);
        files.replace(note, JSON.stringify({ hash: signed.hash, signature: signed.signature }));
      }
      try {
        await fetchLarge({ url: from.chain, to: archive, maxBytes: MOST_CHAIN, signal, onProgress: (n) => onProgress('fetch', n) });
        break;
      } catch (e) {
        if (e.code !== 'NODE_DOWNLOAD_CHANGED' || tries === 3) throw e;
        say('  Verus has put a newer copy of the chain there in the meantime. It begins anew with that one.');
      }
    }
  }
  const { hash } = check(saved());
  say('  Checking the chain against Verus\' signature.');
  if (await sha256Of(archive, (done) => onProgress('check', { done, total: fs.statSync(archive).size })) !== hash) {
    drop();
    throw refuse('NODE_HASH', 'The chain that was fetched isn\'t the one that Verus signed, so it was deleted and nothing of it was unpacked. Call the same command again. If that says the same, try it an hour later: Verus may be changing the file just now.');
  }
  const fresh = path.join(root, 'unpacking');
  fs.rmSync(fresh, { recursive: true, force: true });
  files.makeFolder(fresh);
  say('  Unpacking the chain.');
  try { await unpackChain(archive, fresh, { signal, onProgress }); } catch (e) {
    fs.rmSync(fresh, { recursive: true, force: true });
    if (e.code === 'NODE_ARCHIVE') drop();
    throw e;
  }
  files.makeFolder(dataDir(root));
  for (const name of fs.readdirSync(fresh)) {
    fs.rmSync(path.join(dataDir(root), name), { recursive: true, force: true });
    fs.renameSync(path.join(fresh, name), path.join(dataDir(root), name));
  }
  fs.rmSync(fresh, { recursive: true, force: true });
  onThere();
  drop();
}

/** Bytes of the chain that are here already, from a call that was cut off. */
const chainHave = (root) => ['chain.tar.gz', 'chain.tar.gz.part'].reduce((sum, f) => sum + (files.ifThere(() => fs.statSync(path.join(root, f)))?.blocks ?? 0) * 512, 0);

module.exports = { getRelease, getParams, getChain, chainHave, FROM };
