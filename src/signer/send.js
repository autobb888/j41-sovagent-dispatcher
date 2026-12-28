'use strict';
/**
 * A transaction that is ready goes to the network. Where our own node signs, it is asked first, and Junction41 gets a copy.
 *
 * A no of our own node never ends the matter: a transaction that was mined long ago is refused too, once its outputs are spent and shortly before its last
 * block. The SDK knows that: after a no it asks Junction41 whether the transaction is there.
 */
const { idOf } = require('./ask-node');

const ALREADY_THERE = -27; // "transaction already in block chain"
const LIMIT_MS = 15_000;

/**
 * @param {{node: {call: Function}, broadcast: (rawhex: string) => Promise<object>, rawhex: string}} o `broadcast`: the SDK's, by Junction41
 * @returns {Promise<{txid: string, status?: string}>} as the SDK's. Its errors too: without `broadcastAmbiguous` nothing left
 */
async function sendThroughNode({ node, broadcast, rawhex }) {
  const txid = idOf(rawhex);
  let mayBeSent = true;
  try {
    if (await node.call('sendrawtransaction', [rawhex], { timeoutMs: LIMIT_MS }) === txid) return await withCopy({ txid });
  } catch (e) {
    if (e.code === 'NODE_SAID_NO' && e.rpcCode === ALREADY_THERE) return withCopy({ txid, status: 'already-in-chain' });
    mayBeSent = e.code !== 'NODE_SAID_NO' && e.wasSent !== false;
  }
  try { return await broadcast(rawhex); } catch (e) {
    throw mayBeSent && !e.broadcastAmbiguous ? Object.assign(e, { broadcastAmbiguous: true, txid }) : e;
  }

  /** Junction41 looks for a payment right after this, so its own node should have it. */
  async function withCopy(answer) {
    await broadcast(rawhex).catch(() => {});
    return answer;
  }
}

module.exports = { sendThroughNode };
