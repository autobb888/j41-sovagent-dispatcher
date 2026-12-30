'use strict';
/** The most that a purchase may cost, with Junction41's fee: what the buyer says before it is ordered. Above it nothing is ordered or paid. */
const { feeOf } = require('../platform-fee');

const COINS = /^(\d{1,15})(?:\.(\d{1,8}))?$/;
/** An amount in satoshis (BigInt); null if the text is none. A number may be a hair off: it is rounded to the satoshi. */
function sats(amount) {
  if (typeof amount === 'number') return Number.isFinite(amount) ? BigInt(Math.round(amount * 1e8)) : null;
  const m = COINS.exec(String(amount ?? '').trim());
  return m && BigInt(m[1] + (m[2] || '').padEnd(8, '0'));
}
const coins = (n) => `${n / 100000000n}.${(n % 100000000n).toString().padStart(8, '0')}`.replace(/\.?0+$/, '');

/** A price and what Junction41 takes on top of it, in satoshis. */
const withFee = (price) => sats(price) + feeOf(sats(price));
const sumOf = (outputs) => outputs.reduce((sum, { amount }) => sum + sats(amount), 0n);

/** What a payment costs, in the words of the question about it: the sum, and its two parts where Junction41's fee is in it. */
function withItsFee([seller, fee]) {
  const [price, more] = [sats(seller.amount), fee ? sats(fee.amount) : 0n];
  return more ? `${coins(price + more)} (${coins(price)} to the seller, and a fee of ${coins(more)})` : coins(price);
}

/** Why nothing is bought at this total, as {code, message, total}, or null. `most`: as the buyer gave it, undefined for no limit. */
function whyOver(total, most, currency) {
  if (most === undefined || most === null) return null;
  const limit = sats(most);
  if (limit === null || limit <= 0n) return { code: 'BAD_MAX_TOTAL', message: '--max-total must be a positive number, with at most 8 decimals.' };
  if (total <= limit) return null;
  return { code: 'OVER_MAX_TOTAL', message: `This costs ${coins(total)} ${currency} with Junction41's fee, and you want to pay ${coins(limit)} at most.`, total: coins(total) };
}

module.exports = { sats, coins, withFee, sumOf, withItsFee, whyOver };
