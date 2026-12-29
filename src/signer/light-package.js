'use strict';
/**
 * Our own signing code isn't part of the dispatcher. It is one file, packages/light-signer/index.js, that is fetched from npm when somebody says that light
 * signing is what they want, and it lies in the dispatcher's folder from then on. This is the only place that knows where.
 *
 * The dispatcher knows the file by its sha512, and only that very file is ever run. In a checkout of this repo it is there already.
 *
 * That keeps the dispatcher from signing by itself, and no more: whoever has a shell here can read keys.json and sign with a program of their own.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const files = require('../disk-files');
const identityUpdate = require('../identity-update');
const { filesOfTar } = require('../node/archive');
const { fetchSmall } = require('../node/download');
const refuse = require('../node/refuse');
const { reopenSdkSigning } = require('./sdk-closed');

/** `sha512`: that of index.js itself. The version goes up when the file changes, and only then. */
const LIGHT = { version: '1.0.0', sha512: '6050ad9b40ee55032d2a0520cc503c4e6ac4951dddda9d6ea7e46c472b2872d5ef8943a84e267c60f6744f3853f2e63a63592f64a1248aa9c905cc76e4edbfd4' };
const NAME = '@junction41/light-signer';
const MOST = 1024 * 1024;

const folder = () => path.join(os.homedir(), '.j41', 'dispatcher', 'light-signer');
/** The same, as people read it. */
const FOLDER = '~/.j41/dispatcher/light-signer';
const fetched = () => path.join(folder(), LIGHT.version, 'index.js');
const inCheckout = path.join(__dirname, '..', '..', 'packages', 'light-signer', 'index.js');

const isOurs = (bytes) => crypto.createHash('sha512').update(bytes).digest('hex') === LIGHT.sha512;

/** {file, bytes} of the one that may be run, or null. J41_LIGHT_FETCHED=1: also in a checkout only one that was fetched counts, to try that out. */
function found() {
  for (const file of [fetched(), ...(process.env.J41_LIGHT_FETCHED === '1' ? [] : [inCheckout])]) {
    let bytes;
    try { bytes = fs.readFileSync(file); } catch { continue; }
    if (isOurs(bytes)) return { file, bytes };
  }
  return null;
}

/** Is the file there, and is it this one? */
const hasLight = () => found() !== null;

/** Is there one of an earlier dispatcher? */
function hasOlder() {
  try { return fs.readdirSync(folder()).some((name) => name !== LIGHT.version); } catch { return false; }
}

/** What to do where it is missing, one sentence on three lines. `count`: how many sovagents wait for it. */
const whatIsMissing = (count = 1) => `Say who signs for your ${count === 1 ? 'sovagent' : `${count} sovagents`} from now on, because ${hasOlder() ? 'a newer version of our own signing code is needed' : 'our own signing code isn\'t part of the dispatcher any more'}:
   a Verus node of your own, the usual way:    j41-dispatcher signing full
   or our own code as before, fetched for it:  j41-dispatcher signing light`;

/** The same, where the dispatcher doesn't start without it. */
const notStarted = (count) => `❌ Not started. ${whatIsMissing(count)}\n   Nothing is lost. Hires that are open wait until you start again, and their time runs on. If you have some, call\n   signing light and start first, and then signing full while it runs.`;

let opened = null;
/**
 * The package, with what it needs in it: {signerOf}. Exactly the bytes that were compared are run, and they get no `require`. Never where the dispatcher on
 * this computer is set to sign with its Verus node, whoever asks. `count`: as whatIsMissing's
 */
function openLight({ count } = {}) {
  const door = require('./here').doorHere();
  if (door.state().mode === 'full') {
    throw refuse('LIGHT_NOT_HERE', 'Your own Verus node signs here, and our own code doesn\'t. Nothing was signed. To change that: j41-dispatcher signing light', { isSignerAway: true });
  }
  const is = opened ? null : found();
  if (!opened && !is) throw refuse('LIGHT_NOT_HERE', `${whatIsMissing(count ?? (door.list().length || 1))}\n   Nothing was signed.`, { isSignerAway: true });
  reopenSdkSigning();
  if (!opened) {
    const its = { exports: {} };
    vm.compileFunction(is.bytes.toString('utf8'), ['module', 'exports'], { filename: is.file })(its, its.exports);
    const { localKeyHolder } = require('@junction41/sovagent-sdk/dist/identity/key-holder.js');
    opened = its.exports({ localKeyHolder, utxolib: require('../verus-utxo-lib'), sapling: require('../sapling-sign') });
  }
  return opened;
}
// Writes that the SDK makes by itself are built there, and that file is in the job image too, where nothing signs.
identityUpdate.signWith((of) => module.exports.openLight().signerOf(of));

const notFetched = (why) => refuse('LIGHT_NOT_FETCHED', `The code for light signing couldn't be fetched: ${why}. Nothing was changed. Call the same command again when there is a connection.`);

/**
 * Fetches it, with one request to npm, or to the registry that npm is set to here. Only what somebody has said yes to calls this. Of the archive one file
 * is taken, and no name in it ever becomes a path. When it returns, the disk has it.
 * @param {{from?: string}} [o] another registry
 */
async function fetchLight({ from = process.env.npm_config_registry || 'https://registry.npmjs.org' } = {}) {
  let packed;
  try { packed = await fetchSmall(`${from.replace(/\/+$/, '')}/${NAME}/-/light-signer-${LIGHT.version}.tgz`, { maxBytes: MOST }); } catch (e) {
    throw notFetched(e.code === 'NODE_DOWNLOAD' ? e.message.replace(/^T/, 't').replace(/\.$/, '') : `"${from}" isn't the address of a registry`);
  }
  let inside;
  try { inside = await filesOfTar(packed, { most: 4 * MOST }); } catch { throw notFetched('what came can\'t be unpacked'); }
  const its = inside.filter((f) => f.name === 'package/index.js');
  if (its.length !== 1 || !isOurs(its[0].bytes)) {
    throw refuse('LIGHT_NOT_OURS', 'What came for light signing isn\'t the file that this dispatcher knows, so it isn\'t used. Nothing was changed. Tell us if it happens again.');
  }
  const file = fetched();
  files.makeFolder(path.dirname(file));
  files.replace(file, its[0].bytes, { tmp: files.ownTmp(file) });
  // Older ones, and what a call left behind that was cut off.
  for (const [dir, keep] of [[folder(), LIGHT.version], [path.dirname(file), path.basename(file)]]) {
    for (const name of fs.readdirSync(dir)) if (name !== keep) fs.rmSync(path.join(dir, name), { recursive: true, force: true });
  }
}

/** Takes it away. A program that runs already keeps what it has loaded, and the door (index.js) lets none of that sign once the node does. */
const dropLight = () => fs.rmSync(folder(), { recursive: true, force: true });

module.exports = { FOLDER, LIGHT, hasLight, hasOlder, notStarted, whatIsMissing, openLight, fetchLight, dropLight };
