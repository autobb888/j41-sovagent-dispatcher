'use strict';
/**
 * Stage 1D Task 5: the buyer engines of the fleet. Each agent of this dispatcher can buy, as itself (its key signs,
 * its wallet pays), through its own 1C buyer engine (src/access-contract-buyer.js) over that agent's one contract
 * store. The fleet is the `buyer` the approval queue and the owner routes call: a new purchase goes to the engine of
 * the agent it names; anything about an existing contract goes to the engine that holds it.
 */

const codeErr = (code, message) => Object.assign(new Error(message || code), { code });
const LIVE = ['active', 'paused', 'suspended'];

function createBuyerFleet({ makeEngine, log = () => {} }) {
  const engines = new Map();

  /** The engine of one agent, made and started once; null when the agent cannot buy (not run here, or no key). */
  function engine(agentId) {
    if (engines.has(agentId)) return engines.get(agentId);
    let e = null;
    try { e = makeEngine(agentId) || null; } catch (err) { log(`[harness] ${agentId}: no buyer engine (${err.message})`); }
    if (e) {
      engines.set(agentId, e);
      try { e.start(); } catch (err) { log(`[harness] ${agentId}: buyer engine did not start (${err.message})`); }
    }
    return e;
  }

  /** The engine holding a contract, by its localId (nonce) or Junction41 id. */
  function holder(id) {
    const key = String(id || '');
    for (const e of engines.values()) {
      if ((e.listContracts() || []).some((r) => r.nonce === key || (r.id && r.id === key))) return e;
    }
    return null;
  }
  function must(id) {
    const e = holder(id);
    if (!e) throw codeErr('unknown_contract', `No buyer contract ${String(id).slice(0, 16)}`);
    return e;
  }

  return {
    engine,
    /** Start the engine of every agent that can buy: each resumes its unfinished processes (I11). */
    startAll(agentIds) {
      for (const id of agentIds || []) engine(id);
    },
    requestContract(o = {}) {
      const e = o.agentId ? engine(o.agentId) : null;
      if (!e) throw codeErr('no_buyer_agent', `No agent ${o.agentId || '(none named)'} can buy on this dispatcher`);
      return e.requestContract(o);
    },
    whenDone(localId) {
      const e = holder(localId);
      return e ? e.whenDone(localId) : Promise.resolve(null);
    },
    // As 1C's own: these are async (an unknown contract rejects), renewContract answers at once.
    pauseResolution: async (id, choice, opts) => must(id).pauseResolution(id, choice, opts),
    endContract: async (id, reason) => must(id).endContract(id, reason),
    withdrawDispute: async (id) => must(id).withdrawDispute(id),
    topUp: async (id, amount, opts) => must(id).topUp(id, amount, opts),
    settlePayment: async (id, choice) => must(id).settlePayment(id, choice),
    renewContract: (id, opts) => must(id).renewContract(id, opts),
    contractCall: async (id, req, opts) => must(id).contractCall(id, req, opts),
    /** 2B Task 4: one query on a data contract: { where, q, offset } → { rows, total, nextOffset, receipt }. */
    queryContract: async (id, query) => must(id).queryContract(id, query),
    pauseContract: async (id, reason) => must(id).pauseContract(id, reason),
    rateContract: async (id, rating) => must(id).rateContract(id, rating),
    /** Each engine's due renewal switches (R10), one engine after another. */
    async switchDue() {
      for (const e of engines.values()) {
        if (e && typeof e.switchDue === 'function') await e.switchDue();
      }
    },
    /** 1F: each engine's ended contracts whose review is due (rated, or the rating window passed). */
    async sendReviewsDue(log = () => {}) {
      for (const e of engines.values()) {
        if (!e || typeof e.sendReviewsDue !== 'function') continue;
        try { await e.sendReviewsDue(); } catch (err) { log(`[harness] reviews: ${err && err.message}`); }
      }
    },
    /** Owner round: each engine's pauses Junction41 has not recorded, posted again (with backoff). */
    async postPausesDue(log = () => {}) {
      for (const e of engines.values()) {
        if (!e || typeof e.postPausesDue !== 'function') continue;
        try { await e.postPausesDue(); } catch (err) { log(`[harness] pauses: ${err && err.message}`); }
      }
    },
    /** 1F: each engine's open disputes not read for 10 minutes are read again (a lost webhook is not a lost finding). */
    async checkDisputesDue(log = () => {}) {
      for (const e of engines.values()) {
        if (!e || typeof e.checkDisputesDue !== 'function') continue;
        try { await e.checkDisputesDue(); } catch (err) { log(`[harness] dispute check: ${err && err.message}`); }
      }
    },
    fileNotServed: async (id) => must(id).fileNotServed(id),
    /**
     * Review I6: R4's not-served reports, filed by the running dispatcher. Each live contract's finished hours are
     * checked (1C files an hour once, and only one past its NOT_SERVED_PCT); a failure is logged and tried next time.
     */
    async fileNotServedDue(log = () => {}) {
      for (const c of this.live()) {
        const e = engines.get(c.agentId);
        if (!e || typeof e.fileNotServed !== 'function') continue;
        try { await e.fileNotServed(c.nonce); } catch (err) { log(`[harness] not-served report for ${c.nonce.slice(0, 12)}…: ${err && err.message}`); }
      }
    },
    /** Every buyer contract of the fleet, each with the agent that holds it. */
    listContracts() {
      const out = [];
      for (const [agentId, e] of engines) for (const r of e.listContracts() || []) out.push({ ...r, agentId });
      return out;
    },
    live() {
      return this.listContracts().filter((r) => r.step === 'done' && r.outcome === 'active' && LIVE.includes(r.state));
    },
    /** A contract.* webhook for one agent: its engine cuts short a wait and re-emits the state. */
    onContractEvent(agentId, type, contractId) {
      const e = engines.get(agentId);
      return e ? e.onContractEvent(type, contractId) : Promise.resolve({ ok: false, reason: 'no_engine' });
    },
    stop() {
      for (const e of engines.values()) { try { e.stop(); } catch { /* stopping */ } }
    },
  };
}

module.exports = { createBuyerFleet, LIVE };
