'use strict';
/**
 * What the Verus node that an owner's computer asks shows of a refund before it leaves (owner.js). Junction41 says what goes back, and to whom. A yes from
 * beforehand (`--yes`) counts only where that node shows the payment of the hire: made by whoever the refund goes to, to this owner, for at least so much, and
 * not gone back already. Else the owner is asked. And no yes sends more than the buyer paid.
 */
const { DEPTH, coins, paidFrom, payersOf } = require('../contract-refund-check');
const { looksUpNothing, satsTo } = require('../contract-tx-check');
const { isIAddress } = require('../job-parties');
const { jobPaymentReader } = require('../job-payment-notes');
const { unnamedOf, wentBack } = require('../refund-payee');

const HEX64 = /^[0-9a-f]{64}$/;
/** The price, extensions, reworks. One hire has no more payments that are looked up. */
const MOST = 50;

/**
 * @param {object} r - a refund of `GET /v1/me/guests?as=owner`; `paidWith`: the transactions that paid the hire, where Junction41 names them
 * @param {{source: object, dir: string, me: string, name: string, sats: number}} o - `source`: the chain source, `dir`: the dispatcher's folder, `me`: the owner, `name`: the refund's own, in the notes
 * @returns {Promise<{why: string|null, paid: bigint|null, back: bigint, seen: object}>} `why`: why the node doesn't show it, or null. `paid`: all that it shows that the buyer paid, null
 *   where it doesn't show every payment. `back`: what went back before. `seen`: for notePaidBack
 */
async function refundShown(r, { source, dir, me, name, sats, jobPaying = jobPaymentReader() }) {
  const named = [...new Set((Array.isArray(r.paidWith) ? r.paidWith : []).map((txid) => String(txid).toLowerCase()))];
  const seen = { jobId: r.jobId, txids: named.every((txid) => HEX64.test(txid)) && named.length <= MOST ? named : [], got: null };
  let back = 0n;
  const not = (why, paid = null) => ({ why, paid, back, seen });
  try {
    back = wentBack(dir, [...seen.txids, unnamedOf(r.jobId)], name).reduce((sum, one) => sum + one.sats, 0n);
    if (!seen.txids.length) return not('Junction41 doesn\'t say with which payment this hire was paid');
    if (typeof source.getTransaction !== 'function') return not(`this computer asks no Verus node (${source.describe().reason})`);
    let [got, paid, why] = [0n, 0n, null];
    for (const txid of seen.txids) {
      const tx = await source.getTransaction(txid);
      if (tx?.txid !== txid) return not(`your Verus node doesn't show the payment ${txid}`);
      const confirmations = Number(tx.confirmations) || 0;
      if (confirmations < DEPTH) why ??= `your Verus node shows the payment ${txid} with ${confirmations} confirmations, and it takes ${DEPTH}`;
      const other = jobPaying(txid, 0);
      if (other && other !== '?' && other !== r.jobId) why ??= `the payment ${txid} was made for hire ${other}`;
      if (!await isFrom(r.to, { source, tx, confirmations })) why ??= `by your Verus node, the payment ${txid} didn't come from ${r.to}`;
      got += satsTo(tx, me);
      paid += [me, r.view?.sovagent, r.view?.key].filter(Boolean).reduce((sum, to) => sum + satsTo(tx, to), 0n);
    }
    if (got < BigInt(sats) + back) why ??= `by your Verus node, ${coins(got)} came to you for this hire${back ? `, and ${coins(back)} went back` : ''}`;
    if (!why) seen.got = got;
    return not(why, paid);
  } catch (e) {
    return not(looksUpNothing(e) ? 'your Verus node looks up no payments' : `your Verus node couldn't be asked (${String(e?.message || e).slice(0, 160)})`);
  }
}

/** Did whoever gets the refund make this payment? By their address, or by a key of their VerusID, then or now. */
async function isFrom(to, { source, tx, confirmations }) {
  const ask = (fn) => fn();
  if (isIAddress(to)) return await paidFrom({ source, ask, tx, buyer: to, confirmations }) === true;
  const payers = await payersOf({ source, ask, tx });
  return payers?.size === 1 && payers.has(to);
}

module.exports = { refundShown };
