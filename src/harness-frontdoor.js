'use strict';
/**
 * Stage 1D: the harness front door, assembled once for the running dispatcher (src/cli.js) and for its tests, so
 * both run the same wiring. It holds the registry, the buy lists, the rule spend, the buyer fleet (one 1C engine per
 * agent, each over that agent's one contract store), the approval queue and auto top-up, and the route list the
 * control server mounts: the owner routes here, the harness routes from later tasks.
 */

const { createHarnessRegistry } = require('./harness-registry');
const { createBuyLists, createRuleSpend, ruleNote } = require('./harness-buylist');
const { createApprovals, approvalRoutes } = require('./harness-approvals');
const { createBuyerFleet } = require('./harness-fleet');
const { ownerRoutes, createAutoTopUp, spendSummary } = require('./harness-owner');
const { harnessRoutes, createIdempotency, harnessOf } = require('./harness-api');
const { createHarnessEvents } = require('./harness-events');
const { modelRoutes } = require('./harness-models');
const { createAutoRenew } = require('./harness-renew');
const { createDoor } = require('./door');
const { doorRoutes, purchaseOf } = require('./door/routes');

/**
 * @param {object} o
 * @param {string} [o.dir] - ~/.j41/dispatcher by default
 * @param {() => string[]} o.agentIds - the agents this dispatcher runs (each can buy as itself)
 * @param {(agentId: string) => object|null} o.makeEngine - that agent's 1C buyer engine, over its contract context
 * @param {object} o.publicClient - a Junction41 client for the catalog and seller records (getService, getSellerRecord)
 * @param {() => Map} o.sellerRuntimes - the seller contract runtimes, by agent
 * @param {object} [o.buying] - what single purchases need (src/door): {tools, payMore, paymentOnFile, paidOnTop, enter, hasNews, identityOf, version}.
 *   Without it there are none
 * @param {object} [o.warnings] - what Junction41 notes about accounts (warning-mark.js)
 * @param {(agentId: string) => boolean} [o.mayBuyAs] - whether a program may buy with this key. The one place where a key is kept out of it
 */
