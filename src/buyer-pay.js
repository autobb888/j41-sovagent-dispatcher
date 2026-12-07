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

const {
  isTxid, sendFailure, submitSameTxid, refusedForGood, sessionRefusal, definiteRefusal,
} = require('./money-outcome');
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

// Fix round 2, N1 (c): an entry whose txid the platform refused (a non-retryable answer). The txid
// is kept: it may be money that left. A refused entry blocks a new payment like any other entry;
// a rerun resubmits its txid (never a new payment); only an explicit `--clear-refused` removes it.
// Fix round 3: the clear asks at a terminal (it takes no --yes or --json).
const REFUSED = 'refused';
const DEFAULT_CLEAR_HINT = 'j41-dispatcher pay <buyer> <job-id> --clear-refused';

// Fix round 3, N-R2-1: job statuses in which the platform records no payment (backend
// src/payments/payable-status.ts NOT_PAYABLE_JOB_STATUSES). 'failed' is not here: a double-spent
// hire gets one re-payment there, so a failed job may still record one.
const TERMINAL_JOB_STATUSES = new Set(['cancelled', 'completed', 'resolved', 'resolved_rejected', 'defaulted', 'attach_failed']);
// Fix round 3 (minor): what the re-read before a send refuses to pay: the terminal statuses, and
// those `pay` itself refuses before its prompt (cancelled, failed, refunded, disputed).
const NOT_PAYABLE_NOW = new Set([...TERMINAL_JOB_STATUSES, 'failed', 'refunded', 'disputed']);

/** The rows of a GET /v1/jobs/:id/extensions answer (an array or { data: [...] }), or null. */
function extensionRows(list) {
  if (Array.isArray(list)) return list;
  if (list && Array.isArray(list.data)) return list.data;
  return null;
}

function isRefused(entry) {
  return !!entry && entry.status === REFUSED && isTxid(entry.txid);
}

/** { code, reason } of a refused record, short, for the entry and the message. */
function refusalOf(rec) {
  const e = (rec && rec.error) || {};
  const s = e.statusCode != null ? e.statusCode : e.status;
  return {
    code: typeof e.code === 'string' && e.code ? e.code : `HTTP ${s == null ? '?' : s}`,
    reason: String(e.message || e).slice(0, 300),
  };
}

/**
 * N1 (c): the platform refused `txid` for good. The entry for `key` becomes `refused`, txid kept,
 * if it names that txid; with no entry, a refused entry is written from `base`. An entry naming
 * another txid (or none) is left alone. Returns true when the entry now says refused. Throws when
 * the store cannot be used.
 */
function markRefused(store, key, txid, rec, base = {}, now = Date.now) {
  const t = String(txid).toLowerCase();
  const { code, reason } = refusalOf(rec);
  const mark = { inflight: false, status: REFUSED, refusedAt: now(), refusedCode: code, refusedReason: reason };
  for (let i = 0; i < 3; i++) {
    const cur = store.get(key);
    let next;
    if (cur && isTxid(cur.txid) && cur.txid.toLowerCase() === t) next = { ...cur, ...mark };
    else if (!cur) next = { at: now(), ...base, txid: t, ...mark };
    else return false;
    if (store.cas(key, cur, next).ok) return true;
  }
  return false;
}

/** The words for a refused txid: what it means, and the clear command. */
function refusedText(txid, { code, reason }, clearHint = DEFAULT_CLEAR_HINT, what = 'Payment') {
  return `${what} ${txid} was refused by the platform (${code}${reason && reason !== code ? `: ${reason}` : ''}). `
    + 'It stays on file as refused, so no new payment is sent for it by itself; a rerun resubmits this same txid. '
    + `If the platform will never record it, check the wallet, then clear it with \`${clearHint}\` at a terminal (only then can a later run pay again).`;
}

/**
 * Fix round 3, N-R2-1: could the platform still record a txid for this payment or extension? Reads
 * the platform. Returns
 *  { open: true, reason }   it could: the job awaits its payment with no txid recorded, or the
 *                           extension is pending, or approved and not paid yet
 *  { open: false, reason }  it cannot: a payment txid is recorded (this one or another), the job is
 *                           finished, or the extension is paid, retired, rejected or gone
 *  { open: null, reason }   it could not be read (callers fail closed)
 */
