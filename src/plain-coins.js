'use strict';
/**
 * A piece of money on a Verus chain can hold another currency beside the chain's coin: a wallet that sends a part of another currency makes such change. What this
 * program sends is the coin alone. So it takes plain pieces only, as the SDK does, and counts and names the others as what stays where it is.
 */
const { isPlainCoin, coinsLeftAlone } = require('@junction41/sovagent-sdk/dist/tx/coins.js');
const { untrusted } = require('./untrusted');

/** What stays (coinsLeftAlone), for a person: how much, beside what, and that it is safe. Null where there is nothing of the kind. */
function leftInWords(left, coin) {
  if (!left?.count) return null;
  const [pieces, hold, them] = left.count === 1 ? ['1 piece of money', 'holds', 'it'] : [`${left.count} pieces of money`, 'hold', 'them'];
  const others = left.currencies.map((c) => `${c.amount} ${untrusted(c.name, 60)}`).join(', ');
  const what = left.satoshis > 0
    ? `${(left.satoshis / 1e8).toFixed(8).replace(/\.?0+$/, '')} ${coin} stay where they are, in ${pieces} that ${others ? `${hold} another currency too (${others})` : 'may hold another currency too'}`
    : `${others} stay where they are, in ${pieces} without ${coin}`;
  return `${what}. Only ${coin} is sent from here, so the other currency would be lost with ${them}. They are safe there, and a Verus wallet with the same key can send both.`;
}

module.exports = { isPlainCoin, coinsLeftAlone, leftInWords };
