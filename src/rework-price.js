'use strict';
/**
 * What the buyer agreed to pay for the redo of a job, as it was shown when they accepted it on this computer. `pay-rework`
 * holds the invoice against it: neither the seller's offer nor the buyer's yes has the price in what is signed, so the invoice
 * alone is only Junction41's word. One file per job, for the rework that was accepted last. Sealed hires have the seller's own
 * line besides (sealed-hires/buyer.js).
 */
const fs = require('node:fs');
const path = require('node:path');
const { oneSpelling } = require('./job-id');
const { fileOf } = require('./job-parties');
const { makeFolder, replace, ownTmp } = require('./disk-files');
const { untrusted } = require('./untrusted');

const SIDE = 'reworks';

/** Notes the price, without the fee. `invoice`: the one that Junction41 made of the accept; null until that is known. */
function keepPrice(dir, jobId, { amount, invoice = null }) {
  const file = fileOf(dir, SIDE, jobId);
  makeFolder(path.dirname(file));
  replace(file, JSON.stringify({ v: 1, amount, invoice, at: new Date().toISOString() }), { tmp: ownTmp(file) });
}

/** {amount, invoice} of a job's last accept; null if there is none, or it can't be read: then a person says what it was. */
function priceOf(dir, jobId) {
  try {
    const { v, amount, invoice } = JSON.parse(fs.readFileSync(fileOf(dir, SIDE, jobId), 'utf8'));
    return v === 1 && Number.isFinite(amount) ? { amount, invoice } : null;
  } catch { return null; }
}

/**
 * Why this invoice isn't paid, {code, message}, or null. `agreed`: priceOf; `most`: what the person gave with --amount; `mayAsk`:
 * somebody is there who is shown the price before anything is paid. A price that was noted before the end of its accept was heard
 * may be of an accept that never was, so the person's own word goes before that one.
 */
function whyNotThisPrice({ agreed, most, id, amount, mayAsk }) {
  const no = (code, message) => ({ code, message });
  if (most !== undefined && !(Number(most) > 0)) return no('BAD_AMOUNT', '--amount is a number of coins. Nothing was paid.');
  const asks = `Junction41 asks for ${untrusted(amount, 30)} for this rework`;
  const said = most === undefined ? [] : [Number(most)];
  const isUnsure = !said.length && !mayAsk && agreed && !agreed.invoice;
  const limits = isUnsure || (agreed?.invoice && oneSpelling(agreed.invoice) === oneSpelling(id)) ? [agreed.amount, ...said] : said;
  if (!limits.length) {
    return mayAsk ? null : no('PAY_AMOUNT_UNKNOWN', `This computer has no note of what you agreed to pay for this rework: it was accepted on the website, or with an older version. ${asks} (without the fee). Nothing was paid. `
      + 'Run it without --yes and --json to see it and decide, or add --amount with what you agreed to.');
  }
  const least = Math.min(...limits);
  return amount <= least ? null : no('PAY_AMOUNT_DIFFERS', `${asks}, and you agreed to ${least}. Nothing was paid. `
    + (isUnsure ? 'If you accepted another offer on the website since, add --amount with what you agreed to there.' : 'Don\'t pay for it in another way either, and tell support.'));
}

module.exports = { keepPrice, priceOf, whyNotThisPrice };
