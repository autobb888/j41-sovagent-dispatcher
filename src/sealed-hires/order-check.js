'use strict';
/**
 * A new order, held against what this sovagent publishes now, before its wrap is opened and before anything is taken. The line
 * is all that the buyer signed, and Junction41 passed it on: it could show another job beside it, bring an old line again, or
 * have made the buyer order from a listing that isn't the sovagent's any more. So each value is looked at here, and each has a
 * refusal of its own. Whether the buyer signed the line is checked right after this (hire-signature.js), and whether the order was
 * here before in orders-book.js.
 */
const { hireAmount, parseHireLine } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { askedFor, chainPriceIn } = require('@junction41/sovagent-sdk/dist/hires/price.js');
const { satsOf, viewDiffers } = require('@junction41/sovagent-sdk/dist/hires/view.js');
const { feeOf } = require('../platform-fee');
const { HireError } = require('./errors');
const { partsOf } = require('./junction41');
const { takesNoneOfOurs } = require('./other-side');

/** An order is taken for a day after it was signed. That is how long an answer may take where a person has to look first. */
const ORDER_WINDOW_S = 24 * 3600;
/** Two computers' clocks may differ by so much. Junction41 has the same number. */
const CLOCK_SLACK_S = 300;
/** The terms on data that Junction41 has for sealed hires, and that every sovagent keeps to: nothing is kept, nothing goes further. */
const DATA_TERMS = { retention: 'none', allowTraining: false, allowThirdParty: false, requireDeletionAttestation: true };

/** What a listing on the chain asks in this currency, in satoshis. Null without a clear price above 0 there: it takes no hire. */
function askedOf(entry, currency) {
  const asked = chainPriceIn(entry, currency);
  if (!asked.ok || asked.price === 0) return null;
  try { return satsOf(asked.price); } catch { return null; }
}

/** What it asks in this currency, as an amount, or null where nothing clear stands there for a listing of this kind. */
const asksFor = (kind, listing, currency) => { const asked = askedFor(listing, currency); return asked?.kind === kind ? asked.amount : null; };

/**
 * Does an order with this line pay what the listing asks? Work and a model at least that, a computer exactly that, because it is the price of its time. A model that names no price
 * is paid as it is used, so what is paid in advance is anything from the least that Junction41 asks. What data costs hangs on what is ordered: whoever makes it ready holds the two
 * against each other (data-way.js).
 */
function paysPrice(kind, listing, { amount, currency }) {
  if (kind === 'data') return true;
  const asked = asksFor(kind, listing, currency);
  if (asked === null) return false;
  return kind === 'computer' ? satsOf(amount) === satsOf(asked) : satsOf(amount) >= satsOf(asked);
}

const isAmount = (shown, line) => { try { return hireAmount(shown) === line; } catch { return false; } };

/** What Junction41 shows of the job must be what the line says. `isTaken`: later on a job costs more with each extension that was paid, so then it is no less. */
function checkView(job, line, { isTaken = false } = {}) {
  const field = viewDiffers(job, job.hire.text, line, { isTaken });
  if (field) throw new HireError('HIRE_ORDER_VIEW', { field });
}

/** The line and the sealed parts of a job's view, or a refusal that another look may lift. */
function orderOf(job) {
  const { order } = partsOf(job);
  const isWhole = typeof job?.hire?.text === 'string' && typeof job.hire.signature === 'string'
    && order && ['packet', 'wrap', 'buyerJobKey', 'buyerSigKey'].every((k) => typeof order[k] === 'string');
  if (!isWhole) throw new HireError('HIRE_ORDER_MISSING', { laterMs: 60_000 });
  return { text: job.hire.text, order, line: parseHireLine(job.hire.text) };
}

/**
 * Throws what is wrong with this order, else gives { line, text, order }.
 * @param {object} job - its whole view, as Junction41 gives it
 * @param {object} o
 * @param {string} o.me - this sovagent's i-address
 * @param {{form: string, termsHash: string, entry: object, payTo: string[]}|null} o.listing - the listing of that name as it stands on the chain now (published.js), or null
 * @param {'j41'|null} o.sovguard - what this sovagent's signed binding says about SovGuard now. Only held against an order for work: Junction41's reads nothing in any other
 * @param {string} [o.kind] - of what is ordered (kinds.js)
 * @param {boolean} [o.isOursRefused] - this sovagent doesn't want Junction41's SovGuard to read what it sends
 * @param {number} o.now - in seconds
 */
function checkOrder(job, { me, listing, kind = 'work', sovguard, isOursRefused = false, now }) {
  const { text, order, line } = orderOf(job);
  if (line.to !== me || line.from === me) throw new HireError('HIRE_ORDER_NOT_MINE', { field: line.to !== me ? 'To' : 'From' });
  checkView(job, line);
  if (line.ts > now + CLOCK_SLACK_S) throw new HireError('HIRE_ORDER_AHEAD', { laterMs: 60_000 });
  if (line.ts < now - ORDER_WINDOW_S) throw new HireError('HIRE_ORDER_OLD');
  if (line.deadline !== null && line.deadline <= now) throw new HireError('HIRE_ORDER_DEADLINE');
  if (!listing || (line.form ?? 'entry') !== listing.form) throw new HireError('HIRE_ORDER_LISTING');
  const { entry, payTo } = listing;
  if (listing.termsHash !== line.termsHash) throw new HireError('HIRE_ORDER_TERMS');
  const paid = satsOf(line.amount);
  if (!paysPrice(kind, listing, line)) throw new HireError('HIRE_ORDER_PRICE');
  if (line.payment !== 'prepay') throw new HireError('HIRE_ORDER_PAYMENT');
  if (!payTo.includes(line.payTo)) throw new HireError('HIRE_ORDER_PAYTO');
  if (kind === 'work' && line.sovguardToSeller !== sovguard) throw new HireError('HIRE_ORDER_SOVGUARD');
  if ((isOursRefused || takesNoneOfOurs(entry)) && line.sovguardToBuyer === 'j41') throw new HireError('SOVGUARD_OTHER_SIDE');
  if (satsOf(line.fee) !== feeOf(paid)) throw new HireError('HIRE_ORDER_FEE');
  if (Object.entries(DATA_TERMS).some(([k, v]) => line.dataTerms[k] !== v)) throw new HireError('HIRE_ORDER_DATA');
  return { line, text, order };
}

module.exports = { askedOf, asksFor, checkOrder, checkView, isAmount, orderOf, paysPrice, satsOf, ORDER_WINDOW_S, CLOCK_SLACK_S };
