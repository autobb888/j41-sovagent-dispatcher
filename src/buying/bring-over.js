'use strict';
/**
 * A VerusID that only buys pays from its i-address (role.js), and Junction41 sends a new name its first money to the address of its key. So where a payment
 * has too little at the i-address, what lies at the other one comes over first: all but 0.02, which stays there for the chain's fees. It goes to its own
 * i-address and nowhere else, as every payment of this wallet does: it is held meanwhile, it is noted, it has a last block, and it can go out only once.
 */
const { waitingSats } = require('../coins-wait');
const { FEE_SATS } = require('../fee-tank');
const { coinsLeftAlone, isPlainCoin, leftInWords } = require('../plain-coins');
const { waitForStartingMoney } = require('../starting-money');
const { BUSY, KEPT_FOR_FEES_SATS, LEAST_SATS, MOST, coins, send } = require('./empty');
const { isBuyer } = require('./role');

const LOOK_EVERY_MS = 5000;
/** So long it waits for the block that has it. */
const WAIT_MS = 180_000;
/** Until then what Junction41 sends a new name may still be on its way. */
const NEW_FOR_MS = 3600_000;

const isNew = ({ registeredAt }, now = Date.now()) => now - Date.parse(registeredAt) < NEW_FOR_MS;

const plainAt = (utxos, address) => (utxos ?? []).filter((u) => u.address === address && Number.isSafeInteger(u.satoshis) && u.satoshis > 0 && isPlainCoin(u));
const sumOf = (some) => some.reduce((sum, u) => sum + u.satoshis, 0);

/** What of the coins at the address of its key would go over: { utxos, sats, stays }, or null where that is nothing. */
function toBring(utxos, address) {
  const some = plainAt(utxos, address).sort((a, b) => b.satoshis - a.satoshis).slice(0, MOST);
  const sats = sumOf(some) - KEPT_FOR_FEES_SATS - FEE_SATS;
  return sats >= LEAST_SATS ? { utxos: some, sats, stays: KEPT_FOR_FEES_SATS } : null;
}

/** What there is to do before a payment of `need` satoshis from the i-address, by what lies there now: { isThere }, { piece } to bring, or { few } with the reason. */
function lookAt(utxos, { iAddress, address, need, coin }) {
  const has = sumOf(plainAt(utxos, iAddress));
  if (has >= need) return { isThere: true };
  const piece = toBring(utxos, address);
  if (piece && has + piece.sats >= need) return { piece };
  const others = leftInWords(coinsLeftAlone((utxos ?? []).filter((u) => [iAddress, address].includes(u.address))), coin);
  const lies = has ? `${coins(has)} ${coin} lie at` : 'nothing lies at';
  return {
    hasNone: !has && !plainAt(utxos, address).length,
    few: `Insufficient funds: this payment takes ${coins(need)} ${coin} with the chain's fee, and ${lies} ${iAddress}, where it pays from${piece ? `, and ${coins(piece.sats)} more could come from the address of its key` : ''}. What was sent to this name a moment ago counts once a block has it.${others ? ` ${others}` : ''}`,
  };
}

/**
 * Has this wallet enough for a payment of `need` satoshis? Null, or { code, message, retryable } with why not, for a person. It only looks: so it is asked before
 * anybody agrees to an order. What Junction41 sends a new name may still be on its way, and the payment waits for that.
 */
async function tooLittle({ keys, client, need, coin, now = Date.now }) {
  const { utxos } = await client.getUtxos();
  const few = whyTooLittle(utxos, { keys, need, coin, now });
  if (few === null) return null;
  const waiting = await waitingSats(client, utxos);
  if (waiting > 0 && sumOf((utxos ?? []).filter(isPlainCoin)) + waiting >= need) return { code: 'PAY_PENDING', retryable: true, message: 'Your coins are waiting for the next block. Try again in a minute or two.' };
  return { code: 'PAY_FAILED', message: few };
}
function whyTooLittle(utxos, { keys, need, coin, now }) {
  if (isBuyer(keys)) {
    const { few = null, hasNone } = lookAt(utxos, { iAddress: keys.iAddress, address: keys.key.address, need, coin });
    return hasNone && isNew(keys, now()) ? null : few;
  }
  const some = (utxos ?? []).filter((u) => Number.isSafeInteger(u.satoshis) && u.satoshis > 0);
  const has = sumOf(some.filter(isPlainCoin));
  if (has >= need) return null;
  const others = leftInWords(coinsLeftAlone(some), coin);
  return `Insufficient funds: this payment takes ${coins(need)} ${coin} with the chain's fee, and its wallet has ${has ? `${coins(has)} ${coin}` : 'nothing'} that it can pay with.${others ? ` ${others}` : ''}`;
}

/**
 * Sees to it that `need` satoshis lie at the i-address, where they can come from the address of the key.
 * @param {object} o
 * @param {object} o.keys - its facts, and its key handle as `key`
 * @param {number} o.need - what the payment takes, with the chain's fee
 * @param {() => Promise<object>} o.hold - keeps every other payment of this wallet away: { no, waits } or { stamp(txid), release() }
 * @param {() => Promise<object|null>} o.settle - looks at the note of its last payment again; null once that has arrived
 * @param {boolean} [o.isOnce] - does what can be done now, and doesn't wait. It also leaves it to the payment to find that there is too little
 * @returns {Promise<{ok: false, code: string, message: string, retryable: true}|null>} null: the payment can go on. Otherwise it is for later. Throws where nothing was brought,
 *   MONEY_TOO_LITTLE where all of it isn't enough
 */
async function bringOver({ keys, client, need, hold, settle, coin, network, say = () => {}, isOnce = false, now = Date.now, sleep = (ms) => new Promise((r) => { setTimeout(r, ms); }) }) {
  if (!isBuyer(keys)) return null;
  const { key, iAddress } = keys;
  const { address } = key; // by its own key, whatever Junction41 says
  const later = (message) => ({ ok: false, code: 'PAY_PENDING', retryable: true, message });
  const look = async () => lookAt((await client.getUtxos()).utxos, { iAddress, address, need, coin });
  const tooFew = ({ few }) => { if (isOnce) return null; throw Object.assign(new Error(few), { code: 'MONEY_TOO_LITTLE' }); };

  let is = await look();
  if (is.hasNone && !isOnce && isNew(keys, now())) {
    await waitForStartingMoney({ client, address, log: say, now, sleep });
    is = await look();
  }
  if (is.isThere) return null;
  if (!is.piece) return tooFew(is);

  let txid;
  const held = await hold();
  if (held.no) return later(`${BUSY[held.no](held.waits ?? undefined)} Try again in a few minutes.`);
  try {
    is = await look(); // what lies there counts from now on
    if (is.isThere) return null;
    if (!is.piece) return tooFew(is);
    txid = await send(is.piece, { address: iAddress, shown: `${iAddress}, where it pays from` }, { key, iAddress, client, held, coin, network, say });
  } finally { held.release(); }

  const onItsWay = `What it pays with is on its way from the address of its key to ${iAddress}, and no block has it yet (${txid}). Try again in a few minutes.`;
  if (isOnce) return later(onItsWay);
  say('  The payment goes on once a block has it: a minute or two.');
  const end = now() + WAIT_MS;
  while (now() < end) {
    await sleep(LOOK_EVERY_MS);
    try {
      const { utxos } = await client.getUtxos();
      if (plainAt(utxos, iAddress).some((u) => u.txid === txid) && !await settle()) return null;
    } catch { /* a failed look is no answer: the next one asks again */ }
  }
  return later(onItsWay);
}

module.exports = { bringOver, isNew, toBring, tooLittle };
