'use strict';
/** Amounts of the door: texts with 8 decimals. */
const { sats: exactly, withFee } = require('../buy/max-total');

/** In satoshis, from a text or a number. Throws for anything that is no amount. */
function satsOf(amount) {
  const n = exactly(typeof amount === 'string' && !/^\d+(\.\d{1,8})?$/.test(amount) ? Number(amount) : amount);
  if (n === null || n < 0n) throw Object.assign(new Error('Not an amount'), { code: 'BAD_AMOUNT' });
  return n;
}
const fixed = (n) => `${n / 100000000n}.${(n % 100000000n).toString().padStart(8, '0')}`;
/** An amount in the door's form. */
const text = (amount) => fixed(satsOf(amount));
/** A price with Junction41's fee, or with the one that is named. */
function moneyOf(price, currency, fee) {
  const total = fee === undefined ? withFee(fixed(satsOf(price))) : satsOf(price) + satsOf(fee);
  return { price: text(price), fee: fixed(total - satsOf(price)), total: fixed(total), currency };
}
const feeOn = (price) => fixed(withFee(text(price)));

module.exports = { satsOf, fixed, text, moneyOf, feeOn };
