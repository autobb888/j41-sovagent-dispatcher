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

/** For the owner only: the control server gives /v1/owner/ to nobody else. */
function listRoutes(lists) {
  const route = (name, wishes) => ({
    method: 'GET', path: `/v1/owner/${name}`,
    handler: async ({ url }) => {
      try { return { status: 200, body: { data: await lists[name](wishes(url.searchParams)) } }; } catch (e) {
        if (e.status !== 400) throw e;
        return { status: 400, body: { error: e.message, code: 'bad_request' } };
      }
    },
  });
  return [
    route('attention', () => ({})),
    route('sales', (q) => ({ since: q.get('since') ?? undefined, next: q.get('next') ?? undefined, limit: q.get('limit') ?? undefined })),
    route('refunds', (q) => ({ all: q.get('all') === 'true' })),
  ];
}

module.exports = { createLists, listRoutes };