async function platformCouldRecord({ client, kind, jobId, extensionId = null, legs = null }) {
  if (kind === 'extension') {
    // Final review I7: a rework payment may pay one leg (the other already recorded). `legs` names
    // the legs this txid pays ('agent', 'fee', or { agent, fee }); only those count as held.
    const legList = Array.isArray(legs) ? legs
      : (legs && typeof legs === 'object' ? ['agent', 'fee'].filter((l) => legs[l]) : null);
    let rows;
    try {
      if (!client || typeof client.getExtensions !== 'function') throw new Error('this client cannot read extensions');
      rows = extensionRows(await client.getExtensions(jobId));
      if (!rows) throw new Error('the platform returned no extension list');
    } catch (e) {
      return { open: null, reason: `the extensions of job ${jobId} could not be read (${(e && e.message) || String(e)})` };
    }
    if (!extensionId) return { open: null, reason: 'the entry names no extension' };
    const ext = rows.find((x) => x && x.id === extensionId);
    if (!ext) return { open: false, reason: `extension ${extensionId} is not in the job's extension list` };
    const legTxids = legList && legList.length
      ? legList.map((l) => (l === 'agent' ? ext.agentTxid : ext.feeTxid))
      : [ext.agentTxid, ext.feeTxid];
    const held = legTxids.find((t) => typeof t === 'string' && t);
    if (held || ext.status === 'paid') return { open: false, reason: `extension ${extensionId} is already paid${held ? ` (${held})` : ''}` };
    if (ext.status === 'pending') {
      return { open: true, reason: `extension ${extensionId} is still pending: the platform records its payment once the seller approves it` };
    }
    if (ext.status === 'approved') {
      return { open: true, reason: `extension ${extensionId} is approved and not paid yet: the platform records its payment once the job can take it` };
    }
    return { open: false, reason: `extension ${extensionId} is ${ext.status}` };
  }
  let job;
  try {
    if (!client || typeof client.getJob !== 'function') throw new Error('this client cannot read the job');
    job = await client.getJob(jobId);
    if (!job || typeof job !== 'object') throw new Error('the platform returned no job');
  } catch (e) {
    return { open: null, reason: `job ${jobId} could not be read (${(e && e.message) || String(e)})` };
  }
  const held = platformPaymentTxids(job);
  if (held.length) return { open: false, reason: `the platform holds payment ${held[0]} for job ${jobId}` };
  const status = String(job.status || '');
  if (TERMINAL_JOB_STATUSES.has(status)) return { open: false, reason: `job ${jobId} is ${status}` };
  return { open: true, reason: `job ${jobId} still awaits its payment (status ${status || 'unknown'}) and the platform holds no txid for it` };
}

/**
 * Fix round 3, N-R2-1: a record that failed. Is it a refusal for good (mark the entry refused), or a
 * "not yet" (keep the entry as it is; a rerun resubmits the same txid)?
 *  - not a refusal at all (retryable, later, no platform answer): { refused: false, notYet: false }
 *  - a 401 / non-SENDER_MISMATCH 403 (the session): not yet
 *  - a definite answer about the txid (money-outcome DEFINITE_REFUSAL_CODES): refused
 *  - any other 4xx (the status races, and unknown codes): refused only when the platform, read
 *    again, cannot record the txid; not yet when it could, or cannot be read (fail closed: a
 *    refused entry can be cleared, and a clear is what let a second payment go out)
 */
async function judgeRefusal({ client, kind = 'payment', jobId, extensionId = null, rec, legs = null }) {
  if (sessionRefusal(rec)) {
    return { refused: false, notYet: true, reason: 'the platform did not accept this session (a 401 or 403 about the caller, not the transaction)' };
  }
  if (!refusedForGood(rec)) return { refused: false, notYet: false, reason: '' };
  if (definiteRefusal(rec.error && rec.error.code)) return { refused: true, notYet: false, reason: '' };
  const st = await platformCouldRecord({ client, kind, jobId, extensionId, legs });
  if (st.open === false) return { refused: true, notYet: false, reason: st.reason };
  if (st.open === true) return { refused: false, notYet: true, reason: st.reason };
  return { refused: false, notYet: true, reason: `${st.reason}, so it is kept and resubmitted, never marked refused` };
}

/** The words for a "not yet" record answer (fix round 3, N-R2-1). */
function notYetText(txid, rec, reason, what = 'Payment') {
  const e = (rec && rec.error) || {};
  const answer = `${e.code || `HTTP ${e.statusCode != null ? e.statusCode : '?'}`}${e.message && e.message !== e.code ? `: ${e.message}` : ''}`;
  return `${what} ${txid} is not recorded by the platform yet (${answer}): ${reason}. Do NOT pay again: it stays on file, and a rerun resubmits this same txid.`;
}

