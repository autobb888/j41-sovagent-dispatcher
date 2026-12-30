'use strict';
/**
 * Is what didn't come only on its way? Nobody could say it, check it or hand it out just now, and the same again finds it later: nobody has
 * to do anything. Every other failure is an answer, or something that is wrong on this computer, and that is for a person.
 */
const { LATER_CODES } = require('../buy/ending');
const { fateOf, waitOf } = require('./junction41');
const { isOurs } = require('./send');

const LATER = new Set([...LATER_CODES, 'NO_CONNECTION', 'HIRE_PAGE_WRONG', 'HIRE_FILE_WAITS', 'AUTH_BACKOFF']);
/** An answer has a status, and a line that broke has what broke it. A damaged file here, or a fault in this program, has neither. */
const isFromThere = (e) => e.statusCode !== undefined || e.cause !== undefined;

/** Of an error, or of what somebody made of one: {code, retryable, laterMs}. */
function isLater(e) {
  if (e.code === 'IDENTITY_REVOKED') return false; // an answer, though Junction41 says it where it says that nobody is signed in
  if (e.retryable === true || waitOf(e) !== null || LATER.has(e.code)) return true;
  return e instanceof Error && !isOurs(e) && isFromThere(e) && fateOf(e) === 'later';
}

/** The same as fields, for an answer that holds a code in place of an error: `laterMs` where somebody said how long to wait. */
const laterOf = (e) => (isLater(e) ? { retryable: true, ...(waitOf(e) !== null && { laterMs: waitOf(e) }) } : {});

module.exports = { isLater, laterOf };
