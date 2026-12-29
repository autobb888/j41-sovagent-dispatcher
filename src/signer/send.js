'use strict';
/**
 * A transaction that is ready goes to the network. Where our own node signs, it is asked first, and Junction41 gets a copy.
 *
 * A no of our own node never ends the matter: a transaction that was mined long ago is refused too, once its outputs are spent and shortly before its last
 * block. The SDK knows that: after a no it asks Junction41 whether the transaction is there.
 *
 * Its yes alone doesn't end it either: one that knows no other node keeps the transaction to itself, and never sends it again by itself.
 */
const refuse = require('../node/refuse');
const { idOf } = require('./ask-node');

const ALREADY_THERE = -27; // "transaction already in block chain"
const LIMIT_MS = 15_000;

/**
 * @param {{node: {call: Function}, broadcast: (rawhex: string) => Promise<object>, rawhex: string}} o `broadcast`: the SDK's, by Junction41
 * @returns {Promise<{txid: string, status?: string}>} as the SDK's. Its errors too: without `broadcastAmbiguous` nothing left
 */
async function sendThroughNode({ node, broadcast, rawhex }) {
  const txid = idOf(rawhex);
  let [isOurs, mayBeSent] = [false, true];
  try {
    isOurs = await node.call('sendrawtransaction', [rawhex], { timeoutMs: LIMIT_MS }) === txid;
  } catch (e) {
    if (e.code === 'NODE_SAID_NO' && e.rpcCode === ALREADY_THERE) {
      await copy();
      return { txid, status: 'already-in-chain' };
    }
    mayBeSent = e.code !== 'NODE_SAID_NO' && e.wasSent !== false;
  }
  if (isOurs) {
    if (await copy() || await hasPeers()) return { txid };
    throw refuse('NODE_ALONE', 'Only your own Verus node has this transaction: it knows no other node just now, and Junction41 didn\'t take it either. It has to be sent again.', { broadcastAmbiguous: true, txid });
  }
  try { return await broadcast(rawhex); } catch (e) {
    throw mayBeSent && !e.broadcastAmbiguous ? Object.assign(e, { broadcastAmbiguous: true, txid }) : e;
  }

  /** Junction41 looks for a payment right after this, so its own node should have it. Says whether it took it. */
  async function copy() {
    try { await broadcast(rawhex); return true; } catch { return false; }
  }
  async function hasPeers() {
    try { return (await node.look()).peers > 0; } catch { return false; }
  }
}

module.exports = { sendThroughNode };
