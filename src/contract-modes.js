'use strict';
/**
 * Which contract modes are sold now (the owner's ruling, 2026-12-16): nothing with a running prepaid balance is sold
 * before launch, so only `pass` (one set price for a number of days) is. `per_request` and `metered_term` stay built and
 * come back by naming them in J41_CONTRACT_MODES, the comma list Junction41 reads too. Unknown names in it are ignored,
 * and a list that names no mode at all is `pass`.
 *
 * This says only what is newly sold, bought or renewed. It is never asked about a contract that is already running (its
 * calls, top-ups, receipts, end and refund), nor when published terms are read: they may still name a mode that is off,
 * and their hash is signed as they are.
 *
 * The list is read from the environment at each question, never kept.
 */

const ENV = 'J41_CONTRACT_MODES';
/** Every mode there is, in the canonical order of the SDK's contract terms. */
const MODES = Object.freeze(['per_request', 'metered_term', 'pass']);
/** Junction41's code for a request in a mode that is not sold; the dispatcher refuses with the same one. */
const NOT_SOLD = 'CONTRACT_MODE_NOT_SOLD';
const PASSES_ONLY = 'Junction41 sells passes only for now: one set price for a number of days.';

/** The modes sold now; never empty. */
function soldModes() {
  const named = String(process.env[ENV] ?? '').split(',').map((s) => s.trim());
  const sold = MODES.filter((m) => named.includes(m));
  return sold.length ? sold : ['pass'];
}

const modeSold = (mode) => soldModes().includes(mode);

/** The modes in `modes` (a listing's terms, a buy-list rule) that exist and are not sold now. */
function unsoldModes(modes) {
  const sold = soldModes();
  return Array.isArray(modes) ? MODES.filter((m) => modes.includes(m) && !sold.includes(m)) : [];
}

/** What is sold now, as a sentence; Junction41's own words while that is passes only. */
function soldText() {
  const sold = soldModes();
  return sold.length === 1 && sold[0] === 'pass' ? PASSES_ONLY : `Contracts are sold only as ${sold.join(' or ')} for now.`;
}

/** The refusal of a mode that is not sold: the owner routes and the harness API answer it 400 with this code. */
function modeNotSold(message = soldText()) {
  return Object.assign(new Error(message), { code: NOT_SOLD, status: 400 });
}

module.exports = { ENV, MODES, NOT_SOLD, soldModes, modeSold, unsoldModes, soldText, modeNotSold };
