'use strict';
/**
 * Junction41's lists of jobs, page by page, and which of the open orders a poll looks at.
 *
 * An order waits for its seller for 24 hours, behind whatever came after it. So all of them are read, and each is looked
 * at in its turn: the checks of who may buy and from which listing ask Junction41 some three times for each order, also
 * of one that they hold back, and while they do no other agent has its turn.
 */

const { untrusted } = require('./untrusted');

const PAGE = 100; // Junction41 gives no more at once
const MAX_PAGES = 20; // a session may ask 30 times a minute, and the poll asks for four other lists
/** What Junction41 gives without a number: a list as long as this may have more behind it. */
const UNASKED = 20;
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

/** All jobs of a seller with this status, the newest first. Never throws: `failed` is why a page didn't come, and those before it count. */
async function allWith(client, status) {
  let failed = null;
  const { jobs, hasMore } = await readPages(async ({ limit, offset }) => {
    try {
      const answer = await client.getMyJobs({ role: 'seller', status, limit, offset });
      return ((answer && answer.data) || []).slice(0, limit);
    } catch (e) {
      failed = e;
      return [];
    }
  }, { pageSize: PAGE, maxPages: MAX_PAGES });
  return { jobs, hasMore, failed };
}

async function openOrders(client) {
  const { jobs, ...more } = await allWith(client, 'requested');
  return { orders: jobs, ...more };
}

/**
 * What a poll looks at: the newest jobs of a seller whatever they are, and behind them each one that waits for the seller or that
 * the seller works on. A hire that was paid long after its order, or that waits for a free place, is behind many newer ones.
 * @returns {Promise<{jobs: object[], meta: object|undefined, troubles: string[]}>} each job once, as the list says that was asked for its status
 */
async function jobsOfPoll(client, { most }) {
  const LISTS = { requested: 'open orders', in_progress: 'running hires', accepted: 'accepted hires' };
  const [newest, ...lists] = await Promise.all([
    client.getMyJobs({ role: 'seller' }),
    allWith(client, 'requested').then((list) => ({ status: 'requested', ...list })),
    allWith(client, 'in_progress').then((list) => ({ status: 'in_progress', ...list })),
  ]);
  const rows = Array.isArray(newest?.data) ? newest.data : [];
  if (rows.length >= UNASKED) lists.push({ status: 'accepted', ...await allWith(client, 'accepted') }); // a free hire stays in this one while it runs
  const jobs = new Map();
  for (const job of rows.slice(0, most)) if (job) jobs.set(job.id, job);
  for (const { status, jobs: more } of lists) for (const job of more) if (status !== 'requested' || !jobs.has(job.id)) jobs.set(job.id, job);
  return {
    jobs: [...jobs.values()],
    meta: newest?.meta,
    troubles: [
      ...(rows.length > most ? [`Junction41 gave ${rows.length} jobs at once, and only ${most} are read. Set J41_MAX_JOBS_PER_POLL to raise that.`] : []),
      ...lists.flatMap(({ status, jobs: { length }, failed, hasMore }) => [
        ...(failed ? [`the list of ${LISTS[status]} didn't come whole (${untrusted(failed.message, 200)}). The next poll asks again.`] : []),
        ...(hasMore ? [`it has ${length} ${LISTS[status]} or more, and only the newest ${length} are read.`] : []),
      ]),
    ],
  };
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

module.exports = { PAGE, MAX_PAGES, AT_ONCE, readPages, openOrders, jobsOfPoll, createTurns };
