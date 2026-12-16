'use strict';
/**
 * W3: the buyer's own content calls on each contract, counted as the seller's side counts them, so that a refusal that
 * blames them can be checked: no_credit (what the other calls in flight hold), and the contract's own limits, `rps`,
 * `concurrency` and a data pass's `daily_cap` (access-contract-admission.js, perContractLimits).
 *
 * Fix round 3: a limit is reached by the calls that the seller *took* (it answered them, or refused them only once they were
 * past the limits), not by those that it refused as well: a seller that refuses everything a busy harness sends has reached
 * no limit. A refusal comes back long before the calls that were taken end, so it is judged when enough of them have.
 *
 * In memory only: what is out, and for a few seconds when the calls taken went out. A call alone costs nothing here.
 */

/** The last second, as the seller's rate limit counts, and half a second for what the network may add between two calls. */
const RATE_WINDOW_MS = 1500;
/** How long the time a taken call went out is kept: a refusal comes back within seconds. */
const TAKEN_KEPT_MS = 10_000;

function createOwnCalls({ nowMs = Date.now } = {}) {
  const flying = new Map(); // nonce -> Set of the calls in flight there
  const taken = new Map(); // nonce -> when each call taken lately went out (ms)

  /** A call goes out. `reserveOf()`: what the seller holds for it until it settles (asked only when another is out). */
  function takeOff(nonce, reserveOf) {
    let held = null;
    const call = {
      at: nowMs(), reserve: () => (held ??= reserveOf()),
      beside: 0n, // the most that the others held at one time while it was out
      most: 0, // the most others out at one time while it was out
      ran: 0, // how many others ended while it was out, taken
      told: [], // the refusals that wait for its end
    };
    if (!flying.has(nonce)) flying.set(nonce, new Set());
    const set = flying.get(nonce);
    if (set.size) {
      let all = call.reserve();
      for (const c of set) all += c.reserve();
      set.add(call);
      for (const c of set) {
        if (all - c.reserve() > c.beside) c.beside = all - c.reserve();
        c.most = Math.max(c.most, set.size - 1);
      }
    } else {
      set.add(call);
    }
    return call;
  }

  /** The call has ended. `took`: the seller had taken it. */
  function land(nonce, call, took) {
    const set = flying.get(nonce);
    if (!set || !set.delete(call)) return;
    if (!set.size) flying.delete(nonce);
    if (took) {
      for (const c of set) c.ran += 1;
      let recent = taken.get(nonce) || [];
      // Trimmed once its first is twice as old as it is kept for, not at every call.
      if (recent.length && nowMs() - recent[0] >= 2 * TAKEN_KEPT_MS) recent = recent.filter((at) => nowMs() - at < TAKEN_KEPT_MS);
      recent.push(call.at);
      taken.set(nonce, recent);
    }
    for (const tell of call.told) tell(took);
  }

  /**
   * Did the buyer reach the limit that `call` was refused for? To be asked as it lands, with no await between. Resolves as
   * soon as it is certain: true once as many others were taken as the limit allows, false once too few can have been.
   * `day`: the units left of the day, without the queries still out (each holds one; one that has ended is in the units).
   */
  function overLimit(nonce, call, reason, { rps, concurrent, day }) {
    const near = (at) => Math.abs(at - call.at) <= RATE_WINDOW_MS;
    const others = [...(flying.get(nonce) || [])];
    const rate = reason === 'rps';
    const atOnce = reason === 'concurrency';
    const need = rate ? rps : atOnce ? concurrent : day;
    const open = rate ? others.filter((c) => near(c.at)) : others;
    let have = rate ? (taken.get(nonce) || []).filter(near).length : atOnce ? call.ran : 0;
    let left = open.length;
    if (atOnce && call.most < need) return Promise.resolve(false);
    return new Promise((resolve) => {
      const look = () => { if (have >= need) resolve(true); else if (have + left < need) resolve(false); };
      for (const c of open) c.told.push((took) => { left -= 1; if (took) have += 1; look(); });
      look();
    });
  }

  /** The contract is over. */
  function forget(nonce) {
    taken.delete(nonce);
  }

  return { takeOff, land, overLimit, forget };
}

module.exports = { createOwnCalls, RATE_WINDOW_MS };
