'use strict';
/**
 * The only stand-in of the whole run: a Verus node (testnet) on loopback, one for Junction41, the seller and the buyer.
 *
 * It keeps blocks, transactions, coins and identities, and answers the calls that those programs make. What a program sends
 * is read from its bytes: a payment's inputs, amounts and signatures, and the identity in an identity update, so what the
 * buyer sends is what Junction41 finds, and what a seller publishes is what it indexes. Signatures are checked for real
 * (secp256k1 over the node's own hashes, both forms of an identity signature).
 *
 * Not like the real one: no proof of work, no fees asked, no scripts run but P2PKH (an identity output is spent by whoever
 * says so, as long as the identity isn't revoked), nothing shielded, no currencies but the native one, and `getinfo` says only what our
 * programs read. So who may revoke and recover an identity isn't checked here: `revoke` and `recover` are its owner's, by their name.
 */
const crypto = require('node:crypto');
const http = require('node:http');
const bs58check = require('bs58check');
const utxolib = require('@bitgo/utxo-lib');
const prim = require('verus-typescript-primitives');
const { secp256k1 } = require('@noble/curves/secp256k1');

const NET = utxolib.networks.verustest;
const CHAIN_ID = 'iJhCezBExJHvtyH3fGhNnt2NhU4Ztkf2yq';
const PLATFORM = 'agentplatform';
const COIN = 1e8;
const MINUTE = 60_000;
const EVAL_IDENTITY_PRIMARY = 14;
const REVOKED = 0x8000;
const DATA_DESCRIPTOR = 'i4GC1YGEVD21afWudGoFJVdnfjJ5XWnCQv';

// ── signatures ──────────────────────────────────────────────────────────────

const PREFIX = Buffer.from('\x13Verus signed data:\n', 'utf8');
const sha256 = (...parts) => parts.reduce((h, p) => h.update(p), crypto.createHash('sha256')).digest();
const hash160 = (address) => Buffer.from(bs58check.decode(address)).subarray(-20);
const addressOf = (version, hash) => bs58check.encode(Buffer.concat([Buffer.from([version]), hash]));
const rAddress = (publicKey) => addressOf(0x3c, crypto.createHash('ripemd160').update(sha256(publicKey)).digest());
const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32LE(n); return b; };
function compactSize(n) {
  if (n < 0xfd) return Buffer.from([n]);
  const b = Buffer.alloc(n > 0xffff ? 5 : 3, n > 0xffff ? 0xfe : 0xfd);
  if (n > 0xffff) b.writeUInt32LE(n, 1); else b.writeUInt16LE(n, 1);
  return b;
}
const messageHash = (text) => { const bytes = Buffer.from(text, 'utf8'); return sha256(compactSize(bytes.length), bytes); };
const identityHash = (version, identity, height, hash) => (version === 1
  ? sha256(PREFIX, hash160(CHAIN_ID), u32(height), hash160(identity), hash)
  : sha256(hash160(CHAIN_ID), u32(height), hash160(identity), PREFIX, hash));