/**
 * N1 (c): the `--clear-refused` step, shared by `pay`, `extend` and scripts/pay-jobs.js. Removes the
 * entry for `key` only if it is refused, and only exactly the entry read. Sends nothing.
 * Fix round 3, N-R2-1: it first reads the platform again, and refuses while the platform could still
 * record the txid (a pending extension, a job awaiting payment), unless the refusal is a definite
 * answer about the transaction itself. Then `confirm(entry)` must resolve true (the caller asks at a
 * terminal; minor: no --yes). Returns { ok: true, cleared: txid, refusedCode, message } or
 * { ok: false, code, message, txid }: NOT_REFUSED, CLEAR_UNCHECKED (the platform cannot be read),
 * CLEAR_STILL_OPEN, CLEAR_NOT_CONFIRMED, CLEAR_CHANGED, PAY_PENDING (the store cannot be used).
 */
async function clearRefused({ store, key, client, kind = 'payment', jobId = key, what = 'payment', confirm = null, payAgain = '' } = {}) {
  let entry;
  try { entry = store.get(key); } catch (e) {
    return { ok: false, code: 'PAY_PENDING', txid: null, message: `${FILENAME} cannot be read (${e.message}). Nothing was cleared.` };
  }
  if (!isRefused(entry)) {
    return {
      ok: false, code: 'NOT_REFUSED', txid: entry ? entry.txid || null : null,
      message: entry
        ? `The ${what} on file for job ${jobId} is not refused by the platform (txid ${entry.txid || 'not known'}). --clear-refused clears only a payment the platform refused. Nothing was cleared.`
        : `No ${what} of job ${jobId} is on file. Nothing was cleared.`,
    };
  }
  const why = `${entry.refusedCode || '?'}${entry.refusedReason && entry.refusedReason !== entry.refusedCode ? `: ${entry.refusedReason}` : ''}`;
  const st = await platformCouldRecord({ client, kind, jobId, extensionId: entry.extensionId || null, legs: entry.legs || null });
  if (st.open === null) {
    return { ok: false, code: 'CLEAR_UNCHECKED', txid: entry.txid, message: `Nothing was cleared: ${st.reason}, so it is not known whether the platform could still record ${entry.txid} (fail closed). Run this again.` };
  }
  if (st.open === true && !definiteRefusal(entry.refusedCode)) {
    return {
      ok: false, code: 'CLEAR_STILL_OPEN', txid: entry.txid,
      message: `Nothing was cleared: the platform could still record ${entry.txid} (${st.reason}). Its refusal (${why}) depends on that state, so a rerun resubmits this same txid; clearing it now could pay this ${what} twice.`,
    };
  }
  let confirmed = false;
  try { confirmed = typeof confirm === 'function' && (await confirm(entry, st)) === true; } catch { confirmed = false; }
  if (!confirmed) return { ok: false, code: 'CLEAR_NOT_CONFIRMED', txid: entry.txid, message: `Not confirmed. Nothing was cleared: ${entry.txid} stays on file.` };
  let r;
  try { r = store.cas(key, entry, null); } catch (e) {
    return { ok: false, code: 'PAY_PENDING', txid: entry.txid, message: `${FILENAME} cannot be written (${e.message}). Nothing was cleared.` };
  }
  if (!r.ok) return { ok: false, code: 'CLEAR_CHANGED', txid: entry.txid, message: `The ${what} on file for job ${jobId} changed meanwhile. Nothing was cleared; run this again.` };
  return {
    ok: true, cleared: entry.txid, refusedCode: entry.refusedCode || null,
    message: `Cleared the refused ${what} ${entry.txid} of job ${jobId} (${why}). A later run may pay again: re-pay interactively${payAgain ? ` (${payAgain})` : ''}, after checking the wallet.`,
  };
}

/**
 * N1 (a): is `txid` a transaction the chain knows (mempool or block)? A txid the user names is
 * checked before it is stored. Returns { ok: true }, or { ok: false, found: false } (the platform's
 * node does not have it) or { ok: false, found: null } (it could not be checked: fail closed),
 * each with a message saying nothing was stored.
 */
async function checkTxidOnChain(client, txid) {
  const t = String(txid).toLowerCase();
  let st;
  try {
    if (!client || typeof client.getTxStatus !== 'function') throw new Error('this client cannot read transaction status');
    st = await client.getTxStatus(t);
  } catch (e) {
    const s = Number(e && (e.statusCode != null ? e.statusCode : e.status));
    if (s === 404 || (e && e.code === 'TX_NOT_FOUND')) {
      return { ok: false, found: false, message: `Transaction ${t} is not on chain or in the mempool (the platform's node does not have it). Nothing was stored: check the txid for a typo; if you sent it just now, wait a minute and run this again.` };
    }
    return { ok: false, found: null, message: `Transaction ${t} could not be checked on chain (${(e && e.message) || String(e)}). Nothing was stored (a txid you name is kept only once the chain shows it); run this again.` };
  }
  if (!st || typeof st.txid !== 'string' || st.txid.toLowerCase() !== t) {
    return { ok: false, found: null, message: `The chain status returned for ${t} does not name that transaction. Nothing was stored; run this again.` };
  }
  return { ok: true };
}

