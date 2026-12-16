'use strict';

const { SWEEP_PENDING_BACKSTOP_MS } = require('./fee-tank');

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
    const tx = String(pending.txid);
    return {
      ok: false,
      code: 'PAY_PENDING',
      reason: `Previous spend ${tx} still in flight. Wait for wallet show to drop the spent UTXO, then retry.`,
    };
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

/** Statuses in which a job takes no new payment: the backend's NOT_PAYABLE_JOB_STATUSES, and the two in which money is on its way back. */
const NOT_PAYABLE = new Set(['cancelled', 'completed', 'resolved', 'resolved_rejected', 'defaulted', 'attach_failed', 'refunded', 'disputed']);

/** A hire that failed for one of these may be paid once more (the backend's payments/retry.ts). */
const RETRY_REASONS = new Set(['PAYMENT_DOUBLE_SPENT', 'PAYMENT_EXPIRED']);

const feeAlreadyPaid = (what) => ({ code: 'PAY_FEE_ALREADY_PAID', message: `The platform fee of this ${what} is already paid, and this command would pay it again. Pay the seller on the website.` });

/** Why this job takes no new payment of seller and fee, as { code, message }; null when it does. */
function whyNotPayable(job) {
  const status = String(job.status || '');
  const p = job.payment || {};
  if (NOT_PAYABLE.has(status)) return { code: 'PAY_NOT_PAYABLE', message: `Job status ${status} is not payable.` };
  if (status === 'failed' && (p.retryUsed || !RETRY_REASONS.has(job.failureReason))) return { code: 'PAY_NOT_PAYABLE', message: 'This job has failed and takes no payment any more.' };
  if (p.platformFeeTxid && !p.txid) return feeAlreadyPaid('job');
  return null;
}

/** The last look before the money goes: the transaction Junction41 has for the job by now, or null. Throws when the job takes no payment any more. */
async function paidByNow(client, jobId) {
  const job = await client.getJob(jobId);
  if (job.payment && job.payment.txid) return job.payment.txid;
  const no = whyNotPayable(job);
  if (no) throw new Error(`${no.code}: ${no.message}`);
  return null;
}

const HEX64 = /^[0-9a-f]{64}$/;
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

module.exports = { planHirePayment, buyerOwnsJob, sellerOwnsJob, jobAlreadyPaid, whyNotPayable, feeAlreadyPaid, paidByNow, dualPayTxids, sendOutcome };
