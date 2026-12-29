'use strict';
/** The newest block, for what is signed with it. Where our own Verus node signs, that node says it, and Junction41 only how far it is itself. */
const { asking } = require('./ask-node');

const theirsOf = async (client) => (await client.getChainInfo()).blockHeight;

/** For what goes onto the chain. */
async function heightNow({ key, client }) {
  return key.ownNode ? asking(key.ownNode.call)('getblockcount', []) : theirsOf(client);
}

/** For what Junction41 reads right away: it knows no newer block than its own. */
async function heightForBoth({ key, client }) {
  const theirs = await theirsOf(client);
  return key.ownNode ? Math.min(theirs, await heightNow({ key, client })) : theirs;
}

module.exports = { heightNow, heightForBoth };
