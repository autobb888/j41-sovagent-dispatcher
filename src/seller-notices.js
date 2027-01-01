'use strict';
/**
 * What Junction41 says about a seller's own side with the list of their jobs (`meta.notices`): that this program is too old to
 * sell data, for example, or that complaints wait for an answer. It comes with every poll and for every agent, and is shown once
 * until it was over. What names a version that is needed is about this program, so once is enough for all agents here. Anything
 * else is about the one seller, and said for each of them. A code that nobody here knows is shown by its message as any other.
 *
 * Right after an update the first answer is still about the version of before. To update isn't said to who has the version that is asked for.
 */
const { printableText } = require('./hire');

const MAX = 5; // more than there are kinds of them
const LENGTH = 600;

/** Junction41 speaks to the seller. Of one that is hosted here, only the owner can do all that is asked (lists/attention.js says it of each complaint). */
const FOR_A_HOST = { COMPLAINTS_UNANSWERED: ' Only its owner can give money back, and sees this at Junction41.' };

/** With these Junction41 takes no order for something that the seller has for sale. */
const NO_ORDERS = ['DISPATCHER_TOO_OLD', 'DISPATCHER_VERSION_UNKNOWN', 'ORDERS_NOT_TAKEN', 'SEALED_KEY_MISSING'];

/** Is `version` at least `needs`? Of what isn't a version nobody knows, so no. */
function isEnough(version, needs) {
  const [have, want] = [version, needs].map((v) => /^(\d+)\.(\d+)\.(\d+)$/.exec(v)?.slice(1).map(Number));
  if (!have || !want) return false;
  const at = have.findIndex((n, i) => n !== want[i]);
  return at < 0 || have[at] > want[at];
}

/**
 * @param {object} o
 * @param {(line: string) => void} o.log
 * @param {(agentInfo: {id: string}) => boolean} [o.isGuest] - this computer runs it for somebody else
 * @param {string} [o.version] - of this program
 */
function createNotices({ log, isGuest = () => false, version = require('../package.json').version, now = Date.now }) {
  const told = new Map(); // the message, with the agent where it is about that one alone -> the agents that it is true for
  const noOrders = new Map(); // the agents from whom nobody can order, as Junction41 says -> since when it has said so, in ms
  return {
    /** Since when Junction41 says that nobody can order something of this agent's, in ms, or null where it doesn't. */
    ordersSince: (id) => noOrders.get(id) ?? null,
    /** The answer's `meta`, for this agent. */
    heard(agentInfo, meta) {
      const { id } = agentInfo;
      const notices = Array.isArray(meta?.notices) ? meta.notices.slice(0, MAX) : [];
      if (!notices.some((notice) => NO_ORDERS.includes(notice?.code))) noOrders.delete(id);
      else if (!noOrders.has(id)) noOrders.set(id, now());
      const texts = new Map(notices.filter((notice) => !isEnough(version, notice?.needs)).map((notice) => {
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
