'use strict';
/**
 * A dispute about a sealed hire, on the seller's side: the answer, and the refund that follows from it. Both work without the
 * keys of the hire: then the answer goes without words.
 *
 * In a hire with signed steps the answer names its numbers, and what a refund comes to is worked out here: from the line that the buyer signed and
 * what was agreed to later. In every other hire what is signed for Junction41 names the answer and not its numbers, and Junction41 could show
 * another percentage to each side. So the numbers stand at the head of the sealed words in both, and what was answered is written down here before
 * it goes (orders-book.js). A refund is only sure when Junction41 says the same as that and as the line that the buyer signed.
 */
const { hireAmount, jobRef, parseHireLine } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { sameCurrency } = require('../dataset-price');
const { isDefaultedSale } = require('../dispute-sweep');
const { whyNotAgain } = require('../hire-terms');
const { HireError, sentenceOf } = require('./errors');
const { satsOf } = require('./order-check');

/** The hire, or null where nobody here can open it any more. */
function hireOf(seller, ref) {
  try { return seller.sealed.open(ref); } catch (e) {
    if (e.code === 'HIRE_KEYS_LOST_HERE' || e.code === 'HIRE_FOLDER_DAMAGED') return null;
    throw e;
  }
}

/**
 * The step of an answer to dispute `no`: the one that is on its way or arrived. A new one where the dispute is open although one was
 * done: Junction41 refused that, or opened the dispute again because the buyer couldn't pay the rework that was offered.
 */
function stepFor(hire, no, isOpen) {
  const tries = Object.entries(hire.kept().steps ?? {}).filter(([, s]) => s.what === 'answer' && s.no === no);
  const [id, last] = tries.at(-1) ?? [];
  if (id && !(last.isDone && isOpen)) return id;
  return tries.length ? `answer-${no}-${tries.length + 1}` : `answer-${no}`;
}

/**
 * @param {object} o
 * @param {object} o.seller - seller.js
 * @param {object} o.job - its view
 * @param {'refund'|'rework'|'rejected'} o.action
 * @param {number} [o.refundPercent]
 * @param {number|string} [o.reworkCost]
 * @param {string} o.words
 * @returns {Promise<{isDone: boolean, isWordless: boolean, code: string|null, why?: string}>} throws where Junction41 will never take it
 */
async function answerDispute({ seller, job, action, refundPercent = null, reworkCost = null, words }) {
  const { steps } = seller;
  const ref = job.jobHash;
  const hire = hireOf(seller, ref);
  const no = action === 'rework' && whyNotAgain(job, hire?.kind);
  if (no) throw new HireError(no);
  const signed = signedWith({ seller, job, action });
  if (!hire) {
    await steps.answerWithoutWords({ ref, jobId: job.id, action, refundPercent, reworkCost, ...signed });
    return { isDone: true, isWordless: true, code: null };
  }
  const { currency } = hire.facts();
  const head = steps.ANSWERS[action]({ refundPercent, reworkCost, currency });
  const dispute = await steps.disputeOf(job.id);
  const step = { what: 'answer', no: dispute.no, action, refundPercent, reworkCost, ...(signed.isSigned ? { isSigned: true, paid: signed.paid } : {}) };
  if (steps.answerAt(dispute, step) === 'other') throw new HireError('HIRE_DISPUTE_ANSWERED');
  const is = await steps.take(hire, stepFor(hire, dispute.no, dispute.action === 'pending'), { ...step, words: { kind: 'dispute_response', text: words ? `${head}\n\n${words}` : head } })
    .catch((e) => { throw e.code === 'HIRE_ID_USED' ? new HireError('HIRE_ANSWER_WAITS') : e; });
  return { isWordless: false, ...is };
}

const amountOf = (sats) => hireAmount(`${sats / 100_000_000n}.${String(sats % 100_000_000n).padStart(8, '0')}`);

