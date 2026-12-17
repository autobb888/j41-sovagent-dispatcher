'use strict';
/**
 * Junction41's lists of jobs, page by page, and which of the open orders a poll looks at.
 *
 * An order waits for its seller for 24 hours, behind whatever came after it. So all of them are read, and each is looked
 * at in its turn: the checks of who may buy and from which listing ask Junction41 some three times for each order, also
 * of one that they hold back, and while they do no other agent has its turn.
 */

const PAGE = 100; // Junction41 gives no more at once
const MAX_PAGES = 20; // a session may ask 30 times a minute, and the poll asks for four other lists
/** How many orders of an agent a poll looks at. Junction41's two lists of 20 were the end before. */
const AT_ONCE = 50;

/**
 * Asks for pages until a short one, or one with nothing new (a server that doesn't know `offset`).
 * @param {(page: {limit: number, offset: number}) => Promise<object[]>} fetchPage
 * @returns {Promise<{jobs: object[], hasMore: boolean}>} each job once. `hasMore`: the last page was full too
 */
async function readPages(fetchPage, { pageSize, maxPages }) {
  const jobs = new Map();
  for (let page = 0; page < maxPages; page += 1) {
    const rows = await fetchPage({ limit: pageSize, offset: page * pageSize });
    const list = Array.isArray(rows) ? rows : [];
    const before = jobs.size;
    for (const row of list) if (row && row.id) jobs.set(row.id, row);
    if (list.length < pageSize || jobs.size === before) return { jobs: [...jobs.values()], hasMore: false };
  }
  return { jobs: [...jobs.values()], hasMore: true };
}

/** A seller's open orders, the newest first. Never throws: `failed` is why a page didn't come, and those before it count. */
async function openOrders(client) {
  let failed = null;
  const { jobs, hasMore } = await readPages(async ({ limit, offset }) => {
    try {
      const answer = await client.getMyJobs({ role: 'seller', status: 'requested', limit, offset });
      return ((answer && answer.data) || []).slice(0, limit);
    } catch (e) {
      failed = e;
      return [];
    }
  }, { pageSize: PAGE, maxPages: MAX_PAGES });
  return { orders: jobs, hasMore, failed };
}

/** Whose turn it is. `waitTheirTurn(ids)` gets the open orders of a poll, the newest first, and returns those that it leaves out. */
function createTurns({ atOnce = AT_ONCE } = {}) {
  let lookedAt = new Map(); // the order's id -> the poll that looked at it last
  let poll = 0;
  return {
    waitTheirTurn(ids) {
      poll += 1;
      const oldestFirst = [...ids].reverse();
      const byTurn = oldestFirst.sort((a, b) => (lookedAt.get(a) || 0) - (lookedAt.get(b) || 0));
      const now = new Set(byTurn.slice(0, atOnce));
      lookedAt = new Map(ids.map((id) => [id, now.has(id) ? poll : lookedAt.get(id) || 0]));
      return new Set(byTurn.slice(atOnce));
    },
  };
}

module.exports = { PAGE, MAX_PAGES, AT_ONCE, readPages, openOrders, createTurns };
