'use strict';
/**
 * The three lists for the owner: what needs attention, what was sold, and refunds. Each answers {items, next, notAsked}, for the running
 * dispatcher's routes, for the commands and for the menu, so that they all say the same.
 */
const path = require('node:path');
const attention = require('./attention');
const refunds = require('./refunds');
const sales = require('./sales');

/** @param {{dir: string, agentsDir?: string, running?: object|null, whyNot?: string, now?: () => number}} o - `running`: see running.js */
function createLists({ dir, agentsDir = path.join(dir, 'agents'), running = null, whyNot, now }) {
  const more = { dir, ...(whyNot && { whyNot }), ...(now && { now }) };
  return {
    attention: () => attention.collect({ ...more, agentsDir, running }),
    refunds: async ({ all } = {}) => refunds.collect({ dir, all: Boolean(all) }),
    sales: ({ since, next, limit } = {}) => sales.collect({ ...more, agentIds: running?.agentIds() ?? null, jobsOf: running?.jobsOf, since, next, limit }),
  };
}

module.exports = { createLists };
