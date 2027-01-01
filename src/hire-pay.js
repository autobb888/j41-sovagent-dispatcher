'use strict';

const { SWEEP_PENDING_BACKSTOP_MS } = require('./fee-tank');
const { isSealedSale, jobPaymentReady } = require('./job-payment');
const { untrusted } = require('./untrusted');

/** Of a hire that Junction41 can't read, to every other way of paying: its numbers are in what both sides signed. */
const PAY_SEALED = 'This is a sealed hire. It is paid with `j41-dispatcher pay <buyer> <job>`, which first checks what the seller signed. Nothing was paid.';
/** What every other way to pay says to an order of data. */
const PAY_SEPARATELY = 'This is an order of data. It is paid with `j41-dispatcher pay <buyer> <job>`, which first checks what the seller stored. Nothing was paid.';

function planHirePayment({ pending, now, force, backstopMs } = {}) {
  if (force) return { ok: true, code: null, reason: null };
  const ms = Number.isFinite(Number(backstopMs)) ? Number(backstopMs) : SWEEP_PENDING_BACKSTOP_MS;
  const t = typeof now === 'number' && Number.isFinite(now) ? now : Date.now();
  if (!pending) return { ok: true, code: null, reason: null };
  if (typeof pending.at !== 'number' || !Number.isFinite(pending.at) || typeof t !== 'number' || !Number.isFinite(t)) {
    return {
      ok: false,
      code: 'PAY_PENDING',
      reason: 'wallet-pending.json is unreadable — refusing another spend (fail closed)',
    };
  }
  if ((t - pending.at) < ms) {
    if (!pending.txid) {
      return {
        ok: false, code: 'PAY_PENDING',
        reason: `A payment${pending.what || pending.jobId ? ` for ${pending.what || `job ${pending.jobId}`}` : ''} was started and how it ended is not known. It may have gone out.`
          + (pending.finish ? ` Finish it first: ${pending.finish}` : ''),
      };
    }
    const why = `The payment before this one (transaction ${pending.txid}) has not arrived yet, and what it left in the wallet can't be spent before that.`;
    // `why`: for a program that goes on by itself.
    return { ok: false, code: 'PAY_PENDING', why, reason: `${why} Nothing was paid now. Try again in a few minutes.` };
  }
  return { ok: true, code: null, reason: null };
}

function partyOwns(keys, partyId) {
  if (!keys || !partyId) return false;
  const party = String(partyId).replace(/@$/, '').toLowerCase();
  const ids = [keys.identity, keys.iAddress]
    .filter(Boolean)
    .map((s) => String(s).replace(/@$/, '').toLowerCase());
  return ids.includes(party);
}

function buyerOwnsJob(keys, job) {
  if (!job) return false;
  return partyOwns(keys, job.buyerVerusId);
}

function sellerOwnsJob(keys, job) {
  if (!job) return false;
  return partyOwns(keys, job.sellerVerusId);
}

function jobAlreadyPaid(job) {
  if (!job) return false;
  const p = job.payment;
  if (p && p.verified === true) return true;
  if (p && (p.status === 'confirmed' || p.status === 'completed')) return true;
  return false;
}

/** Statuses in which a job takes no new payment: the ones in which Junction41 refuses it, and the two in which money is on its way back. */
const NOT_PAYABLE = new Set(['cancelled', 'completed', 'resolved', 'resolved_rejected', 'defaulted', 'attach_failed', 'refunded', 'disputed']);

/** A hire that failed for one of these may be paid once more. Junction41 allows it for these two, and no other. */
const RETRY_REASONS = new Set(['PAYMENT_DOUBLE_SPENT', 'PAYMENT_EXPIRED']);

const feeAlreadyPaid = (what) => ({ code: 'PAY_FEE_ALREADY_PAID', message: `The platform fee of this ${what} is already paid, and this command would pay it again. Pay the seller on the website.` });

/**
 * The same for an order of data. Its stage says it, and not its status: that is `cancelled` in the extra day, in which the
 * order can still be paid. Also `then`, what to do, and `isOver`. Nothing in here says whether something is owed: they may
 * have paid already.
 */
function whySaleNotPayable(sale, record) {
  const { declinedWords, minute } = require('./dataset-sale-buyer');
  const name = require('./data-purchase-files').nameOf(record);
  const over = (code, message, then) => ({ code, message, then, isOver: true });
  switch (sale.stage) {
    case 'sealed': case 'expired': case 'released': return null;
    case 'hired': return { code: 'PAY_NOT_SEALED', message: `The seller is still getting the ${name} ready, so there is nothing to pay yet.`, then: `The seller has until ${minute(sale.answerBy)} for that. Run this again when the ${name} is ready.` };
    case 'declined': return over('PAY_DECLINED', ...declinedWords(sale, record));
    case 'unanswered': return over('PAY_TOO_LATE', 'The seller didn\'t answer within 24 hours, so the order has ended.', 'Order again later, or look for another seller.');
    case 'closed': return over('PAY_TOO_LATE', sale.payBy ? 'This order wasn\'t paid in full in time, so it has ended.' : 'This order was cancelled.', `To get the ${name}, order it again.`);
    default: return { code: 'RESPONSE_INVALID', message: `This program doesn't know how this order stands (${String(sale.stage).slice(0, 40)}).`, then: 'Nothing was sent now. Update this program, or ask support.' };
  }
}