/** What was paid in a hire by what its buyer signed and agreed to later, in the smallest units. `isSure`: Junction41 says the same. */
function paidFor({ seller, job, line }) {
  const hire = hireOf(seller, job.jobHash);
  const all = [line.amount, ...(hire ? seller.paidBeside(hire) : [])].reduce((sum, a) => sum + satsOf(a), 0n);
  // Junction41 adds each extension to a float: 1.2000000000000002 is 1.2. No satoshi is lost by rounding it to the nearest.
  const shown = Math.round(Number(job.amount ?? NaN) * 1e8);
  return { all, isSure: Number.isSafeInteger(shown) && BigInt(shown) === all };
}
/** What the signed answer needs beside its numbers. Nothing is promised back from an amount that isn't sure. */
function signedWith({ seller, job, action }) {
  if (job.signedSteps !== true) return {};
  const line = lineOf(job);
  if (!line) throw new HireError('HIRE_ORDER_VIEW', { field: 'the line' });
  const { all, isSure } = paidFor({ seller, job, line });
  if (action === 'refund' && !isSure) throw new HireError('HIRE_REFUND_DIFFERS');
  return { isSigned: true, paid: amountOf(all), currency: line.currency };
}
const lineOf = (job) => { try { return jobRef(job.hire.text) === job.jobHash ? parseHireLine(job.hire.text) : null; } catch { return null; } }; // not the line of this hire

/** What goes back for a hire that was given up, for the owner to approve: { amount, currency, to }. `to` is null where Junction41 says something else than the buyer signed. */
function paidForFailed({ seller, job }) {
  const line = lineOf(job);
  const { all = null, isSure = false } = line ? paidFor({ seller, job, line }) : {};
  const isIts = isSure && job.buyerVerusId === line.from && line.to === seller.me.iAddress && sameCurrency(job.currency, line.currency);
  return { amount: all === null ? job.amount : amountOf(all), currency: line?.currency ?? job.currency, who: line?.from ?? null, to: isIts ? line.from : null };
}

/**
 * What the buyer gets back for an answered dispute: { isSure, code, amount, percent, to }. Not sure: a person has to look, and nothing
 * is paid by itself. An order whose signed line isn't there any more, or that another computer answered, isn't sure either. For data that was found wrong and
 * for which the right data didn't come, all of it is owed, whatever was answered before.
 */
function refundOwed({ seller, job, dispute }) {
  const said = isDefaultedSale(job) ? { action: 'refund', refundPercent: 100 } : seller.book.answer(job.jobHash);
  const line = lineOf(job);
  const percent = Number(dispute?.refund_percent ?? dispute?.refundPercent);
  if (!line || said?.action !== 'refund' || said.refundPercent !== percent || job.buyerVerusId !== line.from || line.to !== seller.me.iAddress || !sameCurrency(job.currency, line.currency)) {
    return { isSure: false, code: 'HIRE_REFUND_DIFFERS', amount: null, percent: said?.refundPercent ?? null, to: line?.from ?? null };
  }
  const { all, isSure } = paidFor({ seller, job, line });
  if (!isSure) return { isSure: false, code: 'HIRE_REFUND_DIFFERS', amount: null, percent, to: line.from };
  return { isSure: true, code: null, amount: amountOf((all * BigInt(percent) + 50n) / 100n), percent, to: line.from };
}

/** A line of the refund queue (dispute-sweep.js: buildDisputeRefundEntry), held against what is owed. What isn't sure is for a person. */
function refundEntry(entry, { isSure, code, amount, percent, to }) {
  if (!isSure) return { ...entry, status: 'needs_review', reason: `SEALED HIRE: ${sentenceOf({ code })}` };
  return { ...entry, refundAmount: Number(amount), refundPercent: percent, buyerAddress: to, orphan: { ...entry.orphan, buyerPayAddress: to } };
}

module.exports = { refundEntry, answerDispute, paidForFailed, refundOwed };
