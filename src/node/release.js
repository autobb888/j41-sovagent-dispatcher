'use strict';
/**
 * Verus' program: which release is the newest, its archive, and the checks before anything of it is unpacked or run. The hash alone isn't enough,
 * because whoever can change the file can change the hash beside it. The signature is Verus', and its keys are in signers.js.
 */
const crypto = require('node:crypto');
const { execFile } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const files = require('../disk-files');
const { untrusted } = require('../untrusted');
const { daemonIn, openRelease } = require('./archive');
const { envOf } = require('./settings');
const refuse = require('./refuse');
const { checkSignature } = require('./signature');

const VERSION = /^v(\d{1,4})\.(\d{1,4})\.(\d{1,4})(?:-(\d{1,4}))?$/;
const MAX_ARCHIVE = 64 * 1024 * 1024; // the largest today is macOS: 19 MB
const FILES = {
  'linux-x64': (v) => `Verus-CLI-Linux-${v}-x86_64.tgz`,
  'linux-arm64': (v) => `Verus-CLI-Linux-${v}-arm64.tgz`,
  'darwin-x64': (v) => `Verus-CLI-MacOS-${v}.tgz`,
  'darwin-arm64': (v) => `Verus-CLI-MacOS-${v}.tgz`,
  'win32-x64': (v) => `Verus-CLI-Windows-${v}.zip`,
};
const DAEMON = process.platform === 'win32' ? 'verusd.exe' : 'verusd';

/** The name of the file on GitHub, or null where Verus publishes none for that system. */
const fileOf = (version, system) => FILES[system]?.(version) ?? null;

const numbers = (version) => VERSION.exec(version).slice(1).map((n) => Number(n ?? 0));
function isNewer(a, b) {
  const [x, y] = [numbers(a), numbers(b)];
  const at = x.findIndex((n, i) => n !== y[i]);
  return at >= 0 && x[at] > y[at];
}

/** `latest`: the address that GitHub forwards to the newest release. */
async function newest(latest) {
  let to;
  try {
    const res = await fetch(latest, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(20_000) });
    to = res.headers.get('location') ?? '';
  } catch { to = ''; }
  const version = to.slice(to.lastIndexOf('/') + 1);
  if (!VERSION.test(version)) throw refuse('NODE_DOWNLOAD', 'GitHub doesn\'t say which release of Verus is the newest. Try again later.');
  return version;
}

const older = (what) => refuse('NODE_OLD_RELEASE', `This release of Verus is older than ${what}. Older ones have known faults, so it isn't taken.`);

/**
 * `bytes`: the archive as published. `installed`: when the one that is here was signed. `isFile`: a person gave the file, and may vouch for it with
 * its hash (`sha256`) where the signature isn't by a key that is known here.
 * Returns {inner, hash, height, isByHand}; `height` is null where nobody known signed it.
 */
async function checkRelease(bytes, { signer, installed = 0, isFile = false, sha256 = null }) {
  const is = await openRelease(bytes);
  const own = crypto.createHash('sha256').update(bytes).digest('hex');
  const isByHand = isFile && own === sha256?.trim().toLowerCase();
  let height = null;
  try { height = checkSignature({ ...is, signer }).height; } catch (e) {
    if (!isFile) throw refuse(e.code, `The release isn't signed by ${signer.name}, so nothing of it was unpacked or run. If Verus has a new key, a new version of this program will know it.`);
    if (!isByHand) throw refuse(e.code, `The file isn't signed by a key of ${signer.name} that is known here. Its sha256 is ${own}. Take it only if Verus itself says that its key has changed, and its release page shows this same sha256 for the file. Then call the command again with --sha256 <the one on that page>.`);
  }
  if (height !== null && height < signer.minHeight) throw older('the oldest that works here');
  if (height !== null && height < installed) throw older('the one that is here already');
  return { inner: is.inner, hash: is.hash, height, isByHand };
}

/**
 * What a second source says about the keys that sign: 'same', or 'unknown' if it can't be asked. Other keys end it: either Verus has new ones,
 * or somebody took the old ones and Verus took them out.
 */
async function askSigner(signer, ask) {
  const is = ask ? await ask('getidentity', [signer.identity]).catch(() => null) : null;
  if (!is?.identity || !Array.isArray(is.identity.primaryaddresses)) return 'unknown';
  const now = [...is.identity.primaryaddresses].sort().join();
  const isSame = is.status === 'active' && is.identity.identityaddress === signer.identity
    && now === [...signer.keys].sort().join() && is.identity.minimumsignatures === signer.minSigs;
  if (isSame) return 'same';
  throw refuse('NODE_SIGNER_CHANGED', `On the chain ${signer.name} has other keys now than this program knows, so nothing that they signed is taken. Update the dispatcher. If there is no new version of it yet, see \`j41-dispatcher node update --help\` for how to give a file by hand.`);
}

/** What the program says when it is asked for its version. That it runs at all is found out here, not after 8 GB of download. */
function versionOf(file, home) {
  return new Promise((done, fail) => {
    execFile(file, ['-version'], { env: envOf(home), timeout: 60_000, maxBuffer: 1024 * 1024, windowsHide: true }, (e, out, err) => {
      const version = `v${/^Verus Daemon version (\S+)/m.exec(out ?? '')?.[1]}`;
      if (!e && VERSION.test(version)) return done(version);
      const said = untrusted(String(err || out || e?.code || '').trim().split('\n')[0], 160);
      return fail(refuse('NODE_DOES_NOT_RUN', `Verus' program doesn't run on this computer: ${said || 'it says nothing'}`));
    });
  });
}

/** Puts the daemon of a checked archive into `bin/<version>/`, and returns the version. `tag`: the one that it must be. `inUse`: the one that runs, which stays. */
async function putInPlace({ inner, bin, home, tag = null, inUse = null }) {
  const daemon = await daemonIn(inner);
  const fresh = path.join(bin, 'new');
  fs.rmSync(fresh, { recursive: true, force: true });
  files.makeFolder(fresh);
  try {
    const file = path.join(fresh, DAEMON);
    files.write(file, daemon, 'wx');
    fs.chmodSync(file, 0o700);
    const version = await versionOf(file, home);
    if (tag && version !== tag) throw refuse('NODE_OLD_RELEASE', `Verus' newest release should be ${tag}, but the program in it says that it is ${version}. It isn't taken.`);
    if (version === inUse) throw refuse('NODE_SAME_RELEASE', `Verus ${version} is the one that is here already.`);
    fs.rmSync(path.join(bin, version), { recursive: true, force: true });
    fs.renameSync(fresh, path.join(bin, version));
    files.flushFolder(bin);
    return version;
  } catch (e) {
    fs.rmSync(fresh, { recursive: true, force: true });
    throw e;
  }
}

module.exports = { fileOf, isNewer, newest, checkRelease, askSigner, putInPlace, versionOf, DAEMON, MAX_ARCHIVE };
