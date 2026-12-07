'use strict';
// Item 18 (Task 5b): a buyer's job payment (hire --pay, pay, scripts/pay-jobs.js), from the
// broadcast to the platform's record of it.
//
// What used to go wrong: the platform record (recordPaymentCombined) was tried once, so a lost
// answer left a paid job looking unpaid and the next `pay` paid it AGAIN; the spend ledger line was
// written only after that record, so a failed record also left the spend out of the ledger; and a
// send that threw was taken as "nothing left", although the broadcast may have landed.
//
// Now: the record is retried with the SAME txid and confirmed with getJob, and `pay` for a job
// whose payment is on file resubmits that txid instead of paying again.
//
// Fix round 1:
//  - I5: an intent is written to the unrecorded-payments store BEFORE the send, exclusively per
//    job (src/unrecorded-payments.js). A kill during the send leaves it, so a rerun refuses; two
//    concurrent payments for one job make one send. The intent gets the txid once the send returns.
//  - I4: a local write that fails after the send (the store, wallet-pending, the spend ledger) does
//    not skip the rest: the platform record is still attempted (it is the durable dedup), the txid
//    is always reported, and the result is a failure (PAY_LOCAL_WRITE_FAILED).
//  - I3: "record it once it confirms" (money-outcome.confirmLaterError) keeps the entry and says so.

const { isTxid, sendFailure, submitSameTxid } = require('./money-outcome');
const { payKey, ownerRunning, FILENAME } = require('./unrecorded-payments');
const { jobAlreadyPaid } = require('./hire-pay');

function paymentTxidOf(job) {
  const t = job && job.payment && job.payment.txid;
  return typeof t === 'string' ? t.toLowerCase() : null;
}

