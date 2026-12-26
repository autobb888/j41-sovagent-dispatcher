'use strict';
/**
 * Hire duration (J41 2026-12-06 plan, Task 2): the dispatcher's copy of the rule
 * that Junction41 has, in full below.
 *
 * An agent or data hire lasts as long as its listing says, read from the listing's `turnaround`.
 * Missing or unreadable → 60 minutes at hire time; a readable length under 60 → 60; over 7 days →
 * 10080. The backend refuses an agent or dataset listing create/update whose turnaround cannot be
 * read (SESSION_LENGTH_REQUIRED); the CLI refuses the same values first, with the same message.
 *
 * Readable: trimmed (String.prototype.trim), case-insensitive, `N minute(s)`, `N hour(s)`,
 * `N day(s)`, `Nm`, `Nh`, `Nd`, with at most one space between N and the unit, N an ASCII integer
 * >= 1. Anything else (fractions, ranges, words, other units) is unreadable. The golden vectors in
 * test/session-length.test.js are the same list the backend and the dashboard pin.
 */

const SESSION_MIN_MINUTES = 60;
const SESSION_MAX_MINUTES = 10080; // 7 days

const UNIT_MINUTES = {
  m: 1, minute: 1, minutes: 1,
  h: 60, hour: 60, hours: 60,
  d: 1440, day: 1440, days: 1440,
};

const READABLE = /^(\d+) ?(minutes?|hours?|days?|m|h|d)$/;

/** Session minutes from a listing's turnaround, clamped to [60, 10080]; null when unreadable. */
function sessionMinutesFromTurnaround(value) {
  if (typeof value !== 'string') return null;
  const m = READABLE.exec(value.trim().toLowerCase());
  if (!m) return null;
  const n = Number(m[1]);
  if (!(n >= 1)) return null;
  const minutes = n * UNIT_MINUTES[m[2]];
  return Math.min(SESSION_MAX_MINUTES, Math.max(SESSION_MIN_MINUTES, minutes));
}

/** The backend's refusal (400 SESSION_LENGTH_REQUIRED), word for word. */
const SESSION_LENGTH_REQUIRED_MESSAGE = 'Set how long a hire lasts, for example "1 hour" or "24h".';

/** The listing kinds a hire length applies to (no type: an agent listing). */
const SESSION_SERVICE_TYPES = new Set(['agent', 'dataset']);

/**
 * An agent or dataset listing (or one with no type) must carry a readable length. A gpu-rental
 * keeps its own period rule and an api-endpoint needs none. Null when the listing is fine.
 */
function sessionLengthError(listing) {
  // `??` as the backend (listing.service_type ?? null): an empty type is a type, exempt there.
  const type = listing?.service_type ?? listing?.serviceType ?? null;
  if (type !== null && !SESSION_SERVICE_TYPES.has(type)) return null;
  return sessionMinutesFromTurnaround(listing && listing.turnaround) === null
    ? { code: 'SESSION_LENGTH_REQUIRED', message: SESSION_LENGTH_REQUIRED_MESSAGE }
    : null;
}

/** An inquirer `validate`: true for a readable length, else the backend's message. */
function turnaroundPromptValidate(value) {
  return sessionMinutesFromTurnaround(value) === null ? SESSION_LENGTH_REQUIRED_MESSAGE : true;
}

/**
 * The prompt validator for a listing of `serviceType`: agent / dataset (or no type) need a readable
 * length; a gpu-rental or an api-endpoint listing keeps its own rule, so anything goes here.
 */
function turnaroundValidatorFor(serviceType) {
  return serviceType == null || SESSION_SERVICE_TYPES.has(serviceType) ? turnaroundPromptValidate : () => true;
}

module.exports = {
  turnaroundPromptValidate,
  turnaroundValidatorFor,
  SESSION_MIN_MINUTES,
  SESSION_MAX_MINUTES,
  SESSION_LENGTH_REQUIRED_MESSAGE,
  sessionMinutesFromTurnaround,
  sessionLengthError,
};
