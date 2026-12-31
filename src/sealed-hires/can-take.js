'use strict';
/**
 * Which kinds of sealed order the sovagents of this program can keep at this moment: the words for them in X-J41-Reads (../app-id.js has those that always stand). A computer
 * has to be there and has to be reached, and so has a model. Without its word Junction41 sends the seller no such order, so no buyer pays for one that nobody could give them.
 */
const { READS_ORDERS } = require('@junction41/sovagent-sdk/dist/hires/order.js');

/** Of these kinds, by what the listing says that it is. */
const KINDS = Object.freeze({ computer: 'gpu-rental', model: 'api-endpoint' });
const WORDS = Object.freeze(Object.keys(KINDS).map((kind) => READS_ORDERS[kind]));

/**
 * @param {object} o
 * @param {(agentInfo: object) => string[]} o.sells - the types of its listings
 * @param {Record<string, (agentInfo: object) => Promise<string|null>|string|null>} o.trouble - by kind: why it can't give one now, as a code
 */
function createCanTake({ sells, trouble }) {
  const last = new Map(); // sovagent → its words by the last look
  async function look(agentInfo) {
    const types = sells(agentInfo);
    const words = [];
    for (const [kind, type] of Object.entries(KINDS)) if (types.includes(type) && !await trouble[kind](agentInfo)) words.push(READS_ORDERS[kind]);
    last.set(agentInfo.id, words);
  }
  return {
    /** By the last look. None before the first one. */
    words: (id) => last.get(id) ?? [],
    /** Looks again. Only the first look is waited for: later the one before is good enough until this one is done. */
    async freshen(agentInfo) {
      const its = look(agentInfo).catch(() => { last.set(agentInfo.id, []); });
      if (!last.has(agentInfo.id)) await its;
    },
  };
}

module.exports = { WORDS, createCanTake };