function createFrontDoor({
  dir, agentIds, makeEngine, publicClient, sellerRuntimes = () => new Map(), emit = () => {}, now = Date.now, log = (m) => console.log(m), buying = null, mayBuyAs = () => true, warnings = null,
}) {
  const opts = dir ? { dir } : {};
  const registry = createHarnessRegistry({ ...opts, now });
  const buylists = createBuyLists(opts);
  const ruleSpend = createRuleSpend(opts);
  const fleet = createBuyerFleet({ makeEngine, log });
  const helpers = buying?.helpers ?? null; // the sovagents here that hire others: programs without a token
  const harnessName = (id) => { if (helpers?.isHelpers(id)) return helpers.nameOf(id); try { return registry.get(id).name; } catch { return null; } };
  /** The agent a harness buys as: the one it names (if this dispatcher runs it), else the only agent; else null. */
  function buyerAgentOf(harnessId) {
    if (helpers?.isHelpers(harnessId)) return helpers.payerOf(harnessId);
    let h = null;
    try { h = registry.get(harnessId); } catch { return null; }
    const ids = agentIds().filter((id) => mayBuyAs(id));
    if (h.buyerAgent) return ids.includes(h.buyerAgent) ? h.buyerAgent : null;
    return ids.length === 1 ? ids[0] : null;
  }
  const contractLive = (localId) => fleet.live().some((c) => c.nonce === localId);
  /** Review I7: a revoked (or unknown) harness spends nothing more: no purchase, renewal, approval or top-up. */
  const harnessRevoked = (id) => { if (helpers?.isHelpers(id)) return helpers.payerOf(id) === null; try { return Boolean(registry.get(id).revokedAt); } catch { return true; } };
  let approvals = null;
  let door = null;
  // Task 7: every event about a harness's request or contract goes to its stream and callback.
  const events = createHarnessEvents({
    ...opts, registry, now, log,
    ownerOf: (localId) => (approvals ? approvals.forContract(localId) : null),
    stateOf: (localId) => { const c = fleet.listContracts().find((x) => x.nonce === localId); return c ? c.state || null : null; },
  });
  /** What the front door itself emits: the dispatcher's bus, and the harness's events. */
  const internal = (type, data) => {
    try { emit(type, data); } catch { /* the bus is best effort */ }
    if (helpers?.isHelpers(data?.harnessId)) helpers.heard(data); else events.record(type, data);
  };
  approvals = createApprovals({ ...opts, buyer: fleet, client: publicClient, buylists, ruleSpend, emit: internal, now, log, harnessName, buyerAgentOf, contractLive, harnessRevoked, purchases: () => door?.owner ?? null });
  const idempotency = createIdempotency({ ...opts, now });
  const autoTopUp = createAutoTopUp({ ...opts, approvals, buylists, ruleSpend, fleet, emit: internal, now, log, harnessRevoked });
  const autoRenew = createAutoRenew({ ...opts, approvals, buylists, fleet, emit: internal, now, log });
  const spend = () => {
    const sp = require('./spend-policy');
    return spendSummary({
      approvals, fleet, now, history: sp.loadSendHistory, limits: () => sp.effectiveLimits(), suspended: sp.isFinanciallySuspended,
      contractMaxSends: sp.CONTRACT_MAX_SENDS,
      dailyRules: () => registry.list().filter((h) => !h.revokedAt).flatMap((h) => {
        const today = ruleSpend.today(h.id, now());
        return buylists.get(h.id).filter((r) => r.dailyCap).map((r) => ({ harnessId: h.id, ruleId: r.id, dailyCap: r.dailyCap, spentSats: today[r.id] || '0' }));
      }),
    });
  };
  if (buying) {
    door = createDoor({
      ...buying, dir: buying.tools.dir, registry, buylists, ruleSpend, buyerAgentOf, harnessRevoked, now, log, emit: internal, audit: approvals.audit,
    });
  }
  const { coin } = buying?.tools ?? {};
  const routes = [
    ...approvalRoutes(approvals),
    ...ownerRoutes({ registry, buylists, approvals, fleet, autoTopUp, ruleSpend, spend, sellerRuntimes, agentIds, now }),
    ...harnessRoutes({ approvals, fleet, publicClient, idempotency, warnings, log, now, ...(door ? { purchaseOf: (entry, listing) => purchaseOf(entry, listing, { kinds: door.kinds(), coin }) } : {}) }),
    ...(door ? doorRoutes({ door, registry, harnessName, buylists, buyerAgentOf, identityOf: buying.identityOf, version: buying.version, coin, warnings, now }) : []),
    events.streamRoute({ harnessOf }),
    ...modelRoutes({ approvals, fleet, now, log }),
  ];
  /** Each rule naming a mode that is not sold now, said once at start; a list that cannot be read stops nothing here. */
  function sayUnsoldRules() {
    try {
      for (const h of registry.list().filter((x) => !x.revokedAt)) {
        for (const note of buylists.get(h.id).map(ruleNote).filter(Boolean)) log(`[harness] buy list of ${h.id}: ${note}`);
      }
    } catch (e) {
      log(`[harness] the buy lists were not read: ${e.message}`);
    }
  }
  return {
    registry, buylists, ruleSpend, fleet, approvals, autoTopUp, autoRenew, events, routes, agentIds, door,
    /** Start every agent's buyer engine (each resumes its processes), then the queue and the auto top-up timer. */
    start() {
      fleet.startAll(agentIds());
      approvals.start();
      autoTopUp.start();
      autoRenew.start();
      events.start();
      door?.start();
      sayUnsoldRules();
    },
    stop() {
      door?.stop();
      events.stop();
      autoTopUp.stop();
      autoRenew.stop();
      approvals.stop();
      fleet.stop();
    },
    /** A bus event from a buyer engine: the queue follows outcomes and pauses; the harness hears of it. */
    onEvent: (type, data) => {
      events.record(type, data);
      return approvals.onEvent(type, data);
    },
    /** News of a job of one of the buyers here. True if it is a purchase of the local door: nobody else has to look at it. */
    heard: (jobId, type) => door?.heard(jobId, type) ?? false,
    /** A contract.* webhook for one agent's buyer side. */
    onContractEvent: (agentId, type, id) => fleet.onContractEvent(agentId, type, id),
  };
}

module.exports = { createFrontDoor };