/** Why the seller said no to a hire, in Junction41's words, and what they wrote beside it. */
const declinedLine = ({ message, note }) => `${untrusted(message || 'The seller said no.', 300)}${note ? ` The seller's note: "${untrusted(note, 200)}"` : ''}`;

/** Why this job takes no new payment of seller and fee, as { code, message }; null when it does. `record`: what was ordered, where it is a sale of data and known. */
function whyNotPayable(job, record) {
  if (isSealedSale(job)) return whySaleNotPayable(job.sale, record);
  const status = String(job.status || '');
  const p = job.payment || {};
  if (job.declined) return { code: 'PAY_DECLINED', message: `${declinedLine(job.declined)}${p.txid ? ' You have paid for it, and the seller owes you that back.' : ''}` };
  if (NOT_PAYABLE.has(status)) return { code: 'PAY_NOT_PAYABLE', message: `Job status ${status} is not payable.` };
  if (status === 'failed' && (p.retryUsed || !RETRY_REASONS.has(job.failureReason))) return { code: 'PAY_NOT_PAYABLE', message: 'This job has failed and takes no payment any more.' };
  if (p.platformFeeTxid && !p.txid) return feeAlreadyPaid('job');
  return null;
}

/** The seller has taken this order, and nobody has paid it. None whose payment is under way, or that costs nothing. */
const waitsForPay = (job) => job?.status === 'accepted' && Number(job.amount) > 0 && !job.payment?.txid && !jobPaymentReady(job)
  && (isSealedSale(job) ? job.sale.stage === 'sealed' : whyNotPayable(job) === null);
/** Until when Junction41 keeps such an order, or null: it doesn't say so (one from before doesn't), or that is over. */
function payUntil(job, now = Date.now()) {
  const at = (isSealedSale(job) ? job.sale.payBy : job.payment?.payBy) ?? null;
  return Date.parse(at) > now ? at : null;
}

/** The last look before the money goes: the transaction Junction41 has for the job by now, or null. Throws when the job takes no payment any more. */
async function paidByNow(client, jobId) {
  const job = await client.getJob(jobId);
  if (isSealedSale(job)) throw new Error(`PAY_SEPARATELY: ${PAY_SEPARATELY}`);
  if (job.payment && job.payment.txid) return job.payment.txid;
  const no = whyNotPayable(job);
  if (no) throw new Error(`${no.code}: ${no.message}`);
  return null;
}

const HEX64 = /^[0-9a-f]{64}$/;
const isoOr = (time) => (Number.isNaN(Date.parse(time ?? '')) ? null : new Date(time).toISOString());
const listOf = (v) => (Array.isArray(v) ? v : []);
/**
 * Payments that Junction41 can't place, as this job has them. `ambiguous`: one that fits more than one thing that its buyer owes, and counts for none until Junction41's
 * part of one of them is there; `extra`: one more than is owed. `message`: Junction41's own sentence, and `until`: then it goes back. Both null where it says none.
 * `needsFee`: Junction41's part isn't there for what it fits here.
 */
function unplacedOf(job) {
  const hasFee = (leg) => listOf(job.paymentsSeen).some((p) => p?.leg === leg && p.side === 'fee') || (leg === `hire:${job.id}` && Boolean(job.payment?.platformFeeTxid));
  return listOf(job?.paymentAmbiguities).filter((p) => HEX64.test(String(p?.txid).toLowerCase())).map((p) => ({
    txid: p.txid.toLowerCase(), legs: listOf(p.legs), reason: p.reason === 'extra' ? 'extra' : 'ambiguous', message: typeof p.message === 'string' && p.message ? p.message : null, until: isoOr(p.until),
    needsFee: !listOf(p.legs).some(hasFee),
  }));
}
/** Is this one of paymentsSeen one that fits something else as well? Then it doesn't count by itself. */
const isUnplaced = (job, seen) => seen.side !== 'fee' && unplacedOf(job).some((p) => p.reason === 'ambiguous' && p.txid === String(seen.txid).toLowerCase() && p.legs.includes(seen.leg));
/** The same for a program. */
const unplacedShown = (list) => list.map(({ txid, reason, message, until }) => ({ txid, reason, message, until }));
/**
 * What its buyer reads of an ambiguous one. `what` it is for, if it is for this. No command: each of ours pays both parts at once, and reports a transaction that paid both.
 */
function unplacedWords({ txid, message, until, needsFee }, what, now = '') {
  return [message ? untrusted(message, 600) : `Your payment ${txid} fits more than one of your orders, so it counts for none yet.`, now,
    needsFee && `Don't pay the seller again. If it is for ${what}, pay Junction41's part of that on the website, and it counts.`,
    until && `If that isn't settled by ${until.slice(0, 16).replace('T', ' ')} UTC, it goes back to you.`].filter(Boolean).join(' ');
}

