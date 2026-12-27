'use strict';
/**
 * The local door in a real process against the world in which data is sold (sale-world.js): a catalog, orders whose texts are checked, parts
 * that are really sealed, a network, and a Verus node. The seller answers each order as `x.answers(job)` says; the rest is door-scene.js.
 */
const path = require('node:path');
const { createHarnessRegistry } = require('../../src/harness-registry');
const { createBuyLists } = require('../../src/harness-buylist');
const { doorGoesFirst, openDoorFor, once } = require('./door-scene');
const { setUp, sendAgain } = require('./sale-buyer');
const { askAgain, deliverData } = require('./sale-world');

const RED = { where: [{ field: 'color', op: 'eq', value: 'red' }] }; // 13 of the 26 rows

/** @param {{world?: object}} [o] - one that is set up already, after `doorGoesFirst(t)` */
async function createDataScene(t, { rules = [once], datasets, world, ends = doorGoesFirst(t) } = {}) {
  world ??= await setUp(t, datasets);
  const { j41, agent } = world;
  const dir = path.join(world.home, '.j41', 'dispatcher');
  const registry = createHarnessRegistry({ dir });
  const { harness, token } = await registry.addHarness({ name: 'brain' });
  const x = { world, j41, home: world.home, dir, url: j41.url, chainUrl: world.chain.url, agents: 'buyer-1', registry, harness, token, log: '', SELLER: agent.iAddress };
  x.rules = (list) => createBuyLists({ dir }).put(harness.id, list);
  if (rules.length) x.rules(rules);
  /** What the seller's program does with an order. */
  x.answers = (job) => deliverData(world, job);
  j41.ordered = (job) => x.answers?.(job);
  openDoorFor(ends, x);
  x.wish = (key, more = {}) => ({ idempotencyKey: key, kind: 'data', seller: agent.iAddress, listingId: 'svc-data', datasetId: 'apples', question: RED, maxTotal: '1', ...more });
  x.buy = (key, more) => x.call('POST /v1/harness/purchases', x.wish(key, more));
  x.jobs = () => [...j41.jobs.values()];
  /** The transactions that left, each once. */
  x.sent = () => new Set(j41.network.broadcasts).size;
  x.isTold = true;
  const told = new Map();
  x.tick = async () => {
    for (const { view: { id, status, sale } } of x.jobs()) {
      const is = `${status} ${sale.stage} ${sale.deliveryNumber ?? 1}`;
      if (told.get(id) === is) continue;
      told.set(id, is);
      if (x.isTold && !x.dead) x.tells(`job.${status}`, id);
    }
  };
  /** Junction41 checked the data after a dispute, and it is wrong; and the seller sends the right data. */
  x.isFoundWrong = (job) => askAgain(job, { now: Date.now() });
  x.comesAgain = (job) => sendAgain({ world, job });
  return x;
}

module.exports = { createDataScene, RED };
