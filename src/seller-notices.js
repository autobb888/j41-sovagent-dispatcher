'use strict';
/**
 * What Junction41 says about a seller's own side with the list of their jobs (`meta.notices`): that this program is too old to
 * sell data, for example, or that complaints wait for an answer. It comes with every poll and for every agent, and is shown once
 * until it was over. What names a version that is needed is about this program, so once is enough for all agents here. Anything
 * else is about the one seller, and said for each of them. A code that nobody here knows is shown by its message as any other.
 */
const { printableText } = require('./hire');

const MAX = 5; // more than there are kinds of them
const LENGTH = 600;

/** Junction41 speaks to the seller. Of one that is hosted here, only the owner can do all that is asked (lists/attention.js says it of each complaint). */
const FOR_A_HOST = { COMPLAINTS_UNANSWERED: ' Only its owner can give money back, and sees this at Junction41.' };

/** @param {{log: (line: string) => void, isGuest?: (agentInfo: {id: string}) => boolean}} o - `isGuest`: this computer runs it for somebody else */
function createNotices({ log, isGuest = () => false }) {
  const told = new Map(); // the message, with the agent where it is about that one alone -> the agents that it is true for
  return {
    /** The answer's `meta`, for this agent. */
    heard(agentInfo, meta) {
      const { id } = agentInfo;
      const notices = Array.isArray(meta?.notices) ? meta.notices.slice(0, MAX) : [];
      const texts = new Map(notices.map((notice) => {
        const text = typeof notice?.message === 'string' ? printableText(notice.message, LENGTH) : '';
        return [text && notice.needs ? text : `${id} ${text}`, { text, code: String(notice?.code) }];
      }).filter(([, { text }]) => text));
      for (const [key, { text, code }] of texts) {
        if (!told.has(key)) {
          told.set(key, new Set());
          log(`[Junction41] ${id}: ${text}${Object.hasOwn(FOR_A_HOST, code) && isGuest(agentInfo) ? FOR_A_HOST[code] : ''}`);
        }
        told.get(key).add(id);
      }
      for (const [key, agents] of told) if (!texts.has(key) && agents.delete(id) && agents.size === 0) told.delete(key);
    },
  };
}

module.exports = { createNotices };
