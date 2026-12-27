'use strict';
/** The lists over the control server, for the owner only: it gives /v1/owner/ to nobody else. */

/** @param {object} lists - createLists'
 * @param {object|null} warnings - createWarnings' (warning-mark.js), for the page in the browser: it asks for the accounts that it shows */
function listRoutes(lists, warnings = null) {
  const answer = (list) => async ({ url }) => {
    try { return { status: 200, body: { data: await list(url.searchParams) } }; } catch (e) {
      if (e.status !== 400) throw e;
      return { status: 400, body: { error: e.message, code: 'bad_request' } };
    }
  };
  return [
    { method: 'GET', path: '/v1/owner/attention', handler: answer(() => lists.attention()) },
    { method: 'GET', path: '/v1/owner/sales', handler: answer((q) => lists.sales({ since: q.get('since') ?? undefined, next: q.get('next') ?? undefined, limit: q.get('limit') ?? undefined })) },
    { method: 'GET', path: '/v1/owner/refunds', handler: answer((q) => lists.refunds({ all: q.get('all') === 'true' })) },
    { method: 'GET', path: '/v1/owner/warnings', handler: answer(async (q) => [...await warnings?.of((q.get('accounts') ?? '').split(',').slice(0, 100)) ?? []].map(([account, warning]) => ({ account, warning }))) },
  ];
}

module.exports = { listRoutes };
