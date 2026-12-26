'use strict';
/**
 * The words of the local door for purchases: states, reasons and codes. A program branches on them, so none changes its meaning
 * while `door` stays the same number. docs/local-door.md lists them, and a test holds the two against each other.
 */

/** Rises when something goes away or changes its meaning. New fields and new words may come at any time. */
const DOOR = 1;

/** Where a purchase is not over yet. */
const OPEN = ['pending_approval', 'placed', 'paying', 'working', 'needs_answer', 'delivered', 'disputed', 'needs_owner'];
/** `refused`: it never came to be, and nothing was paid. `ended`: it was over before it was completed. */
const ENDS = ['completed', 'refused', 'expired', 'ended'];

/** What a call answers instead of a purchase, with its HTTP status. After `junction41_away` and `seller_busy` nothing was kept. */
const CALL_CODES = {
  bad_request: 400, not_found: 404, wrong_state: 409, idempotency_conflict: 409, too_many_pending: 429, too_many_purchases: 429, junction41_away: 503, seller_busy: 503, purchase_unreadable: 500,
};

/** Why a purchase is in its state. `cause` beside it is the code of the command that said so, for a person. */
const REASONS = [
  // refused before anything was ordered
  'kind_not_available', 'seller_mismatch', 'seller_unavailable', 'seller_revoked', 'no_buyer_agent', 'harness_revoked', 'deny_rule', 'owner_denied', 'not_sealed', 'over_max_total', 'invalid_request',
  // it waits for the owner's yes
  'no_rule', 'total', 'daily_cap', 'price_changed', 'offer_changed',
  // the order and its payment
  'seller_declined', 'seller_silent', 'expired_unpaid', 'limit_of_the_hour', 'not_enough_money', 'gate_refused', 'wrong_address', 'payment_unknown', 'identity_revoked',
  // what came
  'files_dont_fit', 'files_missing', 'held_back', 'data_wrong',
  // the end, and a refund that is on its way
  'expired', 'cancelled', 'refund_waits', 'refunded', 'dispute_rejected', 'dispute_withdrawn', 'failed', 'error',
];

const EVENTS = [...[...OPEN, ...ENDS].map((state) => `purchase.${state}`), 'purchase.message', 'purchase.review_closing'];

/** What a run of src/buy refuses, as a reason. Every other code of theirs is `error`, with the code in `cause`. */
const REASON_OF = {
  OVER_MAX_TOTAL: 'over_max_total', OFFER_CHANGED: 'offer_changed',
  NOT_SEALED: 'not_sealed', SEALED_ONLY: 'not_sealed', SELLER_KEY_HIDDEN: 'not_sealed', SELLER_KEY_OLD: 'not_sealed', SELLER_KEY_WRONG: 'not_sealed',
  LISTING_PRICE: 'price_changed', SELLER_PRICE: 'price_changed', AMOUNT_NOT_PRICE: 'price_changed', DATASET_PRICE_CHANGED: 'price_changed', CURRENCY_NOT_ACCEPTED: 'price_changed', OPEN_ORDER_COSTS_MORE: 'price_changed',
  SELLER_LISTING: 'kind_not_available', DATASET_NOT_FOUND: 'kind_not_available', SELLER_REVOKED: 'seller_revoked', SELLER_DIFFERS: 'seller_mismatch', DATASET_UNAVAILABLE: 'seller_unavailable',
  SELLER_DECLINED: 'seller_declined', PAY_DECLINED: 'seller_declined', ACCEPT_NEVER: 'seller_silent', SELLER_DIDNT_ANSWER: 'seller_silent', ORDER_EXPIRED: 'expired_unpaid', PAY_TOO_LATE: 'expired_unpaid', ORDER_CANCELLED: 'cancelled',
  SPEND_DENIED: 'gate_refused', RECIPIENT_UNRESOLVED: 'wrong_address', PAY_ADDRESS_MISMATCH: 'wrong_address', PAY_FEE_ADDRESS: 'wrong_address', PAY_UNKNOWN: 'payment_unknown',
  HIRE_DISK_FULL: 'files_dont_fit', DISK_FULL: 'files_dont_fit', ENOSPC: 'files_dont_fit', EDQUOT: 'files_dont_fit',
  SOVGUARD_STOPPED: 'held_back', SOVGUARD_FLAGGED: 'held_back', SOVGUARD_TOO_LARGE: 'held_back', SOVGUARD_CANT_CHECK: 'held_back',
  HIRE_FILE_ABSENT: 'files_missing', DELIVERY_MISSING: 'files_missing', DELIVERY_UNPROVEN: 'files_missing', ARTIFACTS_BAD_HASH: 'files_missing', DATA_DELETED: 'files_missing', DATA_WRONG: 'data_wrong',
};
const NO_MONEY = /insufficient (?:funds|balance)|no spendable/i;

/** The reason behind an answer of src/buy, or behind an error. */
function reasonOf({ code, message, retryable } = {}) {
  if (NO_MONEY.test(message ?? '')) return 'not_enough_money';
  if (code === 'SPEND_DENIED' && retryable && /Hourly global limit/.test(message ?? '')) return 'limit_of_the_hour';
  return Object.hasOwn(REASON_OF, String(code)) ? REASON_OF[code] : 'error';
}

const isOver = (state) => ENDS.includes(state);

/** An answer of the door that isn't a purchase. `more` goes into its body: retryAfter in seconds, or `cause`. */
const callError = (code, message, more = {}) => Object.assign(new Error(message), { status: CALL_CODES[code], code, more });

module.exports = { DOOR, OPEN, ENDS, CALL_CODES, REASONS, EVENTS, reasonOf, isOver, callError };
