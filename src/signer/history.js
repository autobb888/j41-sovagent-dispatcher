'use strict';
/**
 * The updates of a sovagent's own VerusID, where our own Verus node signs: which of its offers count, and what an earlier write has left undone, is read out of
 * them and signed again. So they come from that node, and Junction41 isn't asked.
 */
const refuse = require('../node/refuse');
const { asking } = require('./ask-node');

const LIMIT_MS = 30_000;

/**
 * In the form of the SDK's getIdentityHistory. Throws where the node doesn't have it, and then nothing is written.
 * @param {{node: {call: Function}, who: string, heightStart?: number, heightEnd?: number}} o `who`: the i-address
 */
async function historyThroughNode({ node, who, heightStart = 0, heightEnd = 0 }) {
  const is = await asking(node.call)('getidentityhistory', [who, heightStart, heightEnd], { timeoutMs: LIMIT_MS });
  const history = is?.history;
  if (!Array.isArray(history) || !history.length || !history.every((e) => e?.identity?.identityaddress === who && Number.isSafeInteger(e.height) && e.height > 0)) {
    throw refuse('NODE_NO_HISTORY', 'Your Verus node gave no updates of this VerusID that can be read. Nothing was signed.');
  }
  return { data: { identity: who, history } };
}

module.exports = { historyThroughNode };
