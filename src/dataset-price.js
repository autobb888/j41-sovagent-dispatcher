'use strict';

const { parseVrscAmount, formatVrsc } = require('./wallet');

// One row is at least 0.0001, and the hire signature prints four decimal places.
// A unit price on that grid stays exact when the platform formats the amount.
const MIN_UNIT_SATS = 10000;

/**
 * Final fix wave ruling (I-1 d, 2026-12-15): one hire of a catalog dataset buys at most this many rows. The buyer pulls
 * them inside the job's review window (60 minutes for a dataset job) at 100 a page; Junction41 refuses a larger hire
 * (DATASET_HIRE_TOO_LARGE), the seller's door a larger quote (DATASET_QUOTE_TOO_LARGE) and the buyer CLI both before
 * signing. The `default` dataset is held to its listing's 10x ceiling instead. Larger access is stage 2B's.
 */
const MAX_DATASET_ROWS_PER_HIRE = 20000;

function satsOf(input) {
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input < 0) return { ok: false, error: 'amount is not a number' };
    if (input === 0) return { ok: true, sats: 0 };
    return satsOf(input.toFixed(8));
  }
  if (typeof input !== 'string') return { ok: false, error: 'amount must be a decimal string or number' };
  const trimmed = input.trim();
  if (trimmed === '0' || /^0\.0+$/.test(trimmed)) return { ok: true, sats: 0 };
  return parseVrscAmount(trimmed);
}

/**
 * Price of one dataset question. units are the rows that question returns.
 * A question with no rows costs nothing and is not a hire.
 */
function quoteDataset({ matchCount, unitPrice } = {}) {
  if (!Number.isInteger(matchCount) || matchCount < 0) {
    return { ok: false, code: 'DATASET_COUNT', message: 'The row count is not a whole number.' };
  }
  const unit = satsOf(unitPrice);
  if (!unit.ok || unit.sats < MIN_UNIT_SATS || unit.sats % MIN_UNIT_SATS !== 0) {
    return {
      ok: false,
      code: 'DATASET_UNIT_PRICE',
      message: 'The dataset price must be at least 0.0001 per row, in steps of 0.0001.',
    };
  }
  if (matchCount > 1000000000) {
    return { ok: false, code: 'DATASET_TOO_MANY', message: 'This question matches more rows than one hire can price.' };
  }
  const amountSats = matchCount * unit.sats;
  if (!Number.isSafeInteger(amountSats)) {
    return { ok: false, code: 'DATASET_TOO_MANY', message: 'This question costs more than one hire can name.' };
  }
  return {
    ok: true,
    unit: 'row',
    unitPrice: formatVrsc(unit.sats),
    unitPriceSats: unit.sats,
    matchCount,
    units: matchCount,
    amountSats,
    amount: matchCount === 0 ? '0.00000000' : formatVrsc(amountSats),
  };
}

/**
 * Stage 2A Task 7: a catalog dataset's price is its own (the catalog's `pricing`, per row), never the on-chain entry's.
 * The same quote as quoteDataset, at that price, carrying its currency. Junction41 checks at hire that the hire's
 * currency is this one and its amount at least one row's price; rows x price stays this quote's check.
 */
function quoteDatasetPrice({ matchCount, pricing } = {}) {
  if (!pricing || typeof pricing !== 'object' || typeof pricing.currency !== 'string' || !pricing.currency) {
    return { ok: false, code: 'DATASET_UNIT_PRICE', message: 'The dataset names no price currency.' };
  }
  const quote = quoteDataset({ matchCount, unitPrice: pricing.amount });
  return quote.ok ? { ...quote, currency: pricing.currency } : quote;
}

/**
 * Stage 2A Task 7 fix round 1 (I2): how many rows a catalog job's payment bought at the dataset's per-row price,
 * floor(paid / price) in whole satoshis (never a floating-point division). 0 when the payment does not cover a row.
 */
