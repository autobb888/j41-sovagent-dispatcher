'use strict';
/**
 * The wallet files of this dispatcher's Verus node, when the keys go back from it: they are put aside, and then no other file in the node's folder may
 * have one of the keys. The node is stopped while this runs.
 */
const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const files = require('../disk-files');
const refuse = require('../node/refuse');
const settings = require('../node/settings');

const base58check = createRequire(require.resolve('@junction41/sovagent-sdk'))('bs58check');
const ASIDE = /^old-wallet-/;
const isOfWallet = (name) => name === 'database' || name === 'wallet.dat' || /^wallet\..*bak$/.test(name);
/** The chain itself, and what was checked against a signature or a hash when it was fetched. */
const NEVER_A_KEY = ['blocks', 'chainstate'];
const PART = 4 * 1024 * 1024;

/** Every file and link below `dir`, without the folders that `isLeftOut` names, and `isWhole` for a folder that is given as one. */
function* below(dir, isLeftOut, isWhole = () => false) {
  for (const e of files.ifThere(() => fs.readdirSync(dir, { withFileTypes: true })) ?? []) {
    const at = path.join(dir, e.name);
    if (isLeftOut(e.name, at)) continue;
    if (e.isDirectory() && !isWhole(e.name)) yield* below(at, isLeftOut, isWhole);
    else yield at;
  }
}

/** Throws while the node's program runs. It was told to stop: this is for one that nobody here started, or that lost its note. */
function whileEnded(root) {
  const data = settings.dataDir(root);
  const pid = Number(files.ifThere(() => fs.readFileSync(path.join(data, 'verusd.pid'), 'utf8')));
  if (!(pid > 1)) return;
  try { process.kill(pid, 0); } catch (e) { if (e.code === 'ESRCH') return; }
  if (process.platform === 'linux' && !files.ifThere(() => fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8'))?.includes(data)) return; // the number belongs to another program now
  throw refuse('NODE_RUNS_ON', `The node still runs (process ${pid}), so its wallet can't be put aside. Nothing was changed. End it, and call the same command again.`);
}

/** The folders of wallets that were put aside, also earlier ones. One without a file was left by a call that was cut off. */
const oldWallets = (root) => (files.ifThere(() => fs.readdirSync(root)) ?? []).filter((name) => ASIDE.test(name)).sort()
  .map((name) => path.join(root, name)).filter((dir) => !below(dir, () => false).next().done);

/** Puts the wallet aside, into a folder of its own beside `data/`. Null: there is none. */
function setAside(root, now = new Date()) {
  whileEnded(root);
  const data = settings.dataDir(root);
  const its = [...below(data, (name) => NEVER_A_KEY.includes(name), isOfWallet)].filter((at) => isOfWallet(path.basename(at)));
  if (!its.length) return null;
  const dir = path.join(root, `old-wallet-${now.toISOString().replace(/[-:]|\.\d+Z$/g, '')}`);
  for (const at of its) {
    const to = path.join(dir, path.relative(data, at));
    files.makeFolder(path.dirname(to));
    fs.renameSync(at, to);
    files.flushFolder(path.dirname(to));
    files.flushFolder(path.dirname(at));
  }
  return dir;
}

/** The bytes that a file with this key has: the key itself, or as Verus writes it. */
const formsOf = (wif) => [base58check.decode(wif).subarray(1, 33), Buffer.from(wif)];

function hasOne(file, wanted) {
  const longest = Math.max(...wanted.map((w) => w.bytes.length)) - 1;
  return files.withFile(file, 'r', (fd) => {
    const buffer = Buffer.alloc(longest + PART);
    for (let kept = 0; ;) {
      const got = fs.readSync(fd, buffer, kept, PART, null);
      if (!got) return null;
      const part = buffer.subarray(0, kept + got);
      const found = wanted.find((w) => part.includes(w.bytes));
      if (found) return found.id;
      kept = Math.min(longest, part.length); // one can lie across two parts
      part.copy(buffer, 0, part.length - kept);
    }
  });
}

/** Files of the node that still have one of these keys, beside the wallets that were put aside: [{file, id}]. `keys`: [{id, wif}]. */
function filesWithKey(root, keys) {
  if (!keys.length) return [];
  const wanted = keys.flatMap(({ id, wif }) => formsOf(wif).map((bytes) => ({ id, bytes })));
  const isLeftOut = (name, at) => NEVER_A_KEY.includes(name) || at === path.join(root, 'bin') || at === settings.paramsDir(root) || ASIDE.test(name);
  const found = [];
  for (const file of below(root, isLeftOut)) {
    const is = files.ifThere(() => fs.lstatSync(file));
    if (!is?.isFile()) continue; // a socket, or a link: nothing of the node's makes one to a key
    const id = hasOne(file, wanted);
    if (id) found.push({ file, id });
  }
  return found;
}

module.exports = { filesWithKey, oldWallets, setAside };
