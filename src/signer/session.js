'use strict';
/**
 * SDK sessions: the one place in the dispatcher that makes a J41Agent for a sovagent. It gets the key handle and never the
 * key. `keyHolder` and not `signer`: with a `signer` the SDK behaves as in a job container, where the host decides what is
 * signed and accepts reviews.
 */
const { APP, READS } = require('../app-id');
const { isBuyer, paysFromItself } = require('../buying/role');

/**
 * @param {object|null} key a key handle from the door. Without one the session can only read what is public.
 * @param {{apiUrl: string, identityName?: string, iAddress?: string, network?: string}} options `apiUrl` is needed. The names go before what
 *   the handle says, also when they are undefined: one that was registered just now isn't in it yet. The network is the
 *   handle's, so the one that the dispatcher is set to, for the texts that it signs too. Without a handle it is `network`.
 * @returns {import('@junction41/sovagent-sdk').J41Agent}
 */
function newAgent(key, options) {
  const { J41Agent } = require('@junction41/sovagent-sdk/dist/index.js'); // at each call: tests put their own in its place
  const agent = new J41Agent({ app: APP, reads: READS, identityName: key?.identity, iAddress: key?.iAddress, ...options, network: key ? key.network : options.network, keyHolder: key || undefined });
  return isBuyer(key) ? paysFromItself(agent, 'iAddress' in options ? options.iAddress : key.iAddress) : agent;
}

module.exports = { newAgent };
