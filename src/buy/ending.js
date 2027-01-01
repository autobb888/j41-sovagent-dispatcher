'use strict';
/**
 * How a run of src/buy ends: with one answer, {ok, code, message, …}, as the commands print it under --json. None of them ends the
 * process, asks on its own, or prints but through what it was given: a command and the local door use the same.
 */

const { isFormOver, isOwnFault, saidOf } = require('../own-fault');

/** Of a sealed hire: the same command again goes on with what was begun. */
const LATER_CODES = new Set(['SOVGUARD_NOT_CHECKED', 'HIRE_STEP_LATER', 'HIRE_NOT_SENT_YET', 'HIRE_ORDER_WAITS', 'ACCEPT_PENDING', 'ACCEPT_UNCHECKED', 'HIRE_BUSY', 'SELLER_UNREAD', 'DELIVERY_UNCHECKED']);

/** What these runs end with where nothing else is known. Whether they have paid stands in `at.txid`. */
const PAYS = new Set(['PAY_FAILED', 'HIRE_NOT_MADE']);

class Ended extends Error {
  constructor(answer) {
    super(answer.code);
    this.answer = answer;
  }
}
/** Ends the run here, with this answer. A `catch` on the way lets it pass (`isEnd`). */
const end = (answer) => { throw new Ended(answer); };
const isEnd = (e) => e instanceof Ended;

/**
 * The answer for whatever was thrown. An error whose message starts with CODE: keeps that code.
 * @param {string} code - for every other one
 * @param {object} at - the ids known so far
 */
function inWords(e, code, at) {
  const text = saidOf(e);
  if (e?.name === 'HireError' || e?.name === 'SealedHireError') {
    return { ok: false, code: e.code, message: text, ...at, ...(e.laterMs === undefined && !LATER_CODES.has(e.code) ? {} : { retryable: true }) };
  }
  const m = /^([A-Z][A-Z0-9_]+):\s*([\s\S]*)$/.exec(text);
  // Too many requests from this address in a minute: refused before anything was done.
  const sent = !isOwnFault(e) ? '' : at.txid ? `The payment went out (transaction ${at.txid}), so don't pay again. ` : PAYS.has(code) ? 'Nothing was paid now. ' : '';
  return { ok: false, code: m ? m[1] : isFormOver(e) ? e.code : code, message: `${sent}${m ? m[2] : text}`, ...at, ...(e?.statusCode === 429 ? { retryable: true } : {}) };
}

/** Runs `work` to its answer. Never throws. */
async function ending(code, at, work) {
  try { return await work(); } catch (e) { return isEnd(e) ? e.answer : inWords(e, code, at); }
}

/** Nobody is asked before this run pays: the spend gate (spend-policy.js) stands for the question. */
const isUnwatched = (options) => Boolean(options.yes || options.json || process.env.J41_HEADLESS_MAINNET_PAY === '1');

module.exports = { LATER_CODES, end, isEnd, inWords, ending, isUnwatched };
