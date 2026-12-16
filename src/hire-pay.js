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

module.exports = { planHirePayment, buyerOwnsJob, sellerOwnsJob, jobAlreadyPaid, dualPayTxids, sendOutcome };
