'use strict';
// Item 18 (Task 5b): a buyer's job payment (hire --pay, pay, scripts/pay-jobs.js), from the
// broadcast to the platform's record of it.
//
// What used to go wrong: the platform record (recordPaymentCombined) was tried once, so a lost
// answer left a paid job looking unpaid and the next `pay` paid it AGAIN; the spend ledger line was
// written only after that record, so a failed record also left the spend out of the ledger; and a
// send that threw was taken as "nothing left", although the broadcast may have landed.
//
// Now: the wallet-pending stamp (with the job id) and the ledger line are written as soon as the
// send returns, or throws in a way that means it may have gone out (money-outcome.sendFailure);
// the record is retried with the SAME txid and confirmed with getJob; and `pay` for a job whose
// stamp holds a txid resubmits that txid instead of paying again.

const { isTxid, sendFailure, submitSameTxid } = require('./money-outcome');

function paymentTxidOf(job) {
  const t = job && job.payment && job.payment.txid;
  return typeof t === 'string' ? t.toLowerCase() : null;
}

/** Record `txid` as job `jobId`'s payment: same-txid retries, each failure checked with getJob. */
function recordPayment({ client, jobId, txid, attempts, delayMs, sleep } = {}) {
  return submitSameTxid({
    submit: () => client.recordPaymentCombined(jobId, txid),
    confirm: typeof client.getJob === 'function'
      ? async () => paymentTxidOf(await client.getJob(jobId)) === String(txid).toLowerCase()
      : null,
    attempts, delayMs, sleep,
  });
}

/** The wallet-pending stamp of a payment for THIS job, if that is what the stamp is. */
function pendingPaymentFor(stamp, jobId) {
  if (!stamp || stamp.malformed || !jobId) return null;
  if (stamp.kind !== 'hire-pay' || stamp.jobId !== jobId) return null;
  return stamp;
}

/**
 * Send `outputs` and record them as job `jobId`'s payment.
 *  - send(outputs) → txid
 *  - savePending(stamp): the wallet-pending stamp, written before anything else is asked
 *  - recordSpend(line) | null: the spend ledger (recordSendOutcome), written right after the send
 *  - onRecorded() | null: called once the platform has recorded the txid
 * Returns
 *  { ok: true, txid, ambiguous }                              recorded
 *  { ok: false, code: 'PAY_FAILED', broadcast: false, message } nothing left (a pre-broadcast failure)
 *  { ok: false, code: 'PAY_AMBIGUOUS', txid: null, message }   may have left, txid unknown
 *  { ok: false, code: 'PAY_RECORD_FAILED', txid, message, retryable } left; the platform has not recorded it
 */
async function payJobAndRecord({
  client, jobId, outputs, amount, toAddress, send, savePending, recordSpend = null,
  onRecorded = null, kind = 'hire-pay', now = Date.now, attempts, delayMs, sleep, payAgainHint = null,
} = {}) {
  let txid = null;
  let ambiguous = false;
  let sendError = null;
  try {
    txid = await send(outputs);
  } catch (e) {
    const f = sendFailure(e);
    if (!f.ambiguous) return { ok: false, code: 'PAY_FAILED', broadcast: false, message: (e && e.message) || String(e) };
    ambiguous = true;
    txid = f.txid;
    sendError = (e && e.message) || String(e);
  }
  // Today's SDK hands back JSON.stringify(body) for a 2xx without a txid: not a txid.
  if (!ambiguous && !isTxid(txid)) { ambiguous = true; txid = null; }
  savePending({ txid, at: now(), kind, amount, jobId, ...(ambiguous ? { ambiguous: true } : {}) });
  if (typeof recordSpend === 'function') {
    recordSpend({ kind: 'payment', jobId, toAddress, amount, txid });
  }
  if (!txid) {
    return {
      ok: false,
      code: 'PAY_AMBIGUOUS',
      txid: null,
      message: `The payment may have been broadcast${sendError ? ` (${sendError})` : ''}, and its txid is not known. Do NOT pay again: check the buyer wallet for it. A payment for this job is refused until it shows, or you are sure it did not leave (then --force).`,
    };
  }
  const rec = await recordPayment({ client, jobId, txid, attempts, delayMs, sleep });
  if (!rec.ok) {
    const why = (rec.error && rec.error.message) || String(rec.error);
    return {
      ok: false,
      code: 'PAY_RECORD_FAILED',
      txid,
      ambiguous,
      retryable: rec.retryable,
      message: `Payment ${txid} was broadcast but the platform has not recorded it (${why}). Do NOT pay again${payAgainHint ? `: ${payAgainHint}` : '.'}`,
    };
  }
  if (typeof onRecorded === 'function') onRecorded({ txid });
  return { ok: true, txid, ambiguous };
}

module.exports = { payJobAndRecord, recordPayment, pendingPaymentFor, paymentTxidOf };
