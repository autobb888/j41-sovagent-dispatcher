'use strict';
/**
 * A hire whose token budget is used up waits for the buyer (README, Token Budget Enforcement, step 3).
 *
 * The worker asks for an extension when the budget runs low. Once it is used up no call goes to the model, and the hire
 * waits for the answer: up to `waitMs` from the moment the budget ran out, and as long again from the approval, for the
 * payment (the tokens come once it is paid). It goes on when the budget has room; it gives up, and the work so far is
 * delivered, when the time is over, when the buyer refuses, or when nobody can be asked. An end from elsewhere (the
 * buyer, the end of the paid time, a stop of the dispatcher) calls stop(), and nothing here holds it up.
 *
 *   room()    resolves true once there is budget for an answer, false when the hire ended first
 *   check()   called after every answer and on the worker's budget timer
 *   waiting() is the hire waiting right now
 */

const REFUSED = new Set(['rejected', 'expired', 'closed']);
const APPROVED = new Set(['approved', 'paid']);
// Junction41 takes 30 reads of the extensions in a minute from one sovagent, for all its hires together.
const READ_EVERY_MS = 20_000;

/** This seller's own requests in a job's extension list, oldest first. A rework invoice is no request for tokens. */
function ownExtensions(list, sellerIds) {
  const own = new Set((sellerIds || []).filter(Boolean));
  return (Array.isArray(list) ? list : (list && list.data) || [])
    .filter((e) => e && e.id && e.kind !== 'rework' && own.has(e.requester))
    .sort((a, b) => (String(a.createdAt) < String(b.createdAt) ? -1 : 1));
}

/**
 * @param {object} o
 * @param {{budgetExhaustedSince?: () => number|null}} o.executor
 * @param {() => Promise<'asked'|'later'|'no'>} o.ask   asks for the extension if it isn't asked for yet
 * @param {() => Promise<object|null>} o.answer         the request as Junction41 has it now, or null
 * @param {() => void} o.onWait                         once for each time the budget runs out and the buyer was asked
 * @param {(why: 'refused'|'timeout'|'nobody-to-ask') => void} o.onGiveUp
 * @param {number} o.waitMs
 */
function createBudgetWait({ executor, ask, answer, onWait, onGiveUp, waitMs, now = Date.now, readEveryMs = READ_EVERY_MS }) {
  const waiters = new Set();
  let over = false;
  let told = false;
  let approvedAt = null;
  let readAt = -Infinity;
  let checking = null;

  const since = () => (executor.budgetExhaustedSince ? executor.budgetExhaustedSince() : null);

  function release(hasRoom) {
    for (const done of waiters) done(hasRoom);
    waiters.clear();
  }

  /** What is known of the request before counts no more. */
  function forget() {
    told = false;
    approvedAt = null;
    readAt = -Infinity;
  }

  function goOn() {
    forget();
    release(true);
  }

  function stop() {
    over = true;
    release(false);
  }

  function giveUp(why) {
    if (over) return;
    stop();
    onGiveUp(why);
  }

  /** false when there is nothing to wait for any more. */
  const stillWaits = () => {
    if (over) return false;
    if (since()) return true;
    goOn();
    return false;
  };

  async function runCheck() {
    if (!stillWaits()) return;
    const asked = await ask();
    if (!stillWaits()) return;
    if (asked === 'no') { giveUp('nobody-to-ask'); return; }
    if (asked === 'asked') {
      if (!told) { told = true; onWait(); }
      if (now() - readAt >= readEveryMs) {
        readAt = now();
        let ext = null;
        try { ext = await answer(); } catch { /* not readable now: the next check reads it */ }
        if (!stillWaits()) return;
        if (ext && REFUSED.has(ext.status)) { giveUp('refused'); return; }
        if (ext && APPROVED.has(ext.status) && !approvedAt) approvedAt = now();
      }
    }
    if (now() - Math.max(since(), approvedAt || 0) >= waitMs) giveUp('timeout');
  }

  function check() {
    checking ??= runCheck().finally(() => { checking = null; });
    return checking;
  }

  return {
    check,
    stop,
    waiting: () => !over && !!since(),
    /** The budget was raised: whoever waits for room goes on now, not at the next check. Still no room: the buyer is asked again. */
    raised() {
      if (!stillWaits()) return;
      forget();
      check().catch(() => {});
    },
    room() {
      if (over) return Promise.resolve(false);
      if (!since()) return Promise.resolve(true);
      const waits = new Promise((resolve) => waiters.add(resolve));
      check().catch(() => {});
      return waits;
    },
  };
}

module.exports = { createBudgetWait, ownExtensions, READ_EVERY_MS };