/**
 * A payment for this job is on file (`entry`, from the store): the refusal that says what it is.
 *  - with a txid: PAY_UNRECORDED (resubmit that txid; `pay` does)
 *  - no txid, its sender still running: PAY_IN_PROGRESS
 *  - no txid, its sender gone: PAY_AMBIGUOUS (it may have left; check the wallet)
 */
function onFileRefusal(entry, { ambiguousHint = '', resubmitHint = '', clearHint = DEFAULT_CLEAR_HINT } = {}) {
  if (isRefused(entry)) {
    return {
      ok: false, code: 'PAY_REFUSED', txid: entry.txid, retryable: false, refused: true,
      message: `Not paying again: a payment of this job is on file. ${refusedText(entry.txid, { code: entry.refusedCode || '?', reason: entry.refusedReason || '' }, clearHint)}`,
    };
  }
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
  // Fix round 3 (minor): a job cancelled or finished while this run waited takes no payment.
  const status = String(job.status || '');
  if (NOT_PAYABLE_NOW.has(status)) {
    return { ok: false, code: 'PAY_NOT_PAYABLE', txid: null, status, message: `Nothing was sent: job ${jobId} is ${status} now and takes no payment.` };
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
 *  { ok: false, code: 'PAY_REFUSED', txid, refused: true, message } left; the platform refused the txid
 *                                    (non-retryable): kept on file as refused, the message names clearHint
 *  { ok: false, code: 'PAY_LOCAL_WRITE_FAILED', txid, recorded, message } left; a local record of it failed
 */
async function payJobAndRecord({
  client, jobId, outputs, amount, toAddress, send, store, replace = null, savePending = null,
  recordSpend = null, onRecorded = null, kind = 'hire-pay', now = Date.now, attempts, delayMs, sleep,
  ambiguousHint = '', resubmitHint = '', payAgainHint = null, sdkFlagged, clearHint = DEFAULT_CLEAR_HINT,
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
  if (!claim.ok) return onFileRefusal(claim.current, { ambiguousHint, resubmitHint, clearHint });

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
  // Fix round 3, N-R2-1: refused only once the platform cannot record it (or a definite answer).
  const judged = rec.ok ? { refused: false, notYet: false } : await judgeRefusal({ client, kind: 'payment', jobId, rec });
  const refused = judged.refused;
  if (rec.ok) {
    try { store.drop(key); } catch { /* a leftover entry with a txid only makes `pay` resubmit it */ }
    if (typeof onRecorded === 'function') onRecorded({ txid });
  } else if (refused) {
    // N1 (c): kept as refused (txid kept), so the job is not wedged: `--clear-refused` exists for it.
    try {
      markRefused(store, key, txid, rec, { kind, amount, jobId }, now);
    } catch (e) {
      writeErrors.push(`${FILENAME} could not mark it refused (${e.message}); its entry still blocks a second payment`);
    }
  }
  if (writeErrors.length) {
    return {
      ok: false,
      code: 'PAY_LOCAL_WRITE_FAILED',
      txid,
      ambiguous,
      recorded: !!rec.ok,
      retryable: false,
      ...(refused ? { refused: true } : {}),
      message: `Payment ${txid} was broadcast${rec.ok ? ' and the platform has recorded it' : `, and ${recordFailureText(rec)}`}, but ${writeErrors.join('; ')}. Do NOT pay again. Keep this txid.${refused ? ` ${refusedText(txid, refusalOf(rec), clearHint)}` : ''}${judged.notYet ? ` ${notYetText(txid, rec, judged.reason)}` : ''}`,
    };
  }
  if (judged.notYet) {
    return {
      ok: false, code: 'PAY_RECORD_FAILED', txid, ambiguous, retryable: true, later: true, notYet: true,
      message: notYetText(txid, rec, judged.reason),
    };
  }
  if (refused) {
    return {
      ok: false, code: 'PAY_REFUSED', txid, ambiguous, retryable: false, refused: true,
      message: `Payment ${txid} was broadcast. ${refusedText(txid, refusalOf(rec), clearHint)}`,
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
  recordFailureText, recheckJobUnpaid, isRefused, markRefused, refusedText, refusalOf, checkTxidOnChain,
  clearRefused, platformCouldRecord, judgeRefusal, notYetText, extensionRows, REFUSED, DEFAULT_CLEAR_HINT,
  TERMINAL_JOB_STATUSES, NOT_PAYABLE_NOW,
};
