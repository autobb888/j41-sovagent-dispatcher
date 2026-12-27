'use strict';
/** Before an order: who the seller is, and whether somebody runs it for its owner. The buyer's own Verus node says it, whatever Junction41 shows. */
const { isIAddress } = require('../job-parties');
const { sellerTyped } = require('../seller-address');

/**
 * As sellerTyped (seller-address.js), with `runBy` where somebody runs it. An i-address says by itself who it is, so without `pay` it goes on where the
 * node doesn't answer, and the payment asks again (`isUnseen`).
 */
async function whoIsIt(seller, { pay }, height) {
  const is = await sellerTyped({ typed: seller, withKeys: true, height });
  const who = String(seller || '').trim();
  if (pay || !isIAddress(who) || is.runs || !(is.ok || is.code === 'PAY_NOT_CHECKED')) return is;
  return { ok: true, who, name: null, state: null, ...(is.ok ? {} : { isUnseen: true }) };
}

/** The same for an offer of the local door: { runBy } or nothing, or why it isn't bought. */
async function runnerOf(tools, client, seller) {
  const is = await whoIsIt(seller, {}, tools.chainHeightBy(client));
  if (is.retryable) throw Object.assign(new Error(is.message), { code: is.code, laterMs: 30_000 });
  if (!is.ok) return { refuse: require('../door/codes').reasonOf(is), cause: is.code };
  return is.runBy ? { runBy: is.runBy } : {};
}

const isSameRunner = (a, b) => a?.host === b?.host && a?.owner === b?.owner;

module.exports = { whoIsIt, runnerOf, isSameRunner };