/** The txids the platform already holds for this job's payment (payment and platform fee), lowercase. */
function platformPaymentTxids(job) {
  const p = (job && job.payment) || {};
  return [p.txid, p.platformFeeTxid].filter((t) => typeof t === 'string' && t).map((t) => t.toLowerCase());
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

/** Why a record failed, and what to do, in words. */
function recordFailureText(rec) {
  const why = (rec.error && rec.error.message) || String(rec.error);
  if (rec.later) return `the platform records it once it confirms (${why})`;
  return `the platform has not recorded it (${why})`;
}

/**
 * A payment for this job is on file (`entry`, from the store): the refusal that says what it is.
 *  - with a txid: PAY_UNRECORDED (resubmit that txid; `pay` does)
 *  - no txid, its sender still running: PAY_IN_PROGRESS
 *  - no txid, its sender gone: PAY_AMBIGUOUS (it may have left; check the wallet)
 */
function onFileRefusal(entry, { ambiguousHint = '', resubmitHint = '' } = {}) {
  if (entry && isTxid(entry.txid)) {
    return {
      ok: false, code: 'PAY_UNRECORDED', txid: entry.txid, retryable: true,
      message: `Payment ${entry.txid} for this job is on file and not recorded by the platform yet. Not paying again${resubmitHint ? `: ${resubmitHint}` : '.'}`,
    };
  }
  if (ownerRunning(entry)) {
    const pid = String(entry.owner).split(':')[0];
    return {
      ok: false, code: 'PAY_IN_PROGRESS', txid: null, retryable: true,
      message: `Another payment for this job is being sent right now (process ${pid}). Not paying again.`,
    };
  }
  return {
    ok: false, code: 'PAY_AMBIGUOUS', txid: null,
    message: `A payment for this job may already have been broadcast, and its txid is not known. Not paying again: check the buyer wallet for it.${ambiguousHint ? ` ${ambiguousHint}` : ''}`,
  };
}

/**
 * Fix round 2, I6 (iii): read job `jobId` again right before a send. Returns { ok: true }, or the
 * refusal: PAY_ALREADY_PAID / PAY_ALREADY_SUBMITTED (with the txid the platform holds), or
 * PAY_RECHECK_FAILED when the job cannot be read (fail closed: nothing is sent unread).
 */
async function recheckJobUnpaid(client, jobId) {
  let job;
  try {
    if (!client || typeof client.getJob !== 'function') throw new Error('this client cannot read the job');
    job = await client.getJob(jobId);
    if (!job || typeof job !== 'object') throw new Error('the platform returned no job');
  } catch (e) {
    return {
      ok: false, code: 'PAY_RECHECK_FAILED', txid: null, retryable: true,
      message: `Nothing was sent: job ${jobId} could not be read again right before the send (${(e && e.message) || String(e)}). Refusing to pay a job whose payment state is unknown (fail closed); run this again.`,
    };
  }
  const held = platformPaymentTxids(job);
  if (held.length) {
    return {
      ok: false, code: 'PAY_ALREADY_SUBMITTED', txid: held[0],
      message: `Nothing was sent: the platform now has payment ${held[0]} for this job (another run paid it meanwhile). Not paying again.`,
    };
  }
  if (jobAlreadyPaid(job)) {
    return { ok: false, code: 'PAY_ALREADY_PAID', txid: null, message: 'Nothing was sent: the job is already paid (another run paid it meanwhile). Not paying again.' };
  }
  return { ok: true };
}

/**
 * Send `outputs` and record them as job `jobId`'s payment.
 *  - store: the unrecorded-payments store (src/unrecorded-payments.js). Required: the intent is
 *    written there before the send.
 *  - replace: the store entry `--force` replaces (one with no txid whose sender is gone), or null
 *  - send(outputs) → txid
 *  - savePending(stamp) | null: the wallet-pending stamp
 *  - recordSpend(line) | null: the spend ledger (recordSendOutcome), written right after the send
 *  - onRecorded() | null: called once the platform has recorded the txid
 *  - ambiguousHint / resubmitHint: what to tell the user (commands differ per caller)
 * Returns
 *  { ok: true, txid, ambiguous }                                   recorded
 *  { ok: false, code: 'PAY_PENDING', broadcast: false, message }    the store cannot be used: nothing sent
 *  { ok: false, code: 'PAY_UNRECORDED'|'PAY_IN_PROGRESS'|'PAY_AMBIGUOUS', ... }  a payment is on file: nothing sent
 *  { ok: false, code: 'PAY_ALREADY_SUBMITTED'|'PAY_ALREADY_PAID'|'PAY_RECHECK_FAILED', broadcast: false }
 *                                    the job, read again after the claim, is paid or unreadable: nothing sent
 *  { ok: false, code: 'PAY_FAILED', broadcast: false, message }     nothing left (a pre-broadcast failure)
 *  { ok: false, code: 'PAY_AMBIGUOUS', txid: null, message }        may have left, txid unknown
 *  { ok: false, code: 'PAY_RECORD_FAILED', txid, message, retryable, later } left; not recorded yet
 *  { ok: false, code: 'PAY_LOCAL_WRITE_FAILED', txid, recorded, message } left; a local record of it failed
 */
async function payJobAndRecord({
  client, jobId, outputs, amount, toAddress, send, store, replace = null, savePending = null,
  recordSpend = null, onRecorded = null, kind = 'hire-pay', now = Date.now, attempts, delayMs, sleep,
  ambiguousHint = '', resubmitHint = '', payAgainHint = null, sdkFlagged,
} = {}) {
  if (!store || typeof store.begin !== 'function') {
    return { ok: false, code: 'PAY_PENDING', broadcast: false, message: 'Nothing was sent: no store for the payment intent (a payment is never sent without one).' };
  }
  const key = payKey(jobId);
  let claim;
  try {
    claim = store.begin(key, { kind, amount, jobId, at: now() }, replace);
  } catch (e) {
    return {
      ok: false, code: 'PAY_PENDING', broadcast: false,
      message: `Nothing was sent: ${FILENAME} cannot be used (${e.message}). Refusing to pay (fail closed): it may name a payment for this job.`,
    };
  }
  if (!claim.ok) return onFileRefusal(claim.current, { ambiguousHint, resubmitHint });

  // Fix round 2, I6 (iii): the caller's checks read the job before its prompt (and its --wait). A
  // run that waited there while another paid, recorded and dropped its entry would pay again. The
  // job is read again here, after the claim and before the send: a payment records on the platform
  // before its entry is dropped, so a claim made after the drop always sees that record.
  const recheck = await recheckJobUnpaid(client, jobId);
  if (!recheck.ok) {
    // Only this run's own intent is taken back; an entry `--force` replaced goes back on file.
    let kept = '';
    try { store.cas(key, claim.entry, replace); } catch (e) { kept = ` (its intent stays in ${FILENAME}: ${e.message})`; }
    return { ...recheck, broadcast: false, message: `${recheck.message}${kept}` };
  }

  let txid = null;
  let ambiguous = false;
  let sendError = null;
  try {
    txid = await send(outputs);
  } catch (e) {
    const f = sendFailure(e, sdkFlagged === undefined ? {} : { flagged: sdkFlagged });
    if (!f.ambiguous) {
      // Nothing left: the intent goes, or every later payment of this job is refused.
      let kept = '';
      try { store.drop(key); } catch (de) { kept = ` (its intent stays in ${FILENAME}: ${de.message}; once you have checked the wallet, run with --force)`; }
      return { ok: false, code: 'PAY_FAILED', broadcast: false, message: `${(e && e.message) || String(e)}${kept}` };
    }
    ambiguous = true;
    txid = f.txid;
    sendError = (e && e.message) || String(e);
  }
  // Today's SDK hands back JSON.stringify(body) for a 2xx without a txid: not a txid.
  if (!ambiguous && !isTxid(txid)) { ambiguous = true; txid = null; }

  // Each local write is attempted whatever happens to the others (I4).
  const writeErrors = [];
  const amb = ambiguous ? { ambiguous: true } : {};
  try {
    store.update(key, { txid, inflight: false, sentAt: now(), ...amb });
  } catch (e) {
    writeErrors.push(`${FILENAME} could not be updated (${e.message}); its entry still blocks a second payment`);
  }
  if (typeof savePending === 'function') {
    try { savePending({ txid, at: now(), kind, amount, jobId, ...amb }); } catch (e) { writeErrors.push(`wallet-pending.json could not be written (${e.message})`); }
  }
  if (typeof recordSpend === 'function') {
    try { recordSpend({ kind: 'payment', jobId, toAddress, amount, txid }); } catch (e) { writeErrors.push(`the spend ledger could not be written (${e.message})`); }
  }
  const writeNote = writeErrors.length ? ` Also: ${writeErrors.join('; ')}.` : '';

  if (!txid) {
    return {
      ok: false,
      code: 'PAY_AMBIGUOUS',
      txid: null,
      message: `The payment may have been broadcast${sendError ? ` (${sendError})` : ''}, and its txid is not known. Do NOT pay again: check the buyer wallet for it.${ambiguousHint ? ` ${ambiguousHint}` : ''}${writeNote}`,
    };
  }
  const rec = await recordPayment({ client, jobId, txid, attempts, delayMs, sleep });
  if (rec.ok) {
    try { store.drop(key); } catch { /* a leftover entry with a txid only makes `pay` resubmit it */ }
    if (typeof onRecorded === 'function') onRecorded({ txid });
  }
  if (writeErrors.length) {
    return {
      ok: false,
      code: 'PAY_LOCAL_WRITE_FAILED',
      txid,
      ambiguous,
      recorded: !!rec.ok,
      retryable: false,
      message: `Payment ${txid} was broadcast${rec.ok ? ' and the platform has recorded it' : `, and ${recordFailureText(rec)}`}, but ${writeErrors.join('; ')}. Do NOT pay again. Keep this txid.`,
    };
  }
  if (!rec.ok) {
    const hint = resubmitHint || payAgainHint;
    return {
      ok: false,
      code: 'PAY_RECORD_FAILED',
      txid,
      ambiguous,
      retryable: rec.retryable,
      ...(rec.later ? { later: true } : {}),
      message: `Payment ${txid} was broadcast, and ${recordFailureText(rec)}. Do NOT pay again${hint ? `: ${hint}` : '.'}`,
    };
  }
  return { ok: true, txid, ambiguous };
}

module.exports = {
  payJobAndRecord, recordPayment, pendingPaymentFor, paymentTxidOf, platformPaymentTxids, onFileRefusal,
  recordFailureText, recheckJobUnpaid,
};
