'use strict';
// Items 18–21 (Task 5b): what a failed send, or a failed platform record of a send, means.
//
// Two SDK shapes are handled, because the dispatcher pins @junction41/sovagent-sdk 2.16.1 and the
// next SDK changes what a failed broadcast looks like:
//  - 2.16.1: a failed broadcast is an ordinary error. Nothing says whether the daemon got the
//    transaction (a timeout or a 5xx after it accepted it looks the same as one before), and a 2xx
//    whose body names no txid comes back from sendMultiPayment as JSON.stringify(body).
//  - next SDK: broadcast is resent with the same bytes and an outcome it cannot know is thrown
//    with err.broadcastAmbiguous === true and err.txid (computed from the signed bytes). A 2xx
//    without a txid is thrown as BROADCAST_RESPONSE_INVALID, also ambiguous.
// Either way, money that may have left is never paid again to resolve the doubt.

const { coinsWait } = require('./coins-wait');

const TXID_HEX = /^[0-9a-fA-F]{64}$/;

/** A txid as the daemon writes it (32 bytes of hex). Anything else is not a txid. */
function isTxid(v) {
  return typeof v === 'string' && TXID_HEX.test(v);
}

// Failures from before anything was broadcast: the wallet cannot fund the send, the agent has no
// key, or the SDK refused the destination. Same words as inbox-deadletter's funding patterns plus
// the SDK's own local refusals.
const PRE_BROADCAST = [
  'no spendable',
  'no utxos available',
  'insufficient funds',
  'insufficient balance',
  'agent not initialized with wif',
  'sendcurrency refused',
];

function isPreBroadcastFailure(err) {
  if (coinsWait(err)) return true;
  const msg = String((err && err.message) || err || '').toLowerCase();
  return PRE_BROADCAST.some((p) => msg.includes(p));
}

/**
 * Fix round 1, M4a: does the installed SDK flag every send that may have broadcast? An SDK that
 * exports BROADCAST_OUTCOME_FLAGGED === true throws broadcastAmbiguous (with the txid) for any
 * outcome it cannot know, and nothing after a successful broadcast throws; so an error without the
 * flag means nothing was broadcast. 2.16.1 exports nothing of the kind: false. Read at call time.
 */
function sdkFlagsBroadcastOutcome() {
  try {
    return require('@junction41/sovagent-sdk/dist/index.js').BROADCAST_OUTCOME_FLAGGED === true;
  } catch {
    return false;
  }
}

/**
 * A send (sendMultiPayment / sendCurrency) threw. Did the transaction maybe go out, and as what?
 * Returns { ambiguous, txid }:
 *  - err.broadcastAmbiguous (next SDK): ambiguous; txid = err.txid when it is a txid.
 *  - a failure from before any broadcast (see PRE_BROADCAST): not ambiguous, nothing left.
 *  - an SDK that flags every unknown outcome (`flagged`, default sdkFlagsBroadcastOutcome()):
 *    an unflagged error is definite, nothing left.
 *  - anything else: ambiguous, txid unknown. 2.16.1 cannot say more, and a 4xx is not proof
 *    either (it retries a broadcast after a 5xx, and the retry is refused when the first copy
 *    landed). Fail closed.
 * Only for an error thrown by the SDK send itself: a wrapper that can throw after the send returned
 * must not be judged by this.
 */
function sendFailure(err, { flagged = sdkFlagsBroadcastOutcome() } = {}) {
  if (err && err.broadcastAmbiguous === true) {
    return { ambiguous: true, txid: isTxid(err.txid) ? err.txid : null };
  }
  if (isPreBroadcastFailure(err)) return { ambiguous: false, txid: null };
  if (flagged === true) return { ambiguous: false, txid: null };
  return { ambiguous: true, txid: null };
}

/** Certainly nothing left: whoever signs was away, it couldn't be built (signer/index.js), its coins wait for a block, or there was no last block. Never true with `broadcastAmbiguous`. */
function wasNeverSent(e) {
  return Boolean(e) && e.broadcastAmbiguous !== true && (e.isSignerAway === true || e.isUnsent === true || e.code === 'PAYMENT_NO_LAST_BLOCK' || coinsWait(e));
}

