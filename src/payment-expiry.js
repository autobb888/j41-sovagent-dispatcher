'use strict';
/**
 * The last block that can have a payment. Every payment gets one, the same as the SDK's own: whoever signs it refuses it without
 * (signer/light.js). It makes an end of what is signed and never arrived: some blocks later it can't be mined any more, and only
 * then may another one be paid in its place. Without it a payment could still be mined after days, beside the second one.
 */
const { DEFAULT_TX_EXPIRY_DELTA } = require('@junction41/sovagent-sdk/dist/tx/payment.js');
const { coinsOf, outpoints } = require('./tx-coins');

/** A transaction is dead this many blocks after the last one that can take it, if the network says that it doesn't know it. */
const DEAD_AFTER_BLOCKS = 10;

const isBlock = (n) => Number.isSafeInteger(n) && n > 0;

/** `passes` and `retryable` say the same, each to the callers that read it: the same command again is all that it takes. */
const noLastBlock = () => Object.assign(new Error('How far the chain is couldn\'t be found out, so nothing was signed. Try again in a few minutes.'), { code: 'PAYMENT_NO_LAST_BLOCK', retryable: true, passes: true });

/** The last block for a payment made now: the newest one and 60, as sendCurrency has it. Throws when the height isn't known, and then nothing is paid. */
function lastBlockAfter(height) {
  if (!isBlock(height)) throw noLastBlock();
  return height + DEFAULT_TX_EXPIRY_DELTA;
}

/** The same by Junction41's height. Where our own node signs, it takes its own (signer/full.js). */
async function lastBlockFor(client) {
  let height;
  try { height = (await client.getChainInfo())?.blockHeight; } catch { /* no answer is no height */ }
  return lastBlockAfter(height);
}

/** Is this transaction in no block that counts, and waiting for none, for both of them? One whose block was replaced is still named with that block. */
async function isNowhere(txid, { client, source }) {
  if (!await client.getTxStatus(txid).then((is) => is?.orphaned === true, (e) => e?.code === 'TX_NOT_FOUND')) return false;
  const tx = await source.getTransaction(txid);
  return tx === null || (Boolean(tx.blockhash) && !(tx.confirmations > 0));
}

/**
 * Can this signed payment never be mined any more? Only when its last block is DEAD_AFTER_BLOCKS behind for Junction41 and for the own source, and it is
 * nowhere for both. No answer: false.
 * @param {object} o - `client`: Junction41, `source`: the owner's own look at the chain (access-contract-keycheck.js)
 */
async function isOver({ rawhex, txid, network }, { client, source }) {
  try {
    const { Transaction, networks } = require('./verus-utxo-lib');
    const tx = Transaction.fromHex(rawhex, networks[network]);
    if (tx.getId() !== txid || !isBlock(tx.expiryHeight)) return false; // one without a last block can be mined for ever
    const isBehind = (height) => isBlock(height) && height >= tx.expiryHeight + DEAD_AFTER_BLOCKS;
    if (!isBehind((await client.getChainInfo())?.blockHeight) || !isBehind(await source.getHeight())) return false;
    return await isNowhere(txid, { client, source });
  } catch { return false; }
}

/**
 * Has something else spent a coin of this signed payment, so that no block can take the payment? Then how far the chain is, else null, and undefined where
 * nobody could say. It counts only once a block has it: what waits for one may go, and then the payment can still be mined.
 * @param {object} o - as for isOver
 */
async function spentElsewhere({ rawhex, txid }, { client, source }) {
  try {
    for (const { txid: from, vout } of outpoints(coinsOf(rawhex))) {
      if (!((await source.getTransaction(from))?.confirmations > 0) || await source.isUnspent(from, vout)) continue;
      // Asked after that: it may be this very payment that has spent it.
      return await isNowhere(txid, { client, source }) ? await source.getHeight() : null;
    }
    return null;
  } catch { return undefined; }
}

const CANT_SPEND = { COIN_NOT_SPENDABLE: 'they are spent, or nobody knows them. Most likely the first one went through: look at the transactions of your wallet', COIN_NOT_PLAIN: 'they hold another currency too, which a payment would lose' };

/**
 * A payment in the place of one that `isOver`. It spends a coin of that one, so that only one of the two can ever be in a block, whoever was wrong about
 * the first. Where it can't, only a person can say yes to a second one.
 * @param {object} o
 * @param {string[]|null} o.coins - those of the first one that count (tx-coins.js), or null where there is none
 * @param {(more: {spendOneOf?: object[]}) => Promise<string>} o.build - gives the signed transaction
 * @param {(why: string) => Promise<boolean>} o.ask - `why` it can't be shut out, for a person
 * @returns {Promise<{rawhex: string, coins: string[]}|null>} `coins`: those that the next one has to spend one of, if this one never gets there either. Null: the answer was no
 */
async function buildNext({ coins, build, ask }) {
  if (coins) {
    try {
      const rawhex = await build({ spendOneOf: outpoints(coins) });
      const shared = coinsOf(rawhex).filter((c) => coins.includes(c));
      if (!shared.length) throw Object.assign(new Error('The new payment spends no coin of the first one.'), { code: 'COIN_NOT_SPENDABLE' });
      return { rawhex, coins: shared };
    } catch (e) {
      if (!Object.hasOwn(CANT_SPEND, String(e.code))) throw e;
      if (!await ask(`a new payment has to spend a coin of the first one, so that only one of the two can ever go through, and it can't: ${CANT_SPEND[e.code]}`)) return null;
    }
  }
  const rawhex = await build({});
  return { rawhex, coins: coinsOf(rawhex) };
}

module.exports = { buildNext, DEAD_AFTER_BLOCKS, isBlock, isOver, lastBlockAfter, lastBlockFor, noLastBlock, spentElsewhere };
