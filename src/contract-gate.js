'use strict';
/**
 * Wiring fix wave (item 3): contract calls while the dispatcher stops.
 *
 * One gate per dispatcher. The control API (a harness's calls and purchases, the owner's contract commands) and every
 * seller's serve engine count each call in and out of it. A stop closes it first: nothing new is taken, what is running
 * finishes (drain, within the stop's own limit), and only then are the contract stores written for the last time. A call
 * counted out after that last write would be lost: the seller or the buyer would come back behind the other.
 */

/** What a refused caller is told to wait: a restart takes about this long. */
const RETRY_AFTER_S = 30;
const DRAIN_STEP_MS = 100;

function createCallGate() {
  let closed = false;
  let running = 0;
  return {
    /** Nothing new from here on. */
    close() { closed = true; },
    closed: () => closed,
    running: () => running,
    /** Count a call in: its one-time release, or null when the gate is closed. `always`: counted even then. */
    enter({ always = false } = {}) {
      if (closed && !always) return null;
      running += 1;
      let left = false;
      return () => {
        if (left) return;
        left = true;
        running -= 1;
      };
    },
    /**
     * Wait until no counted call runs, at most until `deadline` (ms). Returns whether none is left. `onWait` is called at
     * each look (the stop's stall detector counts it as progress).
     */
    async drain({ deadline, onWait = () => {}, now = Date.now, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
      while (running > 0 && now() < deadline) {
        onWait(running);
        await sleep(DRAIN_STEP_MS);
      }
      return running === 0;
    },
  };
}

/** The paths that start or change contract work; a stopping dispatcher answers 503 on them (reads still work). */
const CONTRACT_WORK = /^\/v1\/(?:harness|owner\/(?:contracts|seller|approvals|purchases))\//;
const isContractWork = (method, route) => method !== 'GET' && method !== 'HEAD' && CONTRACT_WORK.test(String(route));

/** The refusal, in the shape its caller reads: an OpenAI error for a model call, {error, code} for the rest. */
function stoppingAnswer(route) {
  const message = 'This dispatcher is stopping: nothing was sent. Call again once it is running.';
  const body = /^\/v1\/harness\/models\//.test(String(route))
    ? { error: { message, type: 'api_error', param: null, code: 'stopping' } }
    : { error: message, code: 'stopping', retryAfter: RETRY_AFTER_S };
  return { status: 503, body, headers: { 'Retry-After': String(RETRY_AFTER_S) } };
}

module.exports = { createCallGate, isContractWork, stoppingAnswer, RETRY_AFTER_S };