/**
 * A payment that Junction41 has seen on the chain for one part of a hire and that isn't on record yet: one from a phone or the website waits there for its block, and
 * counts then. `leg` as Junction41 names the part: hire:, ext: or react: with its id. `legs`: what is to be paid now. {txid, side}, the seller's first, or null.
 * With `unplaced` it may be the seller's part of this one, or of another: Junction41 names such a one among the seen ones too.
 */
function paymentSeen(job, leg, { agent = true, fee = true } = {}) {
  const unplaced = agent && unplacedOf(job).find((p) => p.reason === 'ambiguous' && p.legs.includes(leg));
  const seen = listOf(job?.paymentsSeen).filter((p) => p?.leg === leg && HEX64.test(String(p.txid).toLowerCase()) && !isUnplaced(job, p));
  return seen.find((p) => agent && p.side !== 'fee') ?? (unplaced ? { txid: unplaced.txid, side: 'labour', unplaced } : null) ?? seen.find((p) => fee && p.side === 'fee') ?? null;
}

const PAID_FOR = { hire: 'hire', ext: 'more', react: 'going_on' };
/**
 * The payments of a hire that don't count yet, for its buyer: seen by Junction41, or on record and not deep enough. A list of { txid, of, parts, confirmations,
 * required }: `of` is the hire, `more` time or work, a `rework` or `going_on` after a pause, `parts` whose part it pays, and the two numbers are null where Junction41 doesn't say them.
 */
function paymentsWaiting(job) {
  const { payment } = job;
  const all = new Map();
  const add = (txid, of, part, more) => {
    const id = String(txid).toLowerCase();
    if (!HEX64.test(id) || !of) return;
    const key = `${id} ${of}`;
    if (!all.has(key)) all.set(key, { txid: id, of, parts: [], ...more });
    const is = all.get(key);
    if (!is.parts.includes(part)) is.parts.push(part);
  };
  const numberOr = (n) => (Number.isInteger(n) && n >= 0 ? n : null);
  for (const p of listOf(job.paymentsSeen)) {
    const [kind, id] = String(p?.leg).split(':');
    if (p && !isUnplaced(job, p)) add(p.txid, kind === 'ext' && job.reworkInvoice?.extensionId === id ? 'rework' : PAID_FOR[kind], p.side === 'fee' ? 'fee' : 'seller', { confirmations: numberOr(p.confirmations), required: numberOr(p.required) });
  }
  const none = { confirmations: null, required: null };
  const { txid, platformFeeTxid: fee } = payment ?? {};
  if (job.status === 'accepted' && txid && fee && !jobAlreadyPaid(job)) { // whether the seller's part is deep enough isn't said by itself
    if (txid === fee || payment.platformFeeVerified) add(txid, 'hire', 'seller', none);
    if (!payment.platformFeeVerified) add(fee, 'hire', 'fee', none);
  }
  return [...all.values()];
}

/** What payJobOnce asks right before the money goes, for the hire itself. Junction41 is read once for both. */
function lastLook(client, jobId) {
  let job = null;
  return {
    askPlatform: () => paidByNow({ getJob: async (id) => { job = await client.getJob(id); return job; } }, jobId),
    seenNow: () => paymentSeen(job, `hire:${job?.id}`),
  };
}

/**
 * Review I1: what a wallet send left behind. A send that returned went out (its txid may be missing). The SDK marks a
 * throw whose broadcast outcome is unknown (broadcastAmbiguous, with the txid when it has one); any other throw came
 * before the broadcast. Returns null (not sent) or { txid } (may be live; txid null when not known).
 */
function sendOutcome(returned, err) {
  if (err) return err.broadcastAmbiguous === true ? { txid: HEX64.test(String(err.txid || '')) ? String(err.txid) : null } : null;
  return { txid: HEX64.test(String(returned || '')) ? String(returned) : null };
}

/**
 * sendMultiPayment is one combined tx. payExtension wants agent + fee txids;
 * when a fee output exists both share that txid (do not invent a second one).
 */
function dualPayTxids(outputs, txid) {
  const id = txid == null || txid === '' ? '' : String(txid);
  if (!id) return { agentTxid: undefined, feeTxid: undefined };
  if (Array.isArray(outputs) && outputs.length > 1) {
    return { agentTxid: id, feeTxid: id };
  }
  return { agentTxid: id, feeTxid: undefined };
}

module.exports = { isoOr, PAY_SEALED, PAY_SEPARATELY, planHirePayment, buyerOwnsJob, sellerOwnsJob, jobAlreadyPaid, whyNotPayable, waitsForPay, payUntil, declinedLine, feeAlreadyPaid, paidByNow, paymentSeen, paymentsWaiting, unplacedOf, unplacedShown, unplacedWords, lastLook, dualPayTxids, sendOutcome };
