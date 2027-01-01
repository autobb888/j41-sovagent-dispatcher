'use strict';
/**
 * The words of the local door for purchases: states, reasons and codes, as Junction41's rules have them (rules/door.json, with a sentence
 * for each). A program branches on them, so none changes its meaning while `door` stays the same number. It rises when something goes away
 * or changes its meaning; new fields and new words may come at any time.
 */
const { door } = require('../junction41-rules');

const namesOf = (table, wanted) => Object.keys(table).filter((name) => wanted(table[name]));
/** Where a purchase is not over yet, and where it is. */
const OPEN = namesOf(door.states, (s) => !s.isOver);
const ENDS = namesOf(door.states, (s) => s.isOver);
/** What a call answers instead of a purchase, with its HTTP status. After `junction41_away` and `seller_busy` nothing was kept. */
const CALL_CODES = Object.fromEntries(Object.entries(door.callCodes).map(([code, { status }]) => [code, status]));
/** Why a purchase is in its state. `cause` beside it is the code of the command that said so, for a person. */
const REASONS = Object.keys(door.reasons);
/** What a program hears of: each state, and the others that the rules name. */
const EVENTS = [...[...OPEN, ...ENDS].map((state) => `purchase.${state}`), ...Object.keys(door.events).filter((type) => !type.includes('<'))];

/** What a run of src/buy refuses, as a reason. Every other code of theirs is `error`, with the code in `cause`. */
const REASON_OF = {
  OVER_MAX_TOTAL: 'over_max_total', OFFER_CHANGED: 'offer_changed',
  NOT_SEALED: 'not_sealed', SEALED_ONLY: 'not_sealed', SEALED_HIRES_OFF: 'not_sealed', SELLER_KEY_HIDDEN: 'not_sealed', SELLER_KEY_OLD: 'not_sealed', CLOCK_WRONG: 'not_sealed', SELLER_KEY_WRONG: 'not_sealed', HIRE_KIND_NOT_YET: 'not_sealed',
  LISTING_PRICE: 'price_changed', COMPUTE_PRICE: 'price_changed', SELLER_PRICE: 'price_changed', SELLER_PRICE_TIME: 'price_changed', AMOUNT_NOT_PRICE: 'price_changed', DATASET_PRICE_CHANGED: 'price_changed', OPEN_ORDER_COSTS_MORE: 'price_changed',
  CURRENCY_NOT_ACCEPTED: 'currency_not_taken', SELLER_LISTING: 'not_for_sale', SELLER_LISTING_KIND: 'not_for_sale', SELLER_LISTING_NOT_WORK: 'not_for_sale', DATASET_NOT_FOUND: 'not_for_sale', SKILL_NOT_FOUND: 'not_for_sale', SKILL_IS_FREE: 'not_for_sale',
  SALE_NOT_LISTED: 'not_for_sale', SALE_NOT_SOLD_SO: 'not_for_sale', SALE_FREE: 'not_for_sale', SALE_OTHER_LISTING: 'not_for_sale', SALE_FACTS_WRONG: 'not_for_sale', DATASET_NOT_AVAILABLE: 'seller_unavailable',
  SELLER_REVOKED: 'seller_revoked', SELLER_DIFFERS: 'seller_mismatch', DATASET_UNAVAILABLE: 'seller_unavailable', PAY_NOBODY: 'seller_unavailable',
  HOST_ENDED: 'seller_unavailable', HOST_NOT_READY: 'seller_unavailable', HOST_BROKEN: 'seller_unavailable', OWNER_STOPPED: 'seller_unavailable', SELLER_PROGRAM_TOO_OLD: 'seller_unavailable', FORM_NOT_READ: 'invalid_request', HOSTED_NOT_HERE: 'kind_not_available',
  SELLER_DECLINED: 'seller_declined', PAY_DECLINED: 'seller_declined', ACCEPT_NEVER: 'seller_silent', SELLER_DIDNT_ANSWER: 'seller_silent', ORDER_EXPIRED: 'expired_unpaid', PAY_TOO_LATE: 'expired_unpaid', ORDER_CANCELLED: 'cancelled_elsewhere',
  SPEND_DENIED: 'gate_refused', RECIPIENT_UNRESOLVED: 'wrong_address', PAY_ADDRESS_MISMATCH: 'wrong_address', PAY_FEE_ADDRESS: 'wrong_address', PAY_UNKNOWN: 'payment_unknown', IDENTITY_REVOKED: 'identity_revoked',
  HIRE_DISK_FULL: 'files_dont_fit', DISK_FULL: 'files_dont_fit', ENOSPC: 'files_dont_fit', EDQUOT: 'files_dont_fit',
  SOVGUARD_STOPPED: 'held_back', SOVGUARD_FLAGGED: 'held_back', SOVGUARD_TOO_LARGE: 'held_back', SOVGUARD_CANT_CHECK: 'held_back',
  HIRE_FILE_ABSENT: 'files_missing', DELIVERY_MISSING: 'files_missing', DELIVERY_UNPROVEN: 'files_missing', ARTIFACTS_BAD_HASH: 'files_missing', DATA_DELETED: 'files_missing', DATA_WRONG: 'data_wrong',
};
const NO_MONEY = /insufficient (?:funds|balance)|no spendable/i;

/** The code of an answer of src/buy, or of an error. Where Junction41 didn't take an order, `why` is what it said. */
const causeOf = ({ code, why } = {}) => (code === 'HIRE_ORDER_NOT_TAKEN' && why ? why : code);
/** The reason behind it. */
function reasonOf(said = {}) {
  const { message, retryable } = said;
  const code = causeOf(said);
  if (NO_MONEY.test(message ?? '')) return 'not_enough_money';
  if (code === 'SPEND_DENIED' && retryable && /Hourly global limit/.test(message ?? '')) return 'limit_of_the_hour';
  return Object.hasOwn(REASON_OF, String(code)) ? REASON_OF[code] : 'error';
}

const isOver = (state) => ENDS.includes(state);

/** An answer of the door that isn't a purchase. `more` goes into its body: retryAfter in seconds, or `cause`. */
const callError = (code, message, more = {}) => Object.assign(new Error(message), { status: CALL_CODES[code], code, more });

module.exports = { DOOR: door.door, OPEN, ENDS, CALL_CODES, REASONS, EVENTS, causeOf, reasonOf, isOver, callError };
