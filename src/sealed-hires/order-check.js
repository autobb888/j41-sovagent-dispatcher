'use strict';
/**
 * A new order, held against what this sovagent publishes now, before its wrap is opened and before anything is taken. The line
 * is all that the buyer signed, and Junction41 passed it on: it could show another job beside it, bring an old line again, or
 * have made the buyer order from a listing that isn't the sovagent's any more. So each value is looked at here, and each has a
 * refusal of its own. Whether the buyer signed the line is checked right after this (hire-signature.js), and whether the order was
 * here before in orders-book.js.
 */
const { hireAmount, jobRef, listingTermsHash, parseHireLine } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { sameCurrency } = require('../dataset-price');
const { listedPriceOf } = require('../onchain-listing');
const { FEE_RATE } = require('../platform-fee');
const { HireError } = require('./errors');
const { partsOf } = require('./junction41');

/** An order is taken for a day after it was signed. That is how long an answer may take where a person has to look first. */
const ORDER_WINDOW_S = 24 * 3600;
/** Two computers' clocks may differ by so much. Junction41 has the same number. */
const CLOCK_SLACK_S = 300;
/** The terms on data that Junction41 has for sealed hires, and that every sovagent keeps to: nothing is kept, nothing goes further. */
const DATA_TERMS = { retention: 'none', allowTraining: false, allowThirdParty: false, requireDeletionAttestation: true };

/** An amount as it stands in a line in whole satoshis, so that nothing is compared as a float. */
function satsOf(amount) {
  const [whole, part = ''] = hireAmount(amount).split('.');
  return BigInt(whole) * 100_000_000n + BigInt(part.padEnd(8, '0'));
}
/** The fee of an amount, in satoshis, halves up: what Junction41 asks. */
const feeOf = (sats) => (sats * BigInt(Math.round(FEE_RATE * 1000)) + 500n) / 1000n;

const is = (a, b) => a !== undefined && a !== null && String(a) === String(b);
const isAmount = (shown, line) => { try { return hireAmount(shown) === line; } catch { return false; } };

/** The time that a view gives, in seconds, or null. */
const secondsOf = (t) => (t === null || t === undefined ? null : Math.floor(Date.parse(t) / 1000));

/**
 * What Junction41 shows of the job must be what the line says. `isTaken`: later on a job costs more with each extension that
 * was paid, so then it is no less.
 */
function checkView(job, line, { isTaken = false } = {}) {
  const { sealed = {}, payment = {} } = job;
  const shows = {
    'the hire\'s number': job.jobHash === jobRef(job.hire.text),
    From: job.buyerVerusId === line.from,
    To: job.sellerVerusId === line.to,
    Amt: isAmount(job.amount, line.amount) || (isTaken && Number(job.amount) > Number(line.amount)),
    currency: is(job.currency, line.currency),
    Deadline: secondsOf(job.deadline) === line.deadline,
    'SG-ToBuyer': (sealed.sovguard?.toBuyer ?? null) === line.sovguardToBuyer,
    'SG-ToSeller': (sealed.sovguard?.toSeller ?? null) === line.sovguardToSeller,
    PayTo: (payment.address ?? null) === null ? !isTaken : payment.address === line.payTo,
  };
  const wrong = Object.keys(shows).find((name) => !shows[name]);
  if (wrong) throw new HireError('HIRE_ORDER_VIEW', { field: wrong });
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
 * @param {{entry: object, payTo: string[]}|null} o.listing - the listing of that name as it stands on the chain now, or null
 * @param {'j41'|null} o.sovguard - what this sovagent's signed binding says about SovGuard now
 * @param {boolean} [o.isOursRefused] - this sovagent doesn't want Junction41's SovGuard to read what it sends
 * @param {number} o.now - in seconds
 */
function checkOrder(job, { me, listing, sovguard, isOursRefused = false, now }) {
  const { text, order, line } = orderOf(job);
  if (line.to !== me || line.from === me) throw new HireError('HIRE_ORDER_NOT_MINE', { field: line.to !== me ? 'To' : 'From' });
  checkView(job, line);
  if (line.ts > now + CLOCK_SLACK_S) throw new HireError('HIRE_ORDER_AHEAD', { laterMs: 60_000 });
  if (line.ts < now - ORDER_WINDOW_S) throw new HireError('HIRE_ORDER_OLD');
  if (line.deadline !== null && line.deadline <= now) throw new HireError('HIRE_ORDER_DEADLINE');
  if (!listing) throw new HireError('HIRE_ORDER_LISTING');
  const { entry, payTo } = listing;
  if (listingTermsHash(entry) !== line.termsHash) throw new HireError('HIRE_ORDER_TERMS');
  const paid = satsOf(line.amount);
  const { price, currency } = listedPriceOf(entry);
  let asked = null;
  try { asked = satsOf(price); } catch { /* a listing without a price that can be read takes no hire */ }
  if (asked === null || asked <= 0n || paid < asked || !sameCurrency(currency ?? line.currency, line.currency)) throw new HireError('HIRE_ORDER_PRICE');
  if (line.payment !== 'prepay') throw new HireError('HIRE_ORDER_PAYMENT');
  if (!payTo.includes(line.payTo)) throw new HireError('HIRE_ORDER_PAYTO');
  if (line.sovguardToSeller !== sovguard) throw new HireError('HIRE_ORDER_SOVGUARD');
  if (isOursRefused && line.sovguardToBuyer === 'j41') throw new HireError('SOVGUARD_OTHER_SIDE');
  if (satsOf(line.fee) !== feeOf(paid)) throw new HireError('HIRE_ORDER_FEE');
  if (Object.entries(DATA_TERMS).some(([k, v]) => line.dataTerms[k] !== v)) throw new HireError('HIRE_ORDER_DATA');
  return { line, text, order };
}

module.exports = { checkOrder, checkView, isAmount, orderOf, satsOf, feeOf, ORDER_WINDOW_S, CLOCK_SLACK_S };