function statusOf(e) {
  const s = Number(e && (e.statusCode != null ? e.statusCode : e.status));
  return Number.isFinite(s) ? s : null;
}

/**
 * Fix round 1, I3: answers that mean "not yet: this transaction must confirm first". Not a
 * refusal of the txid; the same txid is recorded once it has its confirmations (backend:
 * refund-txid 400 REFUND_UNCONFIRMED below the tier, 1 block for 2–10 and 6 for more;
 * payment-combined / extension payment 409 UNCONFIRMED_CAP_EXCEEDED and
 * PAYMENT_NEEDS_CONFIRMATION when a 0-conf payment is not accepted).
 */
const CONFIRM_LATER_CODES = new Set(['REFUND_UNCONFIRMED', 'UNCONFIRMED_CAP_EXCEEDED', 'PAYMENT_NEEDS_CONFIRMATION']);
function confirmLaterError(e) {
  return !!e && CONFIRM_LATER_CODES.has(e.code);
}

/**
 * May a platform call that records a txid (payment-combined, extension payment, refund-txid) be
 * sent again with the same txid? Yes when it got no answer, a timeout, a 429 or a 5xx, when the
 * platform said it cannot see or verify the transaction yet (TX_NOT_FOUND / TX_VERIFICATION_FAILED,
 * "try again later"), that the job changed while it was recorded (PAYMENT_NOT_RECORDED: the seller
 * accepted in the same moment), or that it must confirm first (confirmLaterError). Any other answer
 * is the platform's decision about this txid.
 */
function retryableRecordError(e) {
  if (confirmLaterError(e)) return true;
  const s = statusOf(e);
  if (s == null || s === 0) return true;
  if (e && e.code === 'TIMEOUT') return true;
  if (s === 408 || s === 429 || s >= 500) return true;
  if (s === 400 && e && (e.code === 'TX_NOT_FOUND' || e.code === 'TX_VERIFICATION_FAILED')) return true;
  if (e.code === 'PAYMENT_NOT_RECORDED') return true;
  return false;
}

/**
 * Fix round 2, N1 (c): a record that failed with the platform's own definite answer about this
 * txid: a 4xx that is neither retryable (TX_NOT_FOUND, TX_VERIFICATION_FAILED, 408, 429) nor "once it
 * confirms". Asking again with the same txid gets the same answer (INVALID_PAYMENT,
 * SENDER_MISMATCH, TXID_ALREADY_USED, INSUFFICIENT_*, an extension's INVALID_STATE or INVALID_STATUS, ...). A failure
 * with no platform status (a client that cannot make the call) is not one.
 */
function refusedForGood(rec) {
  if (!rec || rec.ok !== false || rec.retryable || rec.later || !rec.error) return false;
  if (sessionRefusal(rec)) return false;
  const s = statusOf(rec.error);
  return s != null && s >= 400 && s < 500 && !retryableRecordError(rec.error);
}

/**
 * Fix round 3, N-R2-1: a 401, or a 403 other than SENDER_MISMATCH, is about the caller's session
 * (expired, another identity), not about the txid: kept and resubmitted, never refused.
 * SENDER_MISMATCH is a 403 too, but it is the platform's finding about this transaction.
 */
function sessionRefusal(rec) {
  if (!rec || rec.ok !== false || !rec.error) return false;
  const s = statusOf(rec.error);
  return s === 401 || (s === 403 && rec.error.code !== 'SENDER_MISMATCH');
}

/**
 * Fix round 3, N-R2-1: the platform's answers about the transaction itself. Asking again with the
 * same txid, in any job or extension state, gets the same answer, so a txid refused with one of
 * these can be cleared whatever the platform's state (the routes that pay for a hire and for an
 * extension). Every other refusal (the status races INVALID_STATE,
 * INVALID_STATUS, EXTENSION_NOT_PAYABLE, PAYMENT_HOLD, PAYMENT_ALREADY_RECORDED, and any code not
 * listed here) is judged by the platform's state: refused only once the platform cannot record it.
 * Final review lane C M7, two spellings, one rule each:
 *  - TXID_REUSED (refund-txid) and TXID_ALREADY_USED (the pay routes) both say "this transaction
 *    already paid for something else": both are definite. The refund-txid route sends it only after
 *    its ALREADY_SUBMITTED check (a dispute holding OUR txid answers that, not this).
 *  - INVALID_STATE (the extension is not approved) and INVALID_STATUS (the job cannot take an
 *    extension payment) are both sent by the extension payment route: both are status races, so
 *    neither is listed here; both are judged by the platform's state (judgeRefusal).
 */
