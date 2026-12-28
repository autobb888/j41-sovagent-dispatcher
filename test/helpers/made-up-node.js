'use strict';
/**
 * A Verus node for programs that a test starts: Verus' servers on this computer, and a small script in the place of verusd (node-fake.js). `madeUpNode(t)`
 * gives {env, net, here(patch), open()}: `env` is for the program, and the setup that it starts in the background has it too.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SRC = path.join(__dirname, '..', '..', 'src', 'node');
const GB = 1e9;
const HERE = { system: 'linux-x64', isContainer: false, freeDisk: 100 * GB, totalMemory: 16 * GB, freeMemory: 8 * GB };
/** What Junction41 says of the chain that the script is on. */
const TX_INFO = { blockHeight: 5001, chain: 'VRSCTEST', settledBlock: { height: 4991, hash: 'a'.repeat(64) } };

/** In the program itself, before it loads anything else. */
function takePart(file) {
  require('./no-network');
  const is = () => JSON.parse(fs.readFileSync(file, 'utf8'));
  const { signer, params, from } = is();
  Object.assign(require(path.join(SRC, 'signers')), { RELEASES: signer, TESTNET_BOOTSTRAP: signer, PARAMS: params });
  Object.assign(require(path.join(SRC, 'get')).FROM, from);
  require(path.join(SRC, 'room')).lookHere = (folder) => { fs.statfsSync(folder); return is().here; };
  Object.assign(require(path.join(SRC, 'service')), { pickKind: async () => is().kind, lingers: async () => is().lingers, makeLinger: async () => {} });
}

/** `wallet`: one of node-wallet.js, for a test that lets the node sign. */
async function madeUpNode(t, { wallet } = {}) {
  const { targz } = require('./node-archives');
  const { fake } = require('./node-fake');
  const { KEY, release, sha256, sign, SIGNER } = require('./node-release');
  const { serve } = require('./node-server');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'made-up-node-'));
  const file = path.join(dir, 'node.json');
  const param = Buffer.alloc(3000, 1);
  const chain = await targz([['blocks/', null], ['blocks/blk00000.dat', 'B'], ['chainstate/', null], ['chainstate/CURRENT', 'C']]);
  const hash = sha256(chain).toString('hex');
  let open;
  const until = new Promise((r) => { open = r; });
  const net = await serve({
    '/releases/latest': { location: '/VerusCoin/VerusCoin/releases/tag/v1.3.0-3' },
    '/releases/download/v1.3.0-3/Verus-CLI-Linux-v1.3.0-3-x86_64.tgz': { bytes: await release({ height: 1500, verusd: fake('1.3.0-3', { wallet: wallet?.url }) }) },
    '/chain.tar.gz': { bytes: chain, until }, '/chain.tar.gz.verusid': { bytes: Buffer.from(JSON.stringify({ hash, signature: sign(hash, [KEY], SIGNER, 7) })) }, '/a.params': { bytes: param },
  });
  const is = { signer: SIGNER, params: [{ name: 'a.params', bytes: 3000, sha256: sha256(param).toString('hex') }], from: { github: net.url, params: net.url, chain: `${net.url}/chain.tar.gz` }, here: HERE, kind: 'process', lingers: null };
  const write = () => { fs.writeFileSync(`${file}.new`, JSON.stringify(is)); fs.renameSync(`${file}.new`, file); };
  write();
  t.after(async () => { open(); await net.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return {
    net, open,
    env: { MADE_UP_NODE: file, NODE_OPTIONS: `--require ${JSON.stringify(__filename)}` },
    /** Another computer, from the next look on. `more`: {kind, lingers}. */
    here: (patch, more) => { Object.assign(is, more, { here: { ...HERE, ...patch } }); write(); },
  };
}

if (process.env.MADE_UP_NODE) takePart(process.env.MADE_UP_NODE);

module.exports = { madeUpNode, TX_INFO };
