'use strict';
/**
 * Our own node as the Verus node of a chain source (access-contract-keycheck.js), with the answers and the errors of chain-rpc.js. It has to be ready for
 * that, also for what it would answer sooner: one that is behind, or on another branch, names the keys of before.
 */
const { CHAINS, DEFAULT_TIMEOUT_MS, chainRpcError } = require('../chain-rpc');

/** @param {{node: () => {state: Function, look: Function, call: Function}, network: 'verustest'|'verus'}} o */
function ownNodeRpc({ node, network }) {
  let lastError = null;
  const away = (why) => chainRpcError('CHAIN_RPC_UNREACHABLE', `your own Verus node doesn't say it now: ${why} (j41-dispatcher node status)`);

  async function ask(method, params) {
    const own = node();
    const s = own.state().code === 'NODE_NOT_LOOKED' ? await own.look() : own.state();
    if (!s.isReady) throw away(s.line);
    try { return await own.call(method, params, { timeoutMs: DEFAULT_TIMEOUT_MS }); } catch (e) {
      throw e.code === 'NODE_SAID_NO' && Number.isInteger(e.rpcCode) ? chainRpcError('CHAIN_RPC_ERROR', e.message, { rpcCode: e.rpcCode }) : away(e.message);
    }
  }

  return {
    async call(method, params) {
      try {
        const answer = await ask(method, params);
        lastError = null;
        return answer;
      } catch (e) {
        if (e.code === 'CHAIN_RPC_UNREACHABLE') lastError = { code: e.code, message: e.message };
        throw e;
      }
    },
    describe: () => ({ kind: 'own-node', isOwn: true, state: 'configured', url: 'your own Verus node', network, expect: CHAINS[network].name, auth: 'basic', seen: null, verified: lastError === null, lastError }),
  };
}

module.exports = { ownNodeRpc };
