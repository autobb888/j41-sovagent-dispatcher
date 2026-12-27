'use strict';
/**
 * Is the seller's part of an order there? Junction41 says which transaction it is, and the Verus node that this computer asks has to show it:
 * to this seller, exactly these satoshis (each open order has an amount of its own), made after the offer was signed, and as deep as the
 * price asks for. A node that looks up no transactions leaves it to Junction41's word, as with contracts; the seller reads that once.
 */
const { looksUpNothing, outputsTo } = require('../contract-tx-check');
const { junction41: RULES } = require('../rules/defaults.json');
const { OrderNo } = require('./errors');
const { CLOCKS_MS } = require('./pack-offer');

const HEX64 = /^[0-9a-f]{64}$/;

/** How many blocks a payment for a pack of this price needs. */
function depthFor(priceSats) {
  const coins = priceSats / 1e8;
  if (coins < RULES['at-once-below'].value) return 0;
  return coins <= RULES['one-block-up-to'].value ? 1 : RULES['blocks-above'].value;
}

/**
 * Throws an OrderNo: WAIT where it can't be said yet, PAYMENT_NOT_FOUND where the node shows something else. 'word': there is no node to ask.
 * @param {object} o
 * @param {object} o.source    the chain source (chainSourceFromConfig)
 * @param {number} o.signedAt  ms
 * @param {number} o.depth     blocks that it needs now
 */
async function seePayment({ source, txid, address, sats, signedAt, depth }) {
  const wait = (why) => { throw new OrderNo('WAIT', why); };
  if (!HEX64.test(String(txid))) wait(null); // nobody has paid yet
  if (source.describe().state === 'not_configured') return 'word';
  let tx;
  try { tx = await source.getTransaction(txid); } catch (e) {
    if (looksUpNothing(e)) return 'word';
    wait(`your Verus node didn't answer (${e.code ?? e.name})`);
  }
  if (!tx || tx.txid !== txid || (tx.blockhash && !(Number(tx.confirmations) > 0))) wait(`your Verus node doesn't have its payment ${txid} yet`);
  if (!outputsTo(tx, address).includes(BigInt(sats))) throw new OrderNo('PAYMENT_NOT_FOUND', `by your Verus node, ${txid} doesn't pay you what this order asks`);
  if (tx.blockhash && !(tx.blocktime * 1000 >= signedAt - CLOCKS_MS)) throw new OrderNo('PAYMENT_NOT_FOUND', `by your Verus node, ${txid} isn't newer than this order`);
  if ((Number(tx.confirmations) || 0) < depth) wait(null);
  return 'seen';
}

module.exports = { seePayment, depthFor };
