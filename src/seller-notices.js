'use strict';
/**
 * What Junction41 says about a seller's own side with the list of their jobs (`meta.notices`): that this program is too old to
 * sell data, for example. It comes with every poll and for every agent, and is shown once until it was over.
 */
const { printableText } = require('./hire');

const MAX = 5; // more than there are kinds of them
const LENGTH = 600;

/** @param {{log: (line: string) => void}} o */
function createNotices({ log }) {
  const told = new Map(); // the message -> the agents that it is true for
  return {
    /** The answer's `meta`, for this agent. */
    heard({ id }, meta) {
      const notices = Array.isArray(meta?.notices) ? meta.notices.slice(0, MAX) : [];
      const texts = new Set(notices.map((notice) => (typeof notice?.message === 'string' ? printableText(notice.message, LENGTH) : '')).filter(Boolean));
      for (const text of texts) {
        if (!told.has(text)) {
          told.set(text, new Set());
          log(`[Junction41] ${id}: ${text}`);
        }
        told.get(text).add(id);
      }
      for (const [text, agents] of told) if (!texts.has(text) && agents.delete(id) && agents.size === 0) told.delete(text);
    },
  };
}

module.exports = { createNotices };
