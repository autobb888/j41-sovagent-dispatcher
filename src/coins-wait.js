'use strict';
/**
 * Coins that wait for a block. An update and a payment spend whole coins, and what comes back of them can be spent once a block has it: right after a write a
 * wallet with one coin has none for a minute or two. It isn't empty then, and nobody has to send it money. The SDK says so with a code of its own from 2.21 on;
 * what is built here without it, and the watch over the fee money, ask here. An SDK before that says that there are no coins, as it always did.
 */
const { keptSats } = require('./kept-coins');

const CODE = 'COINS_WAIT_FOR_BLOCK';

/** Whether this error says so. Nothing was signed or sent then, whatever it was for. */
const coinsWait = (e) => e?.code === CODE;

/** Satoshis that a transaction without a block is spending: Junction41's balance counts such a coin until the block, and its list hasn't got it. Those that this
 * computer keeps for something else (kept-coins.js) lie there, and don't wait. 0 where nobody says it. */
function waitingOf(balance, utxos) {
  const satoshis = balance?.balances?.[0]?.satoshis;
  return Number.isSafeInteger(satoshis) ? Math.max(0, satoshis - (utxos ?? []).reduce((sum, coin) => sum + coin.satoshis, 0) - keptSats(utxos)) : 0;
}
const waitingSats = async (client, utxos) => waitingOf(await Promise.resolve(client.getBalance?.()).catch(() => null), utxos);

/** Whether nothing was written on it since it was registered. The registration writes at most one key: which kind of listing it is. */
const isNew = (held) => Boolean(held) && Object.keys(held.contentmultimap ?? {}).length <= 1;

/** `e`, which says that there are too few coins for a write on `held`, or in its place that they wait, or that the first ones of a new name are still to come. */
async function orThatTheyWait(client, utxos, e, held = null, address = null) {
  if (!(await waitingSats(client, utxos))) {
    if (utxos?.length || keptSats(utxos) || !isNew(held)) return e;
    const words = `This name is new: Junction41 sends its first coins within a minute or two of the registration. Run this again then. Nothing was written.${address ? ` If none come, send some to ${address}.` : ''}`;
    return Object.assign(new Error(words), { code: e.code });
  }
  return Object.assign(new Error('Your coins are waiting for the next block. Try again in a minute or two. Nothing was written.'), { code: CODE });
}

/** What `build` makes of an identity. With too few coins for it, the error says whether others wait. */
async function buildWith(client, utxos, build) {
  try { return await build(); } catch (e) { throw require('./inbox-deadletter').isFundingFailure(e) ? await orThatTheyWait(client, utxos, e) : e; }
}

module.exports = { buildWith, coinsWait, orThatTheyWait, waitingOf, waitingSats };
