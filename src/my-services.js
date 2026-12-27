'use strict';
/** The listings of a sovagent as Junction41 has them. */

/** All of them, with those that have ended: Junction41 gives no more than 100 at a time. Throws where a page doesn't come. */
async function myServices(client) {
  const first = await client.getMyServices();
  const rows = Array.isArray(first) ? [...first] : [...(first?.data ?? [])];
  for (let page = first; page?.meta?.hasMore;) {
    page = await client.request('GET', `/v1/me/services?limit=100&offset=${rows.length}`);
    if (!page?.data?.length) throw new Error('Junction41 has more listings of it, and gave none');
    rows.push(...page.data);
  }
  return rows;
}

module.exports = { myServices };
