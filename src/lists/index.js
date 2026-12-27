'use strict';
/**
 * The three lists for the owner: what needs attention, what was sold, and refunds. Each answers {items, next, notAsked}, for the running
 * dispatcher's routes, for the commands and for the menu, so that they all say the same.
 */
const path = require('node:path');
const attention = require('./attention');
const refunds = require('./refunds');
const sales = require('./sales');

/** Without anybody to ask nothing is noted about anybody. */
const none = { add: async (rows) => rows.map((row) => ({ ...row, warning: null })) };

/** @param {{dir: string, agentsDir?: string, running?: object|null, whyNot?: string, warnings?: object, now?: () => number}} o - `running`: see running.js; `warnings`: warning-mark.js */
function createLists({ dir, agentsDir = path.join(dir, 'agents'), running = null, whyNot, warnings, now }) {
  const addWarnings = (warnings ?? none).add;
  const more = { dir, addWarnings, ...(whyNot && { whyNot }), ...(now && { now }) };
  return {
    attention: () => attention.collect({ ...more, agentsDir, running }),
    refunds: async ({ all } = {}) => {
      const is = refunds.collect({ dir, all: Boolean(all) });
      return { ...is, items: (await addWarnings(is.items, (r) => r.who)).map(({ who, ...rest }) => rest) };
    },
    sales: ({ since, next, limit } = {}) => sales.collect({ ...more, agentIds: running?.agentIds() ?? null, jobsOf: running?.jobsOf, since, next, limit }),
  };
}

module.exports = { createLists };