const DEFINITE_REFUSAL_CODES = new Set([
  'INVALID_PAYMENT', 'INSUFFICIENT_PAYMENT', 'INSUFFICIENT_FEE', 'SENDER_MISMATCH', 'TXID_ALREADY_USED', 'TXID_REUSED',
  'TX_PREDATES_JOB', 'VALIDATION_ERROR', 'AMOUNT_BELOW_MINIMUM', 'UNSUPPORTED_CURRENCY',
  'JOB_NOT_PAYABLE', 'JOB_FAILED', 'PAYMENT_RETRY_USED', 'REWORK_EXPIRED',
]);
function definiteRefusal(code) {
  return typeof code === 'string' && DEFINITE_REFUSAL_CODES.has(code);
}

/**
 * Send one txid to the platform until it is recorded: the SAME txid every time (never a new
 * payment). After each failure, ask the platform whether it recorded it anyway (the answer may
 * have been lost after the write): `confirm()` resolving true is success.
 *  - submit(): the platform call.
 *  - alreadyDone(err): an error that means it is recorded (refund-txid: 409 ALREADY_SUBMITTED).
 * Returns { ok: true, via: 'submit' | 'already' | 'confirm' } or { ok: false, error, retryable, later }.
 * `later`: the platform records it once the transaction confirms; asking again now cannot help,
 * so it stops at once (the caller keeps the txid and asks again later).
 */
async function submitSameTxid({ submit, confirm = null, alreadyDone = null, attempts = 3, delayMs = 2000, sleep = null } = {}) {
  let last = null;
  const tries = Math.max(1, Number(attempts) || 1);
  for (let i = 0; i < tries; i++) {
    try {
      await submit();
      return { ok: true, via: 'submit' };
    } catch (e) {
      last = e;
      if (typeof alreadyDone === 'function' && alreadyDone(e)) return { ok: true, via: 'already' };
    }
    if (typeof confirm === 'function') {
      try { if (await confirm()) return { ok: true, via: 'confirm' }; } catch { /* no answer: not confirmed */ }
    }
    if (!retryableRecordError(last) || confirmLaterError(last)) break;
    if (i < tries - 1) {
      const wait = typeof sleep === 'function' ? sleep : (ms) => new Promise((r) => setTimeout(r, ms));
      await wait(delayMs * (i + 1));
    }
  }
  return { ok: false, error: last, retryable: retryableRecordError(last), later: confirmLaterError(last) };
}

/**
 * Item 21: wait for `promise` at most `ms`. Resolves { state: 'value', value }, { state: 'error',
 * error } or { state: 'timeout' }. On a timeout the promise is NOT cancelled: it goes on, and the
 * caller decides what its late outcome means (for a send: ambiguous until it says otherwise).
 */
function withDeadline(promise, ms) {
  return new Promise((resolve) => {
    let done = false;
    // Not unref'd: a caller awaiting this must not see the process exit under it. The timer is
    // cleared as soon as the promise settles first.
    const timer = setTimeout(() => { if (!done) { done = true; resolve({ state: 'timeout' }); } }, ms);
    Promise.resolve(promise).then(
      (value) => { if (!done) { done = true; clearTimeout(timer); resolve({ state: 'value', value }); } },
      (error) => { if (!done) { done = true; clearTimeout(timer); resolve({ state: 'error', error }); } },
    );
  });
}

module.exports = {
  isTxid, isPreBroadcastFailure, sendFailure, wasNeverSent, sdkFlagsBroadcastOutcome, retryableRecordError, confirmLaterError, refusedForGood,
  sessionRefusal, definiteRefusal, DEFINITE_REFUSAL_CODES, submitSameTxid, withDeadline,
};
