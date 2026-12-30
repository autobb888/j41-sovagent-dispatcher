'use strict';
/**
 * The wallet of a made-up Verus node (node-fake.js), on a chain that the test keeps. It has the keys that it was given, signs with our own code, and knows
 * only what it has seen: a coin that lay there before its key came in counts for nothing until it has looked back that far, as with a real one.
 */
const http = require('node:http');
const prim = require('../../src/verus-primitives');
const utxolib = require('../../src/verus-utxo-lib');
const { openLight } = require('../../src/signer/light-package');
const { plainScript } = require('../../src/signer/ask-node');

const net = utxolib.networks.verustest;
const COIN = 1e8;
const no = (code, message) => Object.assign(new Error(message), { rpcCode: code });
const hexOf = (tx) => tx.toHex();
const read = (hex) => utxolib.Transaction.fromHex(hex, net);
const idOfInput = (i) => Buffer.from(i.hash).reverse().toString('hex');

/**
 * `identities`: () => [{iAddress, identity, prevOutput, registeredAt, height}], as they are on the chain now. `coins`: () => [{address, txid, vout, satoshis, height}].
 * `answers`: {[method]: (params) => answer} goes before what stands here, and undefined from it means: as usual.
 */
async function nodeWallet(t, { identities = () => [], coins = () => [], height = () => 5000, answers = {} } = {}) {
  const w = { keys: new Map(), asked: [], sent: [], answers, from: Infinity, isAway: false, locked: new Set() };
  const signerOf = (address) => { const k = w.keys.get(address); if (!k) throw no(-4, 'Private key not available'); return k.signer; };
  /** From which block on the wallet has seen what belongs to this address: a VerusID counts from the first state of it that was seen. */
  const seenFrom = (address) => {
    if (address.startsWith('R')) return w.keys.has(address) ? Math.min(w.from, w.keys.get(address).at + 1) : Infinity;
    const id = identities().find((x) => x.iAddress === address);
    const from = id ? seenFrom(id.identity.primaryaddresses[0]) : Infinity;
    return !id || id.height < from ? Infinity : Math.max(from, id.registeredAt); // at least one of its states has to be seen
  };
  const isSeen = (c) => c.height >= seenFrom(c.address);
  const ownerOf = (iAddress) => identities().find((x) => x.iAddress === iAddress)?.identity.primaryaddresses[0];
  const coinAt = (txid, vout) => coins().find((c) => c.txid === txid && c.vout === vout);
  const inCoins = (sats) => Number((sats / COIN).toFixed(8));
  const isLocked = ({ txid, vout }) => w.locked.has(`${txid}:${vout}`);

  const usual = {
    getblockcount: () => height(),
    getaddressmempool: () => [],
    getblockhash: () => 'a'.repeat(64),
    importprivkey([wif, , rescan]) {
      if (rescan !== false) throw no(-1, 'the test takes no look back here');
      const signer = openLight().signerOf({ wif, network: 'verustest' });
      if (!w.keys.has(signer.address)) w.keys.set(signer.address, { signer, at: height() });
      return signer.address;
    },
    rescanfromheight([from]) { w.from = Math.min(w.from, from); return { start_height: from, stop_height: height() }; },
    validateaddress([address]) {
      const isMine = address.startsWith('i') ? seenFrom(address) < Infinity : w.keys.has(address);
      return { isvalid: true, address, ismine: isMine, ...(isMine && address.startsWith('R') && { pubkey: signerOf(address).publicKey }) };
    },
    signmessage: async ([address, text]) => ({ hash: '', signature: await signerOf(address).signMessage(text) }),
    async signdata([{ address, datahash }]) {
      if (!(seenFrom(address) < Infinity)) throw no(-5, 'identity not found in the wallet');
      return { signature: await signerOf(ownerOf(address)).signDatahash({ signerIAddress: address, datahashHex: datahash, blockHeight: height() }), signatureheight: height() };
    },
    listidentities: () => identities().filter((x) => seenFrom(x.iAddress) < Infinity).map((x) => ({ identity: { ...x.identity, identityaddress: x.iAddress }, blockheight: x.height, status: 'active', canspendfor: true, cansignfor: true })),
    getidentity([iAddress]) {
      const id = identities().find((x) => x.iAddress === iAddress);
      if (!id) throw no(-5, 'Identity not found');
      return { identity: { ...id.identity, identityaddress: iAddress }, txid: id.prevOutput.txid, vout: id.prevOutput.vout, blockheight: id.height };
    },
    getidentityhistory([iAddress]) {
      const id = identities().find((x) => x.iAddress === iAddress);
      if (!id) throw no(-5, 'Identity not found');
      return { fullyqualifiedname: 'x', history: [...new Set([id.registeredAt, id.height])].map((h) => ({ identity: id.identity, height: h })) };
    },
    getaddressutxos: ([{ addresses }]) => coins().filter((c) => addresses.includes(c.address)).map((c) => ({ address: c.address, txid: c.txid, outputIndex: c.vout, script: plainScript(c.address), satoshis: c.satoshis, height: c.height })),
    gettxout: ([txid, vout]) => { const c = coinAt(txid, vout); return c ? { value: inCoins(c.satoshis), confirmations: 1 } : null; },
    getrawtransaction([txid]) {
      const its = coins().filter((c) => c.txid === txid).map((c) => ({ value: inCoins(c.satoshis), n: c.vout, scriptPubKey: { hex: plainScript(c.address), addresses: [c.address] } }));
      const id = identities().find((x) => x.prevOutput.txid === txid);
      if (id) its.push({ value: 0, n: id.prevOutput.vout, scriptPubKey: { hex: id.prevOutput.scriptHex } });
      if (!its.length) throw no(-5, 'No information available about transaction');
      return { txid, vout: its };
    },
    decoderawtransaction([hex]) {
      const tx = read(hex);
      return {
        txid: tx.getId(), locktime: tx.locktime, expiryheight: tx.expiryHeight, vjoinsplit: [], vShieldedSpend: [], vShieldedOutput: [],
        vin: tx.ins.map((i) => ({ txid: idOfInput(i), vout: i.index })), vout: tx.outs.map((o, n) => ({ value: inCoins(o.value), n, scriptPubKey: { hex: o.script.toString('hex') } })),
      };
    },
    createrawtransaction([ins, outs, , expiry]) {
      const txb = new utxolib.TransactionBuilder(net);
      txb.setVersion(4); txb.setExpiryHeight(expiry); txb.setVersionGroupId(0x892f2085);
      for (const i of ins) txb.addInput(Buffer.from(i.txid, 'hex').reverse(), i.vout, 0xffffffff);
      for (const [to, amount] of Object.entries(outs)) txb.addOutput(Buffer.from(plainScript(to), 'hex'), Math.round(Number(amount) * COIN));
      return hexOf(txb.buildIncomplete());
    },
    fundrawtransaction([hex, list, change, fee]) {
      const tx = read(hex);
      const need = tx.outs.reduce((s, o) => s + o.value, 0) + Math.round(Number(fee) * COIN);
      let has = tx.ins.reduce((s, i) => s + coinAt(idOfInput(i), i.index).satoshis, 0);
      for (const { txid, voutnum } of list) {
        const c = coinAt(txid, voutnum);
        if (!c) throw no(-32602, 'Invalid or spent UTXO in UTXO list');
        if (has >= need || !isSeen(c)) continue; // one that is locked is taken all the same, since it is named (tried with verusd 1.3.0-3)
        tx.addInput(Buffer.from(txid, 'hex').reverse(), voutnum, 0xffffffff);
        has += c.satoshis;
      }
      if (has < need) throw no(-6, 'Insufficient funds');
      if (has > need) tx.addOutput(Buffer.from(plainScript(change), 'hex'), has - need);
      return { hex: hexOf(tx), changepos: has > need ? tx.outs.length - 1 : -1, fee: Number(fee) };
    },
    async signrawtransaction([hex]) {
      const tx = read(hex);
      if (tx.ins.every((i) => i.script.length > 0)) return { hex, complete: true }; // a write comes signed
      const its = tx.ins.map((i) => coinAt(idOfInput(i), i.index));
      if (!its.every((c) => c && isSeen(c))) return { hex, complete: false, errors: [{ error: 'Opcode missing or not understood' }] };
      const { address } = its[0];
      const paid = tx.outs.map((o) => ({ amount: o.value / COIN, script: o.script.toString('hex') }));
      const names = [...w.known, ...its.map((c) => c.address)];
      const outputs = paid.map((o) => ({ amount: o.amount, address: names.find((a) => plainScript(a) === o.script) }));
      const last = outputs.at(-1).address === address && outputs.length > 1 ? outputs.pop() : null;
      const sum = its.reduce((s, c) => s + c.satoshis, 0) - tx.outs.reduce((s, o) => s + o.value, 0);
      const { rawhex } = await signerOf(address.startsWith('i') ? ownerOf(address) : address).buildMultiPayment({
        outputs, utxos: its.map((c) => ({ txid: c.txid, vout: c.vout, satoshis: c.satoshis, script: plainScript(c.address), address: c.address })),
        changeAddress: last?.address ?? address, fee: sum, expiryHeight: tx.expiryHeight,
      });
      return { hex: rawhex, complete: true };
    },
    updateidentity([json, , , fee, from]) {
      const next = prim.Identity.fromJson(json);
      const iAddress = next.getIdentityAddress();
      const { prevOutput, identity } = identities().find((x) => x.iAddress === iAddress);
      const feeSats = Math.round(Number(fee) * COIN);
      const pays = coins().filter((c) => c.address === from && isSeen(c) && !isLocked(c)).sort((a, b) => b.satoshis - a.satoshis).slice(0, 1);
      const change = pays.reduce((s, c) => s + c.satoshis, 0) - feeSats;
      const tx = read(signerOf(identity.primaryaddresses[0]).signIdentityWrite({
        script: prim.IdentityScript.fromIdentity(next).toBuffer(), coins: change >= 0 ? pays : [], change, prevOutput, expiryHeight: height() + 21,
      }));
      if (tx.outs[1]) tx.outs[1].script = Buffer.from(plainScript(from), 'hex'); // what is left goes back to where it came from, also to an i-address
      return hexOf(tx);
    },
    // In its memory alone: a real one starts with none.
    listlockunspent: () => [...w.locked].map((c) => ({ txid: c.slice(0, 64), vout: Number(c.slice(65)) })),
    lockunspent([isFree, its]) { for (const { txid, vout } of its) w.locked[isFree ? 'delete' : 'add'](`${txid}:${vout}`); return true; },
    sendrawtransaction([hex]) { w.sent.push(hex); return read(hex).getId(); },
  };
  w.known = [];
  w.call = async (method, params = []) => {
    w.asked.push({ method, params });
    const own = await w.answers[method]?.(params);
    if (own !== undefined) return own;
    if (!usual[method]) return undefined;
    if (method === 'createrawtransaction') w.known.push(...Object.keys(params[1]));
    return usual[method](params);
  };
  w.methods = () => w.asked.map((a) => a.method);

  // For the script in the place of verusd: 404 is "that is for you to say".
  const server = http.createServer((q, r) => {
    let s = '';
    q.on('data', (d) => { s += d; });
    q.on('end', () => {
      if (w.isAway) return void q.socket.destroy();
      const { method, params } = JSON.parse(s);
      w.call(method, params).then((result) => (result === undefined ? r.writeHead(404).end() : r.writeHead(200).end(JSON.stringify({ result, error: null }))),
        (e) => r.writeHead(500).end(JSON.stringify({ result: null, error: { code: e.rpcCode ?? -1, message: e.message } })));
    });
  });
  server.keepAliveTimeout = 600_000; // else the next question of a busy machine meets a connection that is just being closed
  await new Promise((done) => { server.listen(0, '127.0.0.1', done); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  w.url = `http://127.0.0.1:${server.address().port}`;
  return w;
}

module.exports = { nodeWallet };
