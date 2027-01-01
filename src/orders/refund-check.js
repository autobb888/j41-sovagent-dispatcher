'use strict';
/**
 * May this money of an order for a pack go back? Nobody has an identity here: whoever paid is all that is known of a buyer. Junction41 says
 * which order it was, what of it goes back and to where, and one that was broken into could say anything. So before it leaves, this must fit:
 *
 *  - the order was signed with this sovagent's key;
 *  - the Verus node that this computer asks shows the payment: to this sovagent, exactly what the order asked, and for nothing else;
 *  - it goes to the one address that paid. One that somebody entered by hand is held, as where the money came from an exchange or from a
 *    private address: nobody can see whose it is;
 *  - a pack that had begun was ended by the seller, by a note signed with that key, its listing gives the unused share back, and it is that share;
 *  - none of it went back before (refund-payee.js, `paid-back`). Where one transaction pays the price more than once, each output that is too
 *    much goes back by itself, and the price of the pack stays.
 *
 * Money that fits no order (`unmatched:`) has no order to look at, and all else of this holds too. What doesn't fit holds the refund with the
 * reason, and only the seller's word for that one refund sends it, as for hires.
 */
const { readPackOffer } = require('@junction41/sovagent-sdk/dist/packs/index.js');
const { DEPTH, NODE_AWAY, coins, payersOf } = require('../contract-refund-check');
const { looksUpNothing, outputsTo, satsTo } = require('../contract-tx-check');
const { wentBack } = require('../refund-payee');
const { orderOfLeg, strandedKey } = require('../stranded-refunds');
const { OrderNo } = require('./errors');
const { CLOCKS_MS } = require('./pack-offer');
const { shareOf } = require('./share');

const NODE = 'the Verus node that this computer asks';

class Held extends Error {}
const hold = (why) => { throw new Held(why); };

/**
 * @param {object} o
 * @param {string} o.dir         the dispatcher's folder, with what went back
 * @param {object} o.source      the chain source
 * @param {object} o.orders      src/orders/index.js
 * @param {{id: string, iAddress: string}} o.agent
 * @param {string} o.key         the refund's key in pending-refunds.json
 * @param {object} o.entry       the refund, as it stands there
 * @param {(txid: string, since: number) => Promise<string|null>} o.jobPaying       the hire that a transaction paid for
 * @param {(txid: string) => string|null} o.contractPaying                 the access contract that it paid for
 * @param {object} [o.run]       kept by the caller over many: that the node is away
 * @param {object} [o.seen]      gets the payment that goes back, for `notePaidBack`
 * @returns {Promise<string|null>} why it is held, or null
 */