function signerOf(hash, sig) {
  if (sig.length !== 65) return null;
  try {
    const point = secp256k1.Signature.fromCompact(sig.subarray(1)).addRecoveryBit((sig[0] - 27) & 3).recoverPublicKey(hash);
    return rAddress(point.toRawBytes(((sig[0] - 27) & 4) !== 0));
  } catch { return null; }
}
function partsOf(b) {
  const version = b[0];
  const at = version === 2 ? 2 : 1;
  if ((version !== 1 && version !== 2) || b.length <= at + 4) return null;
  const sigs = [];
  let next = at + 5;
  for (let i = 0; i < b[at + 4]; i++) {
    const end = next + 1 + b[next];
    if (!(end <= b.length)) return null;
    sigs.push(b.subarray(next + 1, end));
    next = end;
  }
  return { version, height: b.readUInt32LE(at), sigs };
}
function identityAccepts(identity, hash, signature) {
  const p = partsOf(Buffer.from(signature, 'base64'));
  if (!p || Number(identity.flags) & REVOKED) return false;
  const signers = p.sigs.map((s) => signerOf(identityHash(p.version, identity.identityaddress, p.height, hash), s));
  return signers.every((s) => s !== null && identity.primaryaddresses.includes(s)) && new Set(signers).size >= identity.minimumsignatures;
}
/** What `signmessage` (version 1) and `signdata` (version 2) make for an identity with one key. */
function signAs(iAddress, wif, version, hash, height) {
  const key = utxolib.ECPair.fromWIF(wif, NET).d.toBuffer(32);
  const s = secp256k1.sign(identityHash(version, iAddress, height, hash), key, { lowS: true });
  const compact = Buffer.concat([Buffer.from([31 + s.recovery]), Buffer.from(s.toCompactRawBytes())]);
  return Buffer.concat([Buffer.from(version === 2 ? [2, 5] : [1]), u32(height), Buffer.from([1, 65]), compact]).toString('base64');
}

/** A value of a content map as the node shows it: a DataDescriptor as JSON, anything else as its hex. */
function shown(value) {
  if (typeof value !== 'string') return value;
  try {
    const v = new prim.VdxfUniValue();
    const bytes = Buffer.from(value, 'hex');
    if (v.fromBuffer(bytes) !== bytes.length) return value;
    const json = [v.toJson()].flat()[0];
    return json && typeof json === 'object' && json[DATA_DESCRIPTOR] ? json : value;
  } catch { return value; }
}
const shownContent = (map) => Object.fromEntries(Object.entries(map ?? {}).map(([key, values]) => [key, [values].flat().map(shown)]));

// ── the node ────────────────────────────────────────────────────────────────

class RpcError extends Error { constructor(code, message) { super(message); this.code = code; } }
const outpoint = (txid, n) => `${txid}:${n}`;
const newKey = () => { const kp = utxolib.ECPair.makeRandom({ network: NET }); return { wif: kp.toWIF(), address: kp.getAddress() }; };

/**
 * @param {{now?: () => number, startHeight?: number, log?: (line: string) => void}} [o]
 */
