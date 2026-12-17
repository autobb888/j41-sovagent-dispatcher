'use strict';
// Junction41's lists page by page, and whose turn it is among more orders than a poll can look at.
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { openOrders, createTurns } = require('../src/job-pages');

const jobs = (n) => Array.from({ length: n }, (_, i) => ({ id: `job-${i}` }));
/** A client with so many open orders, and what it was asked. */
function clientWith(n, answer = (all, { limit, offset }) => all.slice(offset, offset + limit)) {
  const asked = [];
  const all = jobs(n);
  return { asked, getMyJobs: async ({ role, status, ...page }) => { assert.deepEqual([role, status], ['seller', 'requested']); asked.push(page.offset); return { data: answer(all, page) }; } };
}

test('the open orders are read to the end: up to a page that isn\'t full, and 20 pages at most', async () => {
  for (const [n, pages, hasMore] of [[0, 1, false], [99, 1, false], [100, 2, false], [101, 2, false], [1999, 20, false], [2000, 20, true], [5000, 20, true]]) {
    const client = clientWith(n);
    const list = await openOrders(client);
    assert.deepEqual([list.orders.length, client.asked, list.hasMore, list.failed], [Math.min(n, 2000), Array.from({ length: pages }, (_, i) => i * 100), hasMore, null], `${n}`);
  }
});

test('an order that moved to the next page meanwhile counts once, and a server that doesn\'t know pages is asked twice', async () => {
  const moved = clientWith(150, (all, { limit, offset }) => [{ id: 'new' }, ...all].slice(offset, offset + limit).map((j) => (offset === 0 ? j : { ...j })));
  assert.equal((await openOrders(moved)).orders.length, 151);
  const twice = clientWith(150, (all, { limit, offset }) => all.slice(Math.max(0, offset - 1), offset + limit));
  assert.equal((await openOrders(twice)).orders.length, 150);
  const all = clientWith(250, (list) => list);
  const { orders, hasMore } = await openOrders(all);
  assert.deepEqual([orders.length, all.asked, hasMore], [100, [0, 100], false], 'and more than it was asked for isn\'t taken');
});

test('a page that doesn\'t come, or says nothing, throws nothing away and never throws', async () => {
  const error = new Error('503');
  const client = clientWith(250, (all, { limit, offset }) => { if (offset === 100) throw error; return all.slice(offset, offset + limit); });
  const list = await openOrders(client);
  assert.deepEqual([list.orders.length, list.failed, list.hasMore, client.asked], [100, error, false, [0, 100]]);
  for (const data of [undefined, null, [null, {}, { id: 'a' }, { id: 'a' }]]) {
    assert.deepEqual(await openOrders({ getMyJobs: async () => ({ data }) }), { orders: data ? [{ id: 'a' }] : [], hasMore: false, failed: null });
  }
  assert.deepEqual((await openOrders({ getMyJobs: async () => undefined })).orders, []);
  assert.ok((await openOrders({})).failed instanceof TypeError);
});

test('each order has its turn: the one that was never looked at or not for longest comes first, and an order that is gone is forgotten', () => {
  const turns = createTurns({ atOnce: 2 });
  const now = (...ids) => { const later = turns.waitTheirTurn(ids); return ids.filter((id) => !later.has(id)); };
  assert.deepEqual(now('c', 'b', 'a'), ['b', 'a'], 'the newest comes last');
  assert.deepEqual(now('c', 'b', 'a'), ['c', 'a']);
  assert.deepEqual(now('c', 'b', 'a'), ['b', 'a']);
  assert.deepEqual(now('d', 'c', 'b', 'a'), ['d', 'c']);
  assert.deepEqual(now('a'), ['a']);
  assert.deepEqual(now('c', 'b', 'a'), ['c', 'b'], 'd is gone, and b is new again');
  assert.deepEqual(now(), []);
});
