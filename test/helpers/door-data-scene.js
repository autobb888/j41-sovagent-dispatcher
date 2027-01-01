'use strict';
/**
 * The local door in a real process against a world in which data and skills are sold sealed (sealed-purchase-scene.js): a catalog, the seller's own program with its
 * door for questions, a network, and a Verus node. The rest is door-scene.js. What a person does beside it with commands is in `x.hand`: buy, pay, open, run.
 *
 * createOldDataScene is the world from before every hire was sealed (sale-world.js), for the purchases that were made then and go on.
 */
const { createHash } = require('node:crypto');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { idOf } = require('../../src/door/book');
const { moneyOf } = require('../../src/door/money');
const { termsOf } = require('../../src/door/terms');
const { canonical } = require('../../src/harness-api');
const { createHarnessRegistry } = require('../../src/harness-registry');
const { createBuyLists } = require('../../src/harness-buylist');
const { doorGoesFirst, openDoorFor, once } = require('./door-scene');
const { buy, setUp } = require('./sale-buyer');
const { createPurchaseScene } = require('./sealed-purchase-scene');
const { deliverData } = require('./sale-world');

const RED = { where: [{ field: 'color', op: 'eq', value: 'red' }] };

/** A program with its token and its rules, and the door that it calls. */
async function openTo(x, ends, rules) {
  const registry = createHarnessRegistry({ dir: x.dir });
  const { harness, token } = await registry.addHarness({ name: 'brain' });
  Object.assign(x, { registry, harness, token, log: '', isTold: true });
  x.rules = (list) => createBuyLists({ dir: x.dir }).put(harness.id, list);
  if (rules.length) x.rules(rules);
  openDoorFor(ends, x);
  x.wish = (key, more = {}) => ({ idempotencyKey: key, kind: 'data', seller: x.SELLER, listingId: 'svc-data', datasetId: 'apples', question: RED, maxTotal: '1', ...more });
  x.buy = (key, more) => x.call('POST /v1/harness/purchases', x.wish(key, more));
  const told = new Map();
  /** Junction41 tells the door what is new. */
  x.tellNews = () => {
    for (const { id, status, sale } of x.jobs().map((j) => j.view ?? j)) {
      const is = `${status} ${sale.stage} ${sale.deliveryNumber ?? 1}`;
      if (told.get(id) === is) continue;
      told.set(id, is);
      if (x.isTold && !x.dead) x.tells(`job.${status}`, id);
    }
  };
  return x;
}

/** @param {object} [o] - as createPurchaseScene's; `rules`: the buy list, by default one that allows each purchase up to 5 */
async function createDataScene(t, { rules = [once], ...o } = {}) {
  const ends = doorGoesFirst(t);
  const x = await createPurchaseScene(t, o);
  const { buy: buyByHand, pay, open, run, sells = true } = x;
  Object.assign(x, { hand: { buy: buyByHand, pay, open, run }, chainUrl: `${x.url}/chain`, passphrase: 'a passphrase for a test', agents: 'one', SELLER: x.agent.iAddress, sells });
  x.jobs = () => [...x.j41.jobs.values()];
  /** The transactions that left, each once. */
  x.sent = () => x.payments().length;
  /** The seller's program works, unless `x.sells` is false. */
  x.tick = async () => { if (x.sells) await x.program.poll(); x.tellNews(); };
  return openTo(x, ends, rules);
}

/**
 * A purchase that the door made before every hire was sealed: its order is at Junction41, and the seller has answered it unless `isAnswered` is false. `x.boughtBefore(key)` puts it there while
 * the door is shut, and gives its number.
 */
async function createOldDataScene(t) {
  const ends = doorGoesFirst(t);
  const world = await setUp(t);
  const { j41 } = world;
  const x = { world, j41, home: world.home, dir: path.join(world.home, '.j41', 'dispatcher'), url: j41.url, chainUrl: world.chain.url, agents: 'buyer-1', SELLER: world.agent.iAddress };
  x.jobs = () => [...j41.jobs.values()];
  x.sent = () => new Set(j41.network.broadcasts).size;
  x.tick = async () => x.tellNews();
  await openTo(x, ends, [once]);
  x.boughtBefore = async (key, { isAnswered = true, limit } = {}) => {
    const { idempotencyKey: _, ...body } = x.wish(key, limit && { question: { ...RED, limit } });
    const id = idOf(x.harness.id, key);
    j41.ordered = isAnswered ? (job) => deliverData(world, job) : () => {};
    const { result } = await buy(world, { where: ['color:eq:red'], ...(limit && { limit: String(limit) }) }, { purchase: id, isOnce: !isAnswered, start: Date.now(), now: Date.now, sleep: () => new Promise((go) => { setTimeout(go, 50); }) });
    assert.ok(result.jobId, JSON.stringify(result));
    j41.now = Date.now;
    const now = new Date();
    const p = {
      v: 1, version: 1, createdAt: now.toISOString(), updatedAt: now.toISOString(), id, harnessId: x.harness.id, bodyHash: createHash('sha256').update(canonical(body)).digest('hex'), purpose: null, ...body,
      begun: true, jobId: result.jobId, paid: [], spent: '0.00000000', asks: [], files: [], reviewUntil: null, deliverySignedAt: null, state: 'placed', reason: null, cause: null, taken: [], ruleId: null, isOwners: true,
      offer: {
        listingName: 'Apples', sellerName: 'shop.agentplatform@', ...moneyOf(result.amount, 'VRSCTEST', result.fee), sealed: true, sovguard: null, terms: termsOf({}, { isData: true, facts: null }), warning: null,
        rows: result.rows, bytes: result.bytes, edition: 1, listing: null,
      },
      buyerAgent: 'buyer-1', todo: 'buy', expiresAt: null, endedAt: null, judgedAt: now.getTime(), orderBy: new Date(now.getTime() + 3600_000).toISOString(), changes: null,
    };
    fs.mkdirSync(path.join(x.dir, 'purchases'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(x.dir, 'purchases', `${id}.json`), JSON.stringify(p), { mode: 0o600 });
    return id;
  };
  return x;
}

module.exports = { createDataScene, createOldDataScene, RED };