function paidDatasetRows({ paid, pricing } = {}) {
  const unit = quoteDatasetPrice({ matchCount: 0, pricing });
  if (!unit.ok) return unit;
  const got = satsOf(paid);
  if (!got.ok) return { ok: false, code: 'PAYMENT_SHORT', message: 'The job names no amount this door can read, so no rows are returned.' };
  const unitSats = unit.unitPriceSats;
  return {
    ok: true,
    rows: (got.sats - (got.sats % unitSats)) / unitSats,
    unit: unit.unit,
    unitPrice: unit.unitPrice,
    unitPriceSats: unitSats,
    currency: unit.currency,
  };
}

/** A currency as Junction41 compares it (config canonicalCurrency): VRSC and VRSCTEST are the native coin. */
function currencyKey(currency) {
  if (typeof currency !== 'string') return null;
  const raw = currency.trim();
  if (!raw) return null;
  const upper = raw.toUpperCase();
  if (upper === 'VRSC' || upper === 'VRSCTEST') return 'native';
  return raw.toLowerCase();
}

/** The job's currency is the dataset's (as Junction41 checks it at hire). A missing currency is never the same. */
function sameCurrency(a, b) {
  const ka = currencyKey(a);
  return ka !== null && ka === currencyKey(b);
}

/**
 * The amount is exactly the door's quote. `maxUnits` (a catalog dataset: MAX_DATASET_ROWS_PER_HIRE) bounds the rows one
 * hire may buy, so a door that quotes more is refused here before anything is signed (final fix wave, I-1 d).
 */
function assertDatasetHireAmount({ amount, quote, maxUnits } = {}) {
  if (!quote || quote.ok !== true) {
    return {
      ok: false,
      code: (quote && quote.code) || 'DATASET_QUOTE',
      message: (quote && quote.message) || 'No price for this question.',
    };
  }
  if (quote.units === 0) {
    return {
      ok: false,
      code: 'DATASET_NO_ROWS',
      message: 'This question matches nothing, so there is nothing to charge and no hire is created.',
    };
  }
  if (Number.isInteger(maxUnits) && !(quote.units <= maxUnits)) {
    return {
      ok: false,
      code: 'DATASET_QUOTE_TOO_LARGE',
      message: `This question matches ${Number(quote.units).toLocaleString('en-US')} rows; one hire buys at most ${maxUnits.toLocaleString('en-US')}. Narrow the filter.`,
    };
  }
  const paid = satsOf(amount);
  if (!paid.ok) return { ok: false, code: 'BAD_AMOUNT', message: paid.error || 'amount is not valid' };
  if (paid.sats !== quote.amountSats) {
    return {
      ok: false,
      code: 'DATASET_PRICE',
      message: `This question matches ${quote.units} row${quote.units === 1 ? '' : 's'} at ${quote.unitPrice} each. The price is ${quote.amount}. Pass --amount ${quote.amount}.`,
      quote,
    };
  }
  return { ok: true, quote };
}

function paymentCoversQuote({ paid, quote } = {}) {
  if (!quote || quote.ok !== true) {
    return { ok: false, code: (quote && quote.code) || 'DATASET_QUOTE', quote };
  }
  if (quote.units === 0) {
    return {
      ok: false,
      code: 'DATASET_NO_ROWS',
      quote,
      message: 'This question matches nothing, so there is nothing to deliver.',
    };
  }
  const got = satsOf(paid);
  if (!got.ok || got.sats < quote.amountSats) {
    return {
      ok: false,
      code: 'PAYMENT_SHORT',
      quote,
      message: `This question is ${quote.units} rows at ${quote.unitPrice} each (${quote.amount}). The payment does not cover that price, so no rows are returned.`,
    };
  }
  return { ok: true, quote };
}

module.exports = {
  MIN_UNIT_SATS,
  MAX_DATASET_ROWS_PER_HIRE,
  satsOf,
  quoteDataset,
  quoteDatasetPrice,
  paidDatasetRows,
  sameCurrency,
  assertDatasetHireAmount,
  paymentCoversQuote,
};
