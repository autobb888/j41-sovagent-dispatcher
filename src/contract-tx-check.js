'use strict';
/**
 * Wiring fix wave (R3): the seller's own look at a contract payment, through the dispatcher's chain source (the Verus
 * node its key checks use), so a payment is credited on more than Junction41's word.
 *
 * check(txid, {pay, amount, currency}) is true only when the node holds the transaction (in its mempool or a block of
 * the chain it follows) and the transaction gives `pay` at least `amount` in outputs that `pay` alone can spend. How
 * many confirmations an amount needs is Junction41's rule, applied before it reports the payment as credited.
 *
 * - not found, orphaned, too little, another destination, another currency: false (not credited; the seller runtime asks
 *   again);
 * - no answer (unreachable, refused, still starting): null (W3). Not credited either, but it says nothing of the payment;
 * - the node does not offer getrawtransaction (a shared public node may not): there is no chain source for payments, so
 *   Junction41's word stands, as with no chain source at all. Said once in the log.
 */

const { toSats } = require('./access-contract-seller');

const RPC_METHOD_NOT_FOUND = -32601;
/** True for the failure of a node that does not offer getrawtransaction: it can confirm no payment. */
const looksUpNothing = (e) => Boolean(e && e.code === 'CHAIN_RPC_ERROR' && e.rpcCode === RPC_METHOD_NOT_FOUND);
/** The coin of the dispatcher's chain: the amounts read here are its amounts, and contracts are paid in nothing else. */
const NATIVE = new Set(['VRSC', 'VRSCTEST']);

/**
 * Outputs one destination alone can spend, as Junction41 counts them (the list below): an address
 * listed on any other script may not be able to spend it, or not alone.
 */
const SINGLE_KEY_SCRIPTS = [
  /^76a914[0-9a-f]{40}88ac$/, // P2PKH (R-address)
  /^21[0-9a-f]{66}ac$/, // P2PK, compressed key
  /^41[0-9a-f]{130}ac$/, // P2PK, uncompressed key
  /^050403000000cc1a040300010114[0-9a-f]{40}75$/, // one key id, no master
  /^050403000000cc1b04030001011504[0-9a-f]{40}75$/, // one i-address, no master
];

/** What `tx` gives `pay`, in outputs only `pay` can spend: the satoshis of each. */
function outputsTo(tx, pay) {
  const outputs = [];
  for (const out of Array.isArray(tx.vout) ? tx.vout : []) {
    const s = (out && out.scriptPubKey) || {};
    if (!Array.isArray(s.addresses) || s.addresses.length !== 1 || s.addresses[0] !== pay) continue;
    const hex = String(s.hex || '').toLowerCase();
    if (!SINGLE_KEY_SCRIPTS.some((re) => re.test(hex))) continue;
    const v = Number.isInteger(out.valueSat) ? out.valueSat : Math.round(Number(out.value) * 1e8);
    if (Number.isSafeInteger(v) && v > 0) outputs.push(BigInt(v));
  }
  return outputs;
}
/** The same together. */
const satsTo = (tx, pay) => outputsTo(tx, pay).reduce((sum, sats) => sum + sats, 0n);

/**
 * @param {object} o
 * @param {{getTransaction?: (txid: string) => Promise<object|null>}} o.source - the chain source (chainSourceFromConfig)
 * @returns {null|((txid: string, want: {pay: string, amount: string, currency: string}) => Promise<boolean|null>)} null when
 *   the dispatcher has no chain source
 */
function createTxCheck({ source, log = () => {} }) {
  if (!source || typeof source.getTransaction !== 'function') return null;
  let told = false;
  return async (txid, { pay, amount, currency }) => {
    const no = (why) => { log(`payment ${txid.slice(0, 12)}…: ${why}`); return false; };
    if (!NATIVE.has(String(currency))) return no(`this node's amounts are not in ${String(currency).slice(0, 40)}`);
    let tx;
    try {
      tx = await source.getTransaction(txid);
    } catch (e) {
      if (looksUpNothing(e)) {
        if (!told) log('the chain source does not look up transactions (getrawtransaction): contract payments are credited on Junction41\'s word. To check them yourself, set [chain] rpc_url to a node of your own.');
        told = true;
        return true;
      }
      no(`not checked: ${String((e && e.message) || e).slice(0, 200)}`);
      return null;
    }
    if (!tx) return no('the chain source has not seen it');
    if (tx.txid !== txid) return no('the chain source answered another transaction');
    // In a block, but none of the chain the node follows.
    if (tx.blockhash && !(Number(tx.confirmations) > 0)) return no('its block is not on the chain');
    const got = satsTo(tx, pay);
    if (got < toSats(String(amount))) return no(`it gives ${pay} ${got} satoshis, not ${amount}`);
    return true;
  };
}

/** How long one look at the two heights is good for (seconds), and how long it may take (ms): an owner's view waits for it. */
const LAG_KEPT_S = 60;
const LAG_WAIT_MS = 5000;
/**
 * Fix round 3 (W3): how far the chain source is behind Junction41's node, in blocks (0: it is not), or null when either of
 * them gives no height in time. Asked at most once a minute, whoever wants to know (requests, the owner's views).
 * @param {{source: {getHeight?: Function}, j41: {getHeight: Function}, now: () => number, waitMs?: number}} o
 * @returns {() => Promise<number|null>}
 */
function createNodeLag({ source, j41, now, waitMs = LAG_WAIT_MS }) {
  let last = null; // { at, blocks: a promise }
  return () => {
    if (!source || typeof source.getHeight !== 'function') return Promise.resolve(null);
    if (!last || now() - last.at >= LAG_KEPT_S) {
      let timer;
      const late = new Promise((r) => { timer = setTimeout(r, waitMs, null); });
      const lag = Promise.all([j41.getHeight(), source.getHeight()]).then(([theirs, ours]) => Math.max(0, theirs - ours)).catch(() => null);
      last = { at: now(), blocks: Promise.race([lag, late]).finally(() => clearTimeout(timer)) };
    }
    return last.blocks;
  };
}

module.exports = { createTxCheck, createNodeLag, outputsTo, satsTo, looksUpNothing };