async function createNode({ now = Date.now, startHeight = 200 } = {}) {
  const blocks = []; // by height
  const byHash = new Map();
  const txs = new Map(); // txid → {txid, hex, tx, vin, vout, height (null: waits), time, identities}
  const coins = new Map(); // outpoint → {address, satoshis, script, height}
  const spent = new Map(); // outpoint → {txid, index}
  const waiting = new Set(); // the mempool
  const names = new Map(); // lower-case full name without @ → i-address
  const history = new Map(); // i-address → [{identity, height, txid, vout, blockhash}]
  const wallet = new Map(); // address or i-address → wif, what the node itself can sign for
  const node = { down: false, holdBlocks: false, calls: new Map(), broadcasts: [], refuse: null };

  const tip = () => blocks.length - 1;
  const seconds = () => Math.floor(now() / 1000);

  function addBlock(time) {
    const height = blocks.length;
    const block = { height, time, hash: crypto.randomBytes(32).toString('hex'), previousblockhash: blocks.at(-1)?.hash, tx: [...waiting] };
    blocks.push(block);
    byHash.set(block.hash, block);
    for (const txid of waiting) {
      const tx = txs.get(txid);
      Object.assign(tx, { height, time });
      for (const { n } of tx.vout) { const c = coins.get(outpoint(txid, n)); if (c) c.height = height; }
      for (const id of tx.identities) {
        const { identityaddress, name, parent } = id.identity;
        names.set(fullName(name, parent).toLowerCase(), identityaddress);
        history.set(identityaddress, [...(history.get(identityaddress) ?? []), { ...id, height, txid, blockhash: block.hash }]);
      }
    }
    waiting.clear();
    return block;
  }

  // ── reading a transaction from its bytes ──
  function readOutput({ script, value }, n) {
    const out = { value: value / COIN, valueSat: value, n, scriptPubKey: { hex: script.toString('hex'), type: 'nonstandard' } };
    const chunks = utxolib.script.decompile(script) ?? [];
    let evalCode = null;
    try { evalCode = Buffer.isBuffer(chunks[2]) ? utxolib.OptCCParams.fromChunk(chunks[2]).evalCode : null; } catch { /* no smart output */ }
    if (Number(evalCode) === EVAL_IDENTITY_PRIMARY) {
      const s = new prim.IdentityScript();
      s.fromBuffer(script);
      const read = s.getIdentity().toJson();
      const identity = { ...read, contentmultimap: shownContent(read.contentmultimap) };
      Object.assign(out.scriptPubKey, { type: 'cryptocondition', addresses: [identity.identityaddress, ...identity.primaryaddresses], identityprimary: identity });
      return { out, identity };
    }
    try {
      const { destinations } = utxolib.smarttxs.unpackOutput({ script, value }, CHAIN_ID);
      Object.assign(out.scriptPubKey, { type: script[0] === 0x76 ? 'pubkeyhash' : 'cryptocondition', addresses: destinations });
    } catch { /* an OP_RETURN, or nothing we know */ }
    return { out };
  }

  function take(hex, { minted = false } = {}) {
    let tx;
    try { tx = utxolib.Transaction.fromHex(hex, NET); } catch { throw new RpcError(-22, 'TX decode failed'); }
    const txid = tx.getId();
    const known = txs.get(txid);
    if (known) { if (known.height === null) return txid; throw new RpcError(-27, 'transaction already in block chain'); }
    if (node.refuse) throw new RpcError(...node.refuse);
    if (tx.expiryHeight && tx.expiryHeight <= tip()) throw new RpcError(-26, '16: tx-overwinter-expired');
    const vin = [];
    let sum = 0;
    if (!minted) {
      for (const [i, input] of tx.ins.entries()) {
        const from = outpoint(Buffer.from(input.hash).reverse().toString('hex'), input.index);
        const c = coins.get(from);
        if (!c || spent.has(from)) throw new RpcError(-25, spent.has(from) && !waiting.has(spent.get(from).txid) ? 'bad-txns-inputs-spent' : '16: bad-txns-inputs-missingorspent');
        const isTaken = !c.address.startsWith('R') && Boolean(Number(history.get(c.address)?.at(-1).identity.flags) & REVOKED);
        if (isTaken || (c.address.startsWith('R') && !isSigned(tx, i, c))) throw new RpcError(-26, '16: mandatory-script-verify-flag-failed (Script evaluated without error but finished with a false/empty top stack element)');
        sum += c.satoshis;
        vin.push({ txid: from.slice(0, 64), vout: input.index, address: c.address, addresses: [c.address], value: c.satoshis / COIN, valueSat: c.satoshis, sequence: input.sequence });
      }
      if (sum < tx.outs.reduce((s, o) => s + o.value, 0)) throw new RpcError(-26, '16: bad-txns-in-belowout');
    } else vin.push({ coinbase: '00', sequence: 0xffffffff });

    const read = tx.outs.map(readOutput);
    const entry = { txid, hex, vin, vout: read.map((r) => r.out), height: null, time: seconds(), expiryheight: tx.expiryHeight ?? 0, identities: read.flatMap((r, n) => (r.identity ? [{ identity: r.identity, vout: n }] : [])) };
    txs.set(txid, entry);
    vin.forEach((v, index) => { if (v.txid) spent.set(outpoint(v.txid, v.vout), { txid, index }); });
    for (const { out, identity } of read) {
      const address = identity ? identity.identityaddress : out.scriptPubKey.addresses?.[0];
      if (address) coins.set(outpoint(txid, out.n), { address, satoshis: out.valueSat, script: out.scriptPubKey.hex, height: null, isIdentity: !!identity });
    }
    waiting.add(txid);
    return txid;
  }
  function isSigned(tx, i, coin) {
    const [sig, publicKey] = utxolib.script.decompile(tx.ins[i].script) ?? [];
    if (!Buffer.isBuffer(sig) || !Buffer.isBuffer(publicKey) || rAddress(publicKey) !== coin.address) return false;
    const { signature, hashType } = utxolib.ECSignature.parseScriptSignature(sig);
    const hash = tx.hashForSignatureByNetwork(i, Buffer.from(coin.script, 'hex'), coin.satoshis, hashType);
    return utxolib.ECPair.fromPublicKeyBuffer(publicKey, NET).verify(hash, signature);
  }

  /** Coins out of nothing for this address, or an output with an identity: in the next block. */
  function mint(outputs) {
    const tx = new utxolib.Transaction(NET);
    tx.version = 4; tx.overwintered = 1; tx.versionGroupId = NET.saplingVersionGroupId ?? 0x892f2085; tx.expiryHeight = 0;
    tx.addInput(crypto.randomBytes(32), 0);
    for (const { script, value } of outputs) tx.addOutput(script, value);
    return take(tx.toHex(), { minted: true });
  }

  // ── identities ──
  const fullName = (name, parent) => (parent === CHAIN_ID ? name : `${name}.${PLATFORM}`);
  const spelled = (who) => String(who).replace(/@$/, '').replace(/\.vrsctest$/i, '').toLowerCase();
  function find(who) {
    const text = String(who ?? '');
    const iAddress = names.get(spelled(text)) ?? (history.has(text) ? text : null);
    if (!iAddress) throw new RpcError(-5, 'Identity not found');
    return iAddress;
  }
  function stateOf(iAddress, height = Infinity) {
    const states = history.get(iAddress).filter((e) => e.height <= height);
    if (states.length === 0) throw new RpcError(-5, 'Identity not found');
    return states.at(-1);
  }
  function answerFor(iAddress, state, contentmultimap = state.identity.contentmultimap) {
    const { name, parent } = state.identity;
    return {
      friendlyname: `${fullName(name, parent)}.VRSCTEST@`, fullyqualifiedname: `${fullName(name, parent)}.VRSCTEST@`,
      identity: { ...state.identity, contentmultimap }, status: Number(state.identity.flags) & REVOKED ? 'revoked' : 'active',
      canspendfor: wallet.has(iAddress), cansignfor: wallet.has(iAddress), blockheight: state.height, txid: state.txid, vout: state.vout,
    };
  }
  /**
   * A new identity with one key. Its first transaction is a block of its own.
   * @returns {{identity: string, iAddress: string, address: string, wif: string}}
   */
  node.addIdentity = (name, { contentmultimap = {}, key = newKey(), root = false, isOurs = false, flags = 0 } = {}) => {
    const parent = root ? CHAIN_ID : prim.toIAddress(`${PLATFORM}.VRSCTEST@`, 'VRSCTEST');
    const { iAddress } = bear({ name, parent, primaryaddresses: [key.address], contentmultimap, flags });
    addBlock(seconds());
    if (isOurs) { wallet.set(iAddress, key.wif); wallet.set(key.address, key.wif); }
    return { identity: `${fullName(name, parent)}@`, iAddress, ...key };
  };
  const write = (identity) => mint([{ script: prim.IdentityScript.fromIdentity(prim.Identity.fromJson(identity)).toBuffer(), value: 0 }]);
  /** The first transaction of an identity, for the next block. Nobody else named: it revokes and recovers itself. */
  function bear({ name, parent, primaryaddresses, contentmultimap = {}, revocationauthority, recoveryauthority, flags = 0 }) {
    const at = { version: 3, flags, minimumsignatures: 1, primaryaddresses, parent, name, contentmap: {}, contentmultimap, systemid: CHAIN_ID, timelock: 0 };
    const iAddress = prim.Identity.fromJson({ ...at, revocationauthority: parent, recoveryauthority: parent }).getIdentityAddress();
    return { iAddress, txid: write({ ...at, revocationauthority: revocationauthority ?? iAddress, recoveryauthority: recoveryauthority ?? iAddress }) };
  }
  /** As the wallet of `by` sends it, who has to be named for it on the chain: for the next block. Both empty the content map, and recovering keeps both authorities. */
  const taken = (what, change) => (who, by, ...more) => {
    const { identity } = stateOf(find(who));
    if (identity[`${what}authority`] !== by.iAddress) throw new Error(`${by.identity} isn't the ${what} authority of ${who}`);
    return write({ ...identity, contentmultimap: {}, ...change(...more) });
  };
  node.revoke = taken('revocation', () => ({ flags: REVOKED }));
  node.recover = taken('recovery', (address) => ({ flags: 0, primaryaddresses: [address], minimumsignatures: 1 }));

  const signWith = (who) => {
    const address = String(who).startsWith('R') ? who : find(who);
    const wif = wallet.get(address);
    if (!wif) throw new RpcError(-4, 'Private key not available');
    return { address, wif };
  };
  const touching = (addresses, tx) => tx.vin.some((v) => addresses.includes(v.address)) || tx.vout.some((o) => o.scriptPubKey.addresses?.some((a) => addresses.includes(a)));
  const view = (tx) => ({
    hex: tx.hex, txid: tx.txid, overwintered: true, version: 4, expiryheight: tx.expiryheight, vin: tx.vin, vout: tx.vout, vjoinsplit: [], valueBalance: 0, vShieldedSpend: [], vShieldedOutput: [],
    ...(tx.height === null ? {} : { blockhash: blocks[tx.height].hash, height: tx.height, confirmations: tip() - tx.height + 1, time: tx.time, blocktime: tx.time }),
  });
  const blockView = (b, isHeader) => ({ hash: b.hash, confirmations: tip() - b.height + 1, height: b.height, time: b.time, previousblockhash: b.previousblockhash, ...(isHeader ? {} : { tx: b.tx }) });
  const blockOf = (hash) => { const b = byHash.get(hash); if (!b) throw new RpcError(-5, 'Block not found'); return b; };
  const listOf = (q) => (typeof q === 'string' ? [q] : q.addresses);

  const methods = {
    getinfo: () => ({ version: 2000753, protocolversion: 170010, VRSCversion: '1.2.17', chainid: CHAIN_ID, name: 'VRSCTEST', testnet: true, blocks: tip(), longestchain: tip(), tiptime: blocks[tip()].time, connections: 8, difficulty: 1, paytxfee: 0, relayfee: 0.000001, errors: '' }),
    getblockchaininfo: () => ({ chain: 'test', name: 'VRSCTEST', chainid: CHAIN_ID, blocks: tip(), headers: tip(), bestblockhash: blocks[tip()].hash }),
    getblockcount: () => tip(),
    getblockhash: (h) => { if (!blocks[h]) throw new RpcError(-8, 'Block height out of range'); return blocks[h].hash; },
    // By hash or height, and a height as text too. With 2 the transactions stand in it whole.
    getblock: (h, detail = 1) => {
      const b = /^\d{1,9}$/.test(String(h)) ? blocks[h] : blockOf(h);
      if (!b) throw new RpcError(-8, 'Block height out of range');
      return detail === 2 ? { ...blockView(b), tx: b.tx.map((id) => view(txs.get(id))) } : blockView(b);
    },
    getrawmempool: () => [...waiting],
    getblockheader: (h) => blockView(blockOf(h), true),
    getrawtransaction: (txid, verbose = 0) => {
      const tx = txs.get(txid);
      if (!tx) throw new RpcError(-5, 'No information available about transaction');
      return verbose ? view(tx) : tx.hex;
    },
    decoderawtransaction: (hex) => {
      const tx = utxolib.Transaction.fromHex(hex, NET);
      return { txid: tx.getId(), vin: tx.ins.map((i) => ({ txid: Buffer.from(i.hash).reverse().toString('hex'), vout: i.index })), vout: tx.outs.map((o, n) => readOutput(o, n).out), expiryheight: tx.expiryHeight };
    },
    sendrawtransaction: (hex) => { const txid = take(hex); node.broadcasts.push({ txid, hex, at: now() }); return txid; },
    gettxout: (txid, n, withMempool = true) => {
      const c = coins.get(outpoint(txid, n));
      const by = spent.get(outpoint(txid, n));
      if (!c || (by && (withMempool || !waiting.has(by.txid)))) return null;
      return { bestblock: blocks[tip()].hash, confirmations: c.height === null ? 0 : tip() - c.height + 1, value: c.satoshis / COIN, scriptPubKey: { hex: c.script, addresses: [c.address] } };
    },
    getspentinfo: ({ txid, index }) => {
      const by = spent.get(outpoint(txid, index));
      if (!by || txs.get(by.txid).height === null) throw new RpcError(-5, 'Unable to get spent info');
      return { ...by, height: txs.get(by.txid).height };
    },
    // As the address index of the node: what waits doesn't count, neither as a coin nor as spent.
    getaddressutxos: (q) => [...coins].filter(([key, c]) => c.height !== null && !c.isIdentity && listOf(q).includes(c.address) && !(spent.has(key) && !waiting.has(spent.get(key).txid)))
      .map(([key, c]) => ({ address: c.address, txid: key.slice(0, 64), outputIndex: Number(key.slice(65)), script: c.script, satoshis: c.satoshis, height: c.height, isspendable: 1, blocktime: blocks[c.height].time })),
    getaddressmempool: (q) => [...waiting].map((id) => txs.get(id)).filter((tx) => touching(listOf(q), tx)).map((tx) => ({ txid: tx.txid, address: listOf(q)[0], timestamp: tx.time })),
    getaddresstxids: (q) => [...txs.values()].filter((tx) => tx.height !== null && (!q.start || (tx.height >= q.start && tx.height <= q.end)) && touching(listOf(q), tx)).sort((a, b) => a.height - b.height).map((tx) => tx.txid),
    getaddressdeltas: (q) => methods.getaddresstxids(q).map((id) => txs.get(id)).flatMap((tx) => [
      ...tx.vin.filter((v) => listOf(q).includes(v.address)).map((v, index) => ({ satoshis: -v.valueSat, txid: tx.txid, index, height: tx.height, address: v.address })),
      ...tx.vout.filter((o) => listOf(q).includes(o.scriptPubKey.addresses?.[0])).map((o) => ({ satoshis: o.valueSat, txid: tx.txid, index: o.n, height: tx.height, address: o.scriptPubKey.addresses[0] })),
    ]),
    getaddressbalance: (q) => {
      const received = methods.getaddressdeltas(q).filter((d) => d.satoshis > 0).reduce((s, d) => s + d.satoshis, 0);
      return { received, balance: methods.getaddressutxos(q).reduce((s, c) => s + c.satoshis, 0) };
    },
    validateaddress: (a) => ({ isvalid: /^[Ri][1-9A-HJ-NP-Za-km-z]{33}$/.test(a), address: a, ismine: wallet.has(a) }),
    // -1: with what waits for a block. The real one's height of such a state wasn't looked up; here it is 0.
    getidentity: (who, height = 0) => {
      const isIt = ({ identityaddress, name, parent }) => who === identityaddress || spelled(who) === fullName(name, parent).toLowerCase();
      const soon = height === -1 && [...waiting].flatMap((txid) => txs.get(txid).identities.map((id) => ({ ...id, txid, height: 0 }))).findLast(({ identity }) => isIt(identity));
      if (soon) return answerFor(soon.identity.identityaddress, soon);
      const id = find(who);
      return answerFor(id, stateOf(id, height > 0 ? height : Infinity));
    },
    getidentitycontent: (who, from = 0, to = 0) => {
      const id = find(who);
      const states = history.get(id).filter((e) => e.height >= from && (to <= 0 || e.height <= to));
      const all = {};
      for (const { identity } of states) for (const [key, values] of Object.entries(identity.contentmultimap ?? {})) (all[key] ??= []).push(...[].concat(values));
      return { ...answerFor(id, stateOf(id), all), fromheight: from, toheight: to > 0 ? to : tip() };
    },
    getidentityhistory: (who, from = 0, to = 0) => {
      const id = find(who);
      const { identity, ...rest } = answerFor(id, stateOf(id));
      return { ...rest, history: history.get(id).filter((e) => e.height >= from && (to <= 0 || e.height <= to)).map((e) => ({ identity: e.identity, blockhash: e.blockhash, height: e.height, output: { txid: e.txid, voutnum: e.vout } })) };
    },
    // With the keys at the signature's block, or today's with `checklatest`. Of a revoked identity nothing holds (tried on 1.3.0).
    verifymessage: (who, signature, message, checklatest = false) => {
      const b = Buffer.from(String(signature), 'base64');
      if (String(who).startsWith('R')) {
        if (b.length !== 65) throw new RpcError(-5, 'Malformed base64 encoding');
        return signerOf(sha256(PREFIX, messageHash(message)), b) === who;
      }
      if (b.length === 0) throw new RpcError(-8, 'Invalid signature');
      const { identity } = stateOf(find(who), checklatest ? Infinity : partsOf(b)?.height);
      return identityAccepts(identity, messageHash(message), signature);
    },
    // With the keys that the identity had at the signature's block, as a real node does without `checklatest`.
    verifysignature: ({ address, datahash, message, signature }) => {
      const { identity } = stateOf(find(address), partsOf(Buffer.from(signature, 'base64'))?.height);
      return { signaturestatus: identityAccepts(identity, datahash ? Buffer.from(datahash, 'hex') : messageHash(message), signature) ? 'verified' : 'invalid', address, datahash, signature };
    },
    signdata: ({ address, datahash, message }) => {
      const { address: iAddress, wif } = signWith(address);
      const hash = datahash ? Buffer.from(datahash, 'hex') : messageHash(message);
      return { address, identity: iAddress, systemid: CHAIN_ID, hashtype: 'sha256', hash: hash.toString('hex'), signature: signAs(iAddress, wif, 2, hash, tip()), signatureversion: 2, signatureheight: tip() };
    },
    signmessage: (who, message) => {
      const { address, wif } = signWith(who);
      const hash = messageHash(message);
      if (!address.startsWith('R')) return { hash: hash.toString('hex'), signature: signAs(address, wif, 1, hash, tip()) };
      const s = secp256k1.sign(sha256(PREFIX, hash), utxolib.ECPair.fromWIF(wif, NET).d.toBuffer(32), { lowS: true });
      return { hash: hash.toString('hex'), signature: Buffer.concat([Buffer.from([31 + s.recovery]), Buffer.from(s.toCompactRawBytes())]).toString('base64') };
    },
  };

  // ── a new name, as Junction41 registers one ──
  const paysOf = (amount, address) => mint([{ script: utxolib.address.toOutputScript(address, NET), value: Math.round(amount * COIN) }]);
  Object.assign(methods, {
    registernamecommitment: (name, address, referral = '', parent = CHAIN_ID) => {
      const txid = paysOf(0.0001, address);
      return { txid, namereservation: { version: 1, name, parent, salt: crypto.randomBytes(32).toString('hex'), referral, nameid: '' } };
    },
    registeridentity: ({ txid, namereservation, identity }) => {
      const tx = txs.get(txid);
      if (!tx || tx.height === null) throw new RpcError(-5, 'Invalid or unconfirmed commitment transaction id');
      if (namereservation.name !== identity.name) throw new RpcError(-8, 'Mismatched name in reservation and identity');
      if (names.has(fullName(identity.name, namereservation.parent).toLowerCase())) throw new RpcError(-8, 'Identity already exists');
      return bear({ ...identity, parent: namereservation.parent }).txid;
    },
    sendtoaddress: (address, amount) => paysOf(amount, address),
  });

  // ── what a run does with it ──
  /** The next block, or more of them, with everything that waits in the first. */
  node.mine = (n = 1, time = seconds()) => { for (let i = 0; i < n; i++) addBlock(time); return tip(); };
  /** `ms` have gone by: a block for each minute of them. The caller's clock must be set to the end already. */
  node.minePast = (ms) => { for (let left = ms - MINUTE; left >= 0; left -= MINUTE) addBlock(Math.floor((now() - left) / 1000)); return tip(); };
  node.fund = (address, amount, pieces = 4) => mint(Array.from({ length: pieces }, () => ({ script: utxolib.address.toOutputScript(address, NET), value: Math.round((amount / pieces) * COIN) })));
  node.height = tip;
  node.tx = (txid) => (txs.has(txid) ? view(txs.get(txid)) : null);
  /** The transactions that pay this address, oldest first, with how much: what waits too. */
  node.paidTo = (address) => [...txs.values()].map((tx) => ({ txid: tx.txid, from: tx.vin[0].address, height: tx.height, sats: tx.vout.filter((o) => o.scriptPubKey.addresses?.[0] === address).reduce((s, o) => s + o.valueSat, 0) }))
    .filter((p) => p.sats > 0 && p.from !== address && p.from !== undefined);
  node.identity = (who) => stateOf(find(who)).identity;

  for (let h = 0; h <= startHeight; h++) addBlock(seconds() - (startHeight - h) * 60);
  node.platform = node.addIdentity(PLATFORM, { root: true, isOurs: true, flags: 1 }); // a currency of its own: so it can have names under it

  const auth = { user: 'rig', password: crypto.randomBytes(12).toString('hex') };
  const wanted = `Basic ${Buffer.from(`${auth.user}:${auth.password}`).toString('base64')}`;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    try { for await (const c of req) chunks.push(c); } catch { return; }
    if (node.down) { res.destroy(); return; }
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.headers.authorization !== wanted) { res.writeHead(401).end(); return; }
    let id = null;
    try {
      const { method, params = [], ...rest } = JSON.parse(Buffer.concat(chunks).toString());
      id = rest.id;
      node.calls.set(method, (node.calls.get(method) ?? 0) + 1);
      if (!Object.hasOwn(methods, method)) { node.unknown = [...(node.unknown ?? []), method]; throw new RpcError(-32601, 'Method not found'); }
      send(200, { result: methods[method](...params), error: null, id });
    } catch (e) {
      if (!(e instanceof RpcError)) node.faults = [...(node.faults ?? []), e.stack];
      send(500, { result: null, error: { code: e.code ?? -1, message: e.message }, id });
    }
  });
  server.keepAliveTimeout = 60_000;
  await new Promise((r) => { server.listen(0, '127.0.0.1', r); });
  let timer = null;
  return Object.assign(node, {
    methods, port: server.address().port, url: `http://127.0.0.1:${server.address().port}`, ...auth,
    /** From now on a block every `ms`, as the real chain makes them. */
    everyBlock(ms) { clearInterval(timer); timer = setInterval(() => { if (!node.down && !node.holdBlocks) addBlock(seconds()); }, ms); },
    async close() { clearInterval(timer); server.closeAllConnections(); await new Promise((r) => { server.close(r); }); },
  });
}

module.exports = { createNode, newKey, signAs, NET, CHAIN_ID, COIN };
