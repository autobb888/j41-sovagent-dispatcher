'use strict';
/**
 * Dispute refunds this dispatcher SENT whose transaction J41 has not recorded yet.
 *
 * J41 records a refund only once it is in a block (at least 1 confirmation, its
 * amount's tier above that). The dispatcher submits the txid straight after the
 * send, so the first answer is normally REFUND_UNCONFIRMED. Before this file the
 * txid was submitted once and never again: recording then hung on J41's payment
 * watcher alone, which records nothing when the payment also fits another leg or
 * while its scanner is behind — and the dispute resolver then defaulted the
 * sovagent for a refund it had paid (owner-decisions round, final review A, I-1).
 *
 * So: the txid is queued here BEFORE the first submit, and the dispute sweep
 * submits it again every tick until J41 answers that the refund is recorded
 * (200, or ALREADY_SUBMITTED). Nothing here ever sends money; the send is gated
 * by the paid key and the in-flight marker as before.
 */
const fs = require('fs');
const path = require('path');

const TXID_RE = /^[0-9a-f]{64}$/i;
/** After this long without J41 seeing the transaction, say so loudly (once). It keeps being submitted. */
const STALE_DISPUTE_REPORT_MS = 2 * 60 * 60 * 1000;

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** The queue, keyed by job id. Throws when the file is there and cannot be read (it records money already sent). */
function loadDisputeReports(file) {
  if (!fs.existsSync(file)) return {};
  let cur;
  try {
    cur = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`unreadable dispute-refund-reports file ${file} (${e.message}) — fix or restore it; it records refunds already sent`);
  }
  if (!cur || typeof cur !== 'object' || Array.isArray(cur)) {
    throw new Error(`unreadable dispute-refund-reports file ${file} (not an object) — fix or restore it; it records refunds already sent`);
  }
  return cur;
}

function queueDisputeReport(file, jobId, report) {
  if (!jobId || typeof jobId !== 'string') throw new Error('dispute refund report needs a job id');
  if (!report || !TXID_RE.test(String(report.txid || ''))) throw new Error('dispute refund report needs a txid');
  const all = loadDisputeReports(file);
  const prior = all[jobId];
  // The same txid queued again keeps its first date (the age of the wait).
  const queuedAt = prior && prior.txid === report.txid && prior.queuedAt ? prior.queuedAt : (report.queuedAt || new Date().toISOString());
  all[jobId] = { txid: String(report.txid).toLowerCase(), agentInfoId: report.agentInfoId || null, queuedAt };
  writeJsonAtomic(file, all);
}

/** Patch a queued report, or (patch null) remove it. */
function settleDisputeReport(file, jobId, patch) {
  const all = loadDisputeReports(file);
  if (!all[jobId]) return;
  if (patch) all[jobId] = { ...all[jobId], ...patch };
  else delete all[jobId];
  writeJsonAtomic(file, all);
}

function reportAgeMs(report, now = Date.now()) {
  const at = Date.parse(report && report.queuedAt);
  return Number.isFinite(at) ? Math.max(0, now - at) : 0;
}

/**
 * How J41 answered a submitted dispute refund txid:
 *   { done: true }                         recorded (200), or J41 already holds a refund transaction (ALREADY_SUBMITTED)
 *   { done: false, closed: true }          no refund is pending on the job any more (NO_REFUND_PENDING): J41's watcher
 *                                          recorded it and the job is resolved, or the dispute ended another way.
 *                                          Nothing is left to submit to.
 *   { done: false, retry: true }           not yet: unconfirmed, not seen by J41's node, J41 busy or unreachable
 *   { done: false, retry: false }          refused for good: the owner must look
 */
function classifyDisputeRefundAnswer(err) {
  if (!err) return { done: true, code: 'OK', message: 'recorded' };
  const status = err.statusCode;
  const code = String(err.code || 'ERROR');
  const message = String(err.message || err);
  if (code === 'ALREADY_SUBMITTED') return { done: true, code, message };
  if (code === 'NO_REFUND_PENDING') return { done: false, closed: true, retry: false, code, message };
  const waiting = ['REFUND_UNCONFIRMED', 'TX_NOT_FOUND', 'TX_VERIFICATION_FAILED', 'RETRY'].includes(code);
  // A 401/403 is an expired session unless it is one of J41's own refusals of the transaction or the caller.
  const sessionTrouble = status === 401 || (status === 403 && !['REFUND_NOT_SELLER_FUNDED', 'NOT_SELLER'].includes(code));
  const definite = !waiting && !sessionTrouble && typeof status === 'number' && status >= 400 && status < 500
    && status !== 408 && status !== 429;
  return { done: false, retry: !definite, code, message };
}

async function submitDisputeRefund(client, jobId, txid) {
  try {
    await client.submitRefundTxid(jobId, txid);
    return classifyDisputeRefundAnswer(null);
  } catch (e) {
    return classifyDisputeRefundAnswer(e || new Error('unknown error'));
  }
}

module.exports = {
  STALE_DISPUTE_REPORT_MS,
  loadDisputeReports, queueDisputeReport, settleDisputeReport, reportAgeMs,
  classifyDisputeRefundAnswer, submitDisputeRefund,
};