async function orderRefundHold({ dir, source, orders, agent, key, entry, jobPaying, contractPaying, run = {}, seen = {} }) {
  const leg = { code: entry.strandedOrder ?? null, ...orderOfLeg(entry.legId) };
  const txid = leg.txid ?? String(entry.strandedTxid).toLowerCase();
  const sats = BigInt(entry.refundAmountSats);
  Object.assign(seen, { jobId: key, txids: [txid], got: null });

  const ask = async (fn) => {
    if (run.down) hold(run.down);
    try { return await fn(); } catch (e) {
      if (looksUpNothing(e)) return hold(`${NODE} looks up no payments, so nobody here can say who made this one. For one that does, set rpc_url under [chain] in config.toml`);
      run.down = NODE_AWAY(e); // one that is away is asked once, however many refunds wait for it
      return hold(run.down);
    }
  };

  /** What this order asked of its buyer, and what of it can go back. */
  async function askedBy(code) {
    let its;
    try { its = await orders.refundable(agent, code); } catch (e) {
      if (!(e instanceof OrderNo)) throw e;
      hold(e.code === 'ORDER_UNKNOWN' ? `your sovagent has signed no order ${code}` : `the order ${code} can't be looked at just now (${e.code})`);
    }
    const { stopped, pay, pack, code: signed } = readPackOffer(its.text);
    if (signed !== code) hold(`the text of order ${code} is another order's`);
    const part = BigInt(pay.find((p) => p.role === 'seller').amountSats);
    if (leg.isAgain || !its.hasBegun) return { part, most: part, signedAt: its.signedAt };
    if (its.left === null) hold(`its pack had begun, and you haven't ended it (j41-dispatcher packs stop ${code})`);
    if (stopped !== 'unused') hold('its listing says that nothing comes back of a pack that had begun');
    return { part, most: shareOf(part, pack.units, its.left), signedAt: its.signedAt };
  }

  async function decide() {
    const its = leg.code ? await askedBy(leg.code) : { part: sats, most: sats, signedAt: 0 };
    if (sats > its.most) hold(`${coins(sats)} would go back, and it can only be ${coins(its.most)}`);

    if (source.describe().state === 'not_configured') hold('this computer asks no Verus node, so nobody here can say who made this payment. Set rpc_url under [chain] in config.toml');
    const tx = await ask(() => source.getTransaction(txid));
    if (!tx || tx.txid !== txid) hold(`${NODE} does not show the payment ${txid} that Junction41 reports`);
    const confirmations = Number(tx.confirmations) || 0;
    if (confirmations < DEPTH) hold(`${NODE} shows the payment ${txid} with ${confirmations} confirmations; a refund waits for ${DEPTH}`);
    const paid = leg.vout === undefined ? tx : { ...tx, vout: [tx.vout?.[leg.vout]] };
    if (!outputsTo(paid, agent.iAddress).includes(its.part)) hold(`by ${NODE}, ${txid} didn't pay you ${coins(its.part)}`);
    if (!(tx.blocktime * 1000 >= its.signedAt - CLOCKS_MS)) hold(`by ${NODE}, ${txid} was made before the order was signed`);

    const other = await jobPaying(txid, 0) ?? contractPaying(txid);
    if (other) hold(`the payment ${txid} was made for something else (${other})`);
    const whose = orders.store.whosePayment(txid, Number(its.part));
    if (whose && whose !== leg.code) hold(`the payment ${txid} was made for the order ${whose}`);
    if (whose && leg.isAgain && leg.vout === undefined) hold(`the payment ${txid} is the one that the pack began with, and Junction41 calls it a second one`);

    const payers = await payersOf({ source, ask, tx });
    if (!payers) hold(`${NODE} doesn't say who made the payment ${txid}. It may have come from a private address, and ${entry.buyerAddress} was entered by hand`);
    if (!payers.has(entry.buyerAddress)) hold(`by ${NODE}, the payment ${txid} was not made by ${entry.buyerAddress}`);
    if (payers.size > 1) hold(`the payment ${txid} came from ${payers.size} addresses, as from an exchange, and ${entry.buyerAddress} is only one of them`);

    const before = wentBack(dir, [txid], key);
    // What stays here of one of these outputs: the price of the pack, without what went back of it. Nothing, where the pack began with another payment.
    const isPrice = leg.isAgain && leg.vout !== undefined && (Boolean(whose) || [null, undefined, txid].includes(orders.store.read(leg.code)?.txid));
    const ofPrice = before.find((o) => o.key === strandedKey(leg.ofPart))?.sats ?? 0n;
    const stays = isPrice && ofPrice < its.part ? its.part - ofPrice : 0n;
    seen.got = satsTo(tx, agent.iAddress) - stays; // so that of two that are sent at the same moment both see it (notePaidBack)
    if (stays && before.reduce((sum, o) => sum + o.sats, sats) > seen.got) hold(`${txid} paid you ${coins(seen.got + stays)}, and ${coins(stays)} of that is the price of the pack`);
    if (before.reduce((sum, o) => sum + o.sats, sats) > seen.got) hold(`the same payment goes back with another refund already (${before[0]?.key})`);
    return null;
  }

  try { return await decide(); } catch (e) {
    return e instanceof Held ? e.message : `it couldn't be checked (${String(e?.message || e).slice(0, 160)})`;
  }
}

module.exports = { orderRefundHold };
