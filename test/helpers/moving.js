'use strict';
/**
 * A dispatcher's folder with sovagents, and a made-up Verus node (node-wallet.js), for a change of who signs (src/signer/move.js). The door is the real
 * one, with the real files; the node's commands are held against the real list of what may be asked.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { METHODS } = require('../../src/node/index');
const refuse = require('../../src/node/refuse');
const { createDoor } = require('../../src/signer/index');
const { readMark, writeMark } = require('../../src/signer/marks');
const { nodeWallet } = require('./node-wallet');
const { realIdentityData, testKey } = require('./real-identity');

const COIN = 1e8;
const ME = { a: 'iC6bdkugcFbRuPXFsFcK3utr7custBw52i', b: 'iCo8Ld2j4aSKyRWb4AMHYYLEz4wESR35KN', c: 'iP7b8ubfmUGBf4Bv1G2dFZK18jBVWgKG5D', d: 'i3sFLdgQdcSonsXzhaZBmd6TCktZaaQTk9' };

/** Whoever asks `wallet` as src/node/index.js does. `patch` is laid over it. */
function nodeOf(wallet, patch = {}) {
  return {
    state: () => ({ code: 'NODE_READY', line: 'The node is ready: block 5000, 3 peers.', isReady: true, isUp: true }),
    look: async () => ({ code: 'NODE_READY', isReady: true, isUp: true }),
    async call(method, params, o) {
      if (!Object.hasOwn(METHODS, method)) throw refuse('NODE_METHOD', `${method} isn't asked`);
      METHODS[method].check?.(params);
      if (wallet.isAway) throw refuse('NODE_AWAY', 'The node doesn\'t answer.', { wasSent: false });
      try { return await wallet.call(method, params, o); } catch (e) {
        if (!Number.isInteger(e.rpcCode)) throw e;
        throw refuse('NODE_SAID_NO', `The node said no to ${method}: ${e.message}`, { rpcCode: e.rpcCode, wasSent: true });
      }
    },
    ...patch,
  };
}

/**
 * `sovagents`: {[id]: {me, bornAt, changedAt, coins: [[where 'i'|'R', coins, height]], mark, guest: {config, note}, facts}}. Without `bornAt` one has no VerusID.
 * @returns {object} s - with `d`, what the commands of move.js take
 */
async function moving(t, sovagents, { mode = 'light' } = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'moving-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, '.j41', 'dispatcher');
  const agentsDir = path.join(dir, 'agents');
  const root = path.join(dir, 'verus', 'verustest');
  fs.mkdirSync(path.join(root, 'data'), { recursive: true });
  const s = { home, dir, agentsDir, root, mode, said: [], asked: [], events: [], yes: true, runs: false, isLocal: false, isEncrypted: false, hasNode: true, hasLight: true, isTerminal: true, keys: {}, ids: [], coins: [] };
  let n = 0;
  for (const [id, is] of Object.entries(sovagents)) {
    const key = { ...testKey(), ...is.key };
    s.keys[id] = key;
    const folder = path.join(agentsDir, id);
    fs.mkdirSync(folder, { recursive: true });
    const { pubkey } = require('./public-key').of(key.wif);
    let facts = {};
    if (is.bornAt) {
      const data = realIdentityData({}, is.onChain ?? key, { name: `sova${id}` });
      const { iAddress } = require('./public-key').identity(data);
      s.ids.push({ ...data, iAddress, prevOutput: { ...data.prevOutput, txid: String(11 + n).repeat(32) }, registeredAt: is.bornAt, height: is.changedAt ?? is.bornAt });
      facts = { identity: `sova${id}@`, iAddress };
    }
    fs.writeFileSync(path.join(folder, 'keys.json'), JSON.stringify({ wif: key.wif, address: key.address, pubkey, network: 'verustest', ...facts, ...is.facts }));
    for (const [where, coins, height] of is.coins ?? []) s.coins.push({ address: where === 'i' ? facts.iAddress : key.address, txid: String(50 + s.coins.length).repeat(32), vout: 0, satoshis: coins * COIN, height });
    if (is.mark) writeMark(folder, is.mark);
    if (is.guest) {
      fs.writeFileSync(path.join(folder, 'agent-config.json'), JSON.stringify({ guest: { owner: ME.a, agreement: 'agreement-1', ...is.guest.config } }));
      fs.writeFileSync(path.join(folder, 'guest.json'), JSON.stringify({ step: 'live', ownerName: 'Anna', ...is.guest.note }));
    }
    n += 1;
  }
  s.wallet = await nodeWallet(t, { identities: () => s.ids, coins: () => s.coins });
  s.node = nodeOf(s.wallet);
  s.door = createDoor({ agentsDir, network: 'verustest', config: () => (s.mode ? { signing: { mode: s.mode } } : {}), node: () => s.node });
  const event = (name, more) => { s.events.push(more === undefined ? name : `${name} ${more}`); };
  s.d = {
    door: s.door, dir, agentsDir, root, network: 'verustest', say: (line) => s.said.push(line), isTerminal: true,
    get node() { return s.node; },
    isLocal: () => s.isLocal, unlock: async () => event('unlock'), isEncrypted: () => s.isEncrypted, hasNode: () => s.hasNode, room: () => [],
    ask: async (q) => { s.asked.push(q); return typeof s.yes === 'function' ? s.yes(q) : s.yes; },
    runs: async () => s.runs,
    holdStart: async () => { if (s.isHeld) return null; s.isHeld = true; return () => { s.isHeld = false; }; },
    choose: async (o) => { event('choose', JSON.stringify(o)); s.mode = o.isLight ? 'light' : 'full'; return s.mode; },
    nodeForMoney: async () => { event('node'); if (s.nodeFault) throw s.nodeFault; },
    stopNode: async () => { event('stop'); s.wallet.isAway = true; },
    chainWithoutNode: async (ofNode) => s.chain ?? (s.wallet.isAway ? { height: async () => 5000, confirmations: async () => null, leaving: async () => [] } : ofNode),
    save: (to) => { event('save', to); s.mode = to; },
    light: {
      has: () => s.hasLight,
      fetch: async () => { event('fetch'); if (s.noConnection) throw refuse('LIGHT_NOT_FETCHED', 'The code for light signing couldn\'t be fetched: no connection.'); s.hasLight = true; },
      drop: () => { event('drop'); s.hasLight = false; },
    },
  };
  s.markOf = (id) => readMark(path.join(agentsDir, id));
  s.marks = () => s.door.list().map((id) => s.markOf(id).state); // by their names
  s.idOf = (id) => s.door.facts(id).iAddress;
  s.text = () => s.said.join('\n');
  s.imported = () => s.wallet.asked.filter((a) => a.method === 'importprivkey').map((a) => a.params[1]);
  s.lookedFrom = () => s.wallet.asked.filter((a) => a.method === 'rescanfromheight').map((a) => a.params[0]);
  /** All files of the folder, for "nothing was changed". */
  s.files = () => Object.fromEntries(fs.readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => { const f = path.join(e.parentPath ?? e.path, e.name); return [path.relative(dir, f), fs.readFileSync(f, 'utf8')]; }));
  return s;
}

module.exports = { COIN, moving, nodeOf };
