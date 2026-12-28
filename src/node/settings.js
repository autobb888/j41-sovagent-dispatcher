'use strict';
/**
 * Where the node lives, how it is set, and how one gets in. `root` is `verus/<network>/` in the dispatcher's folder:
 * `bin/<version>/` the program, `data/` the chain, the wallet and the login, `node.json` what we note, and the Zcash parameters.
 *
 * The login is worth every coin in the wallet. It is in `data/<chain>.conf` and nowhere else: not on a command line, in an environment, a log or
 * a message.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const files = require('../disk-files');
const { holdFile } = require('../file-lock');
const refuse = require('./refuse');

const CHAINS = {
  verustest: { conf: 'vrsctest.conf', args: ['-testnet'] },
  verus: { conf: 'VRSC.conf', args: [] },
};
/**
 * On the command line, because that counts before the file. walletbroadcast=0: nothing leaves the wallet by itself, we send it.
 * txexpirydelta=60: its payments end when ours do. The rest keeps it small: 1.3 to 1.9 GB of memory on testnet (measured 22 December 2026).
 */
const SAFE = ['-server=1', '-listen=0', '-rpcbind=127.0.0.1', '-rpcallowip=127.0.0.1', '-mint=0', '-gen=0', '-walletbroadcast=0', '-txexpirydelta=60'];
const SMALL = ['-dbcache=64', '-maxmempool=50', '-maxconnections=12', '-keypool=1'];
const PORTS = { from: 21000, count: 9000 }; // below what systems hand out for outgoing connections

const chainOf = (network) => {
  if (!Object.hasOwn(CHAINS, network)) throw refuse('NODE_NETWORK', `There is no node for the network "${network}".`);
  return CHAINS[network];
};
const dataDir = (root) => path.join(root, 'data');
const confOf = (root, network) => path.join(dataDir(root), chainOf(network).conf);
const argsOf = (root, network) => [...chainOf(network).args, `-datadir=${dataDir(root)}`, `-conf=${confOf(root, network)}`, ...SAFE, ...SMALL];

/** Verus' program looks for the Zcash parameters in its home, so it gets one of its own. On Windows it asks the system, and they lie where every Verus wallet has them. */
function paramsDir(root, platform = process.platform) {
  if (platform === 'win32') return path.join(process.env.APPDATA ?? root, 'ZcashParams');
  return platform === 'darwin' ? path.join(root, 'Library', 'Application Support', 'ZcashParams') : path.join(root, '.zcash-params');
}

const FROM_SYSTEM = ['PATH', 'TMPDIR', 'TEMP', 'TMP', 'SystemRoot', 'windir', 'APPDATA', 'LOCALAPPDATA', 'USERPROFILE', 'ProgramData'];
const envOf = (root) => ({ ...Object.fromEntries(FROM_SYSTEM.filter((k) => process.env[k]).map((k) => [k, process.env[k]])), HOME: root, LC_ALL: 'C' });

const hashOf = (root) => crypto.createHash('sha256').update(path.resolve(root)).digest('hex');
/** The name of its service. Name and port come from the folder, so two dispatchers on one computer don't meet. */
const nameOf = (root) => `j41-verus-${hashOf(root).slice(0, 8)}`;
const firstPort = (root) => PORTS.from + (parseInt(hashOf(root).slice(8, 16), 16) % PORTS.count);

const isFree = (port) => new Promise((done) => {
  const s = net.createServer();
  s.once('error', () => done(false));
  s.listen({ port, host: '127.0.0.1', exclusive: true }, () => s.close(() => done(true)));
});
/** The one it had, if that is free, else the next. */
async function freePort(root, had = null) {
  for (let i = 0; i < 100; i += 1) {
    const port = PORTS.from + (((had ?? firstPort(root)) - PORTS.from + i) % PORTS.count);
    if (await isFree(port)) return port;
  }
  throw refuse('NODE_PORT', 'No port is free for the node.');
}

/** {user, password, port}, or null where the file has no such login. */
function readLogin(root, network) {
  const text = files.ifThere(() => fs.readFileSync(confOf(root, network), 'utf8'));
  const of = (key) => new RegExp(`^${key}=(.+)$`, 'm').exec(text ?? '')?.[1].trim();
  const [user, password, port] = [of('rpcuser'), of('rpcpassword'), Number(of('rpcport'))];
  return user && password && port ? { user, password, port } : null;
}

/** Before every start. What somebody added to the file is gone then; a good login stays, unless `isNew`. */
function writeConf(root, network, port, { isNew = false } = {}) {
  const is = isNew ? null : readLogin(root, network);
  const password = /^[0-9a-f]{64}$/.test(is?.password ?? '') ? is.password : crypto.randomBytes(32).toString('hex');
  files.makeFolder(dataDir(root));
  files.replace(confOf(root, network), `# The dispatcher writes this file before every start.\n# Whoever has this login has every coin in this wallet.\nrpcuser=j41\nrpcpassword=${password}\nrpcport=${port}\n`);
}

/** What we note about the node, or null where none was set up. */
function readNote(root) {
  const text = files.ifThere(() => fs.readFileSync(path.join(root, 'node.json'), 'utf8'));
  if (text === null) return null;
  try { return JSON.parse(text); } catch { throw refuse('NODE_NOTE', `${path.join(root, 'node.json')} can't be read. Delete it and call \`j41-dispatcher node setup\` again: what is there already is kept.`); }
}
function writeNote(root, more) {
  const next = { ...readNote(root), folder: path.resolve(root), ...more };
  files.makeFolder(root);
  files.replace(path.join(root, 'node.json'), `${JSON.stringify(next, null, 2)}\n`);
  return next;
}
/** One command at a time works on a node. Returns what lets go. */
async function hold(root) {
  files.makeFolder(root);
  const letGo = await holdFile(path.join(root, 'node.lock'), { timeoutMs: 3000, staleMs: 2000 });
  if (!letGo) throw refuse('NODE_BUSY', 'Another command works on the node just now. Try again when it is done.');
  return letGo;
}
/** Two copies with one login, one name and one port would be one node for two dispatchers. */
const isMoved = (root, note) => note.folder !== path.resolve(root);

module.exports = { SAFE, argsOf, confOf, dataDir, envOf, firstPort, freePort, hold, isMoved, nameOf, paramsDir, readLogin, readNote, writeConf, writeNote };
