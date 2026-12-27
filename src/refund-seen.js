'use strict';
/**
 * A refund may have left another way: from the seller's wallet on a phone, or from another computer. Junction41 looks on the chain for it and says which
 * transactions pay it and wait for their confirmation, and which could be this refund and something else as well. With one of them nothing is sent. The
 * seller names it, or says at a terminal that it is none: that stands for those transactions alone (`entry.notThese`), and the next one holds the refund again.
 */
const HEX64 = /^[0-9a-f]{64}$/;

const listOf = (said) => (Array.isArray(said) ? said : []);

/**
 * @param {object} said - what Junction41 says: a job, a stranded payment, or a refund of `GET /v1/me/guests?as=owner`
 * @param {{leg?: string|null, notThese?: string[]}} [o] - `leg`: in a job, which speaks of its other payments too, this refund's name (`refund:<jobId>`).
 *   `notThese`: transactions of which the seller said that they aren't this refund
 * @returns {{txid: string, waits: boolean}[]} `waits`: it pays this refund, and only its confirmation is missing
 */
function seenFor(said, { leg = null, notThese = [] } = {}) {
  const unclear = listOf(said?.paymentAmbiguities).filter((p) => !leg || listOf(p?.legs).includes(leg));
  const all = [...listOf(leg ? said?.refundsSeen : said?.paymentsSeen).map((p) => [p, true]), ...unclear.map((p) => [p, false])]
    .map(([p, waits]) => ({ txid: String(p?.txid).toLowerCase(), waits })).filter(({ txid }) => HEX64.test(txid) && !notThese.includes(txid));
  return all.filter(({ txid }, i) => all.findIndex((one) => one.txid === txid) === i);
}

/** Why nothing is sent, for whoever pays it. Null where Junction41 saw none. */
function whyNot(seen) {
  const ids = (waits) => seen.filter((p) => p.waits === waits).map((p) => p.txid).join(', ');
  const why = [ids(true) && `this refund seems to have left already, as ${ids(true)}, and is noted by itself once that is confirmed`, ids(false) && `it may have been paid with ${ids(false)}, which fits something else as well`].filter(Boolean);
  return why.length ? `Junction41 has seen a payment on the chain: ${why.join('. And ')}` : null;
}

/** The same as a hold of pending-refunds.json, or null. */
const holdOf = (seen) => (seen.length ? { reason: whyNot(seen), txids: seen.map((p) => p.txid) } : null);

module.exports = { holdOf, seenFor, whyNot };
