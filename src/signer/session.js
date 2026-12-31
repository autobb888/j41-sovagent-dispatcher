'use strict';
/**
 * SDK sessions: the one place in the dispatcher that makes a J41Agent for a sovagent. It gets the key handle and never the
 * key. `keyHolder` and not `signer`: with a `signer` the SDK behaves as in a job container, where the host decides what is
 * signed and accepts reviews.
 */
const { APP, READS } = require('../app-id');
const { isBuyer, paysFromItself } = require('../buying/role');
const { withoutKept } = require('../kept-coins');
const { saysOvertaken } = require('../last-write');
const { addressOfName } = require('../verus-primitives');
const { historyThroughNode } = require('./history');
const { sendThroughNode } = require('./send');

/**
 * @param {object|null} key a key handle from the door. Without one the session can only read what is public.
 * @param {{apiUrl: string, identityName?: string, iAddress?: string, network?: string}} options `apiUrl` is needed. The names go before what
 *   the handle says, also when they are undefined: one that was registered just now isn't in it yet. The network is the
 *   handle's, so the one that the dispatcher is set to, for the texts that it signs too. Without a handle it is `network`. Where our own node
 *   signs, whatever this session sends goes there first, and the updates of its own VerusID come from there. The coins that it lists are those that
 *   nothing signed here before still needs (kept-coins.js).
 * What it says that it reads (`X-J41-Reads`) is the sovagent's own: one that can hire helpers says so too (helpers/setting.js).
 * @returns {import('@junction41/sovagent-sdk').J41Agent}
 */
function newAgent(key, options) {
  const { J41Agent } = require('@junction41/sovagent-sdk/dist/index.js'); // at each call: tests put their own in its place
  const agent = new J41Agent({ app: APP, reads: key?.reads?.() ?? READS, identityName: key?.identity, iAddress: key?.iAddress, ...options, network: key ? key.network : options.network, keyHolder: key || undefined });
  const { ownNode: node } = key ?? {};
  if (node) {
    const broadcast = agent.client.broadcast.bind(agent.client);
    agent.client.broadcast = (rawhex) => sendThroughNode({ node, broadcast, rawhex });
    const theirs = agent.client.getIdentityHistory.bind(agent.client);
    const own = 'iAddress' in options ? options.iAddress : key.iAddress ?? addressOfName(key.identity, key.network);
    agent.client.getIdentityHistory = (o = {}, ...more) => (o.identity || !own ? theirs(o, ...more) : historyThroughNode({ node, who: own, ...o }));
  }
  if (key) withoutKept(agent.client, async () => (node ? node.call('getblockcount', []) : (await agent.client.getChainInfo())?.blockHeight));
  saysOvertaken(agent);
  return isBuyer(key) ? paysFromItself(agent, 'iAddress' in options ? options.iAddress : key.iAddress) : agent;
}

module.exports = { newAgent };
