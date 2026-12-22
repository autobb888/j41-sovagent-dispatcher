'use strict';
/**
 * Which contract modes are sold now: those that J41_CONTRACT_MODES names, the comma list that Junction41 reads too. With
 * nothing named there are no contracts (the owner's ruling: they come later). `pass` is one set price for a number of days.
 * `per_request` and `metered_term` have a running prepaid balance. Names that are no mode are ignored.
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
/** Junction41's codes for a request in a mode that is not sold while another is, and for any while none is. The dispatcher refuses with the same ones. */
const NOT_SOLD = 'CONTRACT_MODE_NOT_SOLD';
const OFF = 'CONTRACTS_OFF';
const NONE = 'Junction41 doesn\'t sell contracts right now.';
const PASSES_ONLY = 'Junction41 sells passes only for now: one set price for a number of days.';

/** The modes sold now. Empty: no contract is. */
function soldModes() {
  const named = String(process.env[ENV] ?? '').split(',').map((s) => s.trim());
  return MODES.filter((m) => named.includes(m));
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
  if (sold.length === 0) return NONE;
  return sold.length === 1 && sold[0] === 'pass' ? PASSES_ONLY : `Contracts are sold only as ${sold.join(' or ')} for now.`;
}

/** The code of a refusal now, and whether somebody's answer has one of the two. */
const notSoldCode = () => (soldModes().length ? NOT_SOLD : OFF);
const saysNotSold = (code) => code === NOT_SOLD || code === OFF;

/** The refusal of a mode that is not sold: the owner routes and the harness API answer it 400 with this code. */
function modeNotSold(message = soldText()) {
  return Object.assign(new Error(message), { code: notSoldCode(), status: 400 });
}

module.exports = { ENV, MODES, NOT_SOLD, OFF, soldModes, modeSold, unsoldModes, soldText, notSoldCode, saysNotSold, modeNotSold };
