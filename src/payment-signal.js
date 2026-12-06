'use strict';
/**
 * Payment integrity 3.6: how the dispatcher reads the backend's payment signals.
 *
 * The backend watches every zero-conf payment. If it is not mined within 5 blocks it holds
 * the job (status 'paused', pauseReason 'PAYMENT_NOT_MINED') and emits job.payment.late.
 * When it mines the hold lifts (job.payment.mined). If it is double-spent or expires the job
 * goes to status 'failed' with failureReason PAYMENT_DOUBLE_SPENT or PAYMENT_EXPIRED
 * (job.payment.conflicted). The buyer may then re-pay once; a confirmed retry moves the job
 * failed -> accepted -> in_progress and job.started is emitted again.
 *
 * This module is the pure part: classifying a polled job, and the payment queue file that
 * holds failed jobs until the backend shows them live again. The queue is one file per
 * agent, next to that agent's deposit ledger (agents/<id>/deposits.json), so it survives a
 * restart.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');

const PAYMENT_HOLD_REASON = 'PAYMENT_NOT_MINED';
const PAYMENT_FAILURE_REASONS = Object.freeze(['PAYMENT_DOUBLE_SPENT', 'PAYMENT_EXPIRED']);
const LIVE_STATUSES = Object.freeze(['accepted', 'in_progress']);

function defaultAgentsDir() {
  return path.join(os.homedir(), '.j41', 'dispatcher', 'agents');
}

// Final review I1: rentals and datasets are delivered within the 5-block deadline, so the
// backend never holds them. The dispatcher holds them itself while the hire payment is
// late or missing (job.payment.watchState).
// WS5 fix round 4 (#1b): 'dead' too. The backend reports a hire leg whose payment died
// (conflicted / expired, no later payment of it mined) as watchState 'dead' and
// payment.hireDead — on EVERY status, because on a disputed, rework or completed job it does
// not clear payment.verified.
const UNPAID_WATCH_STATES = Object.freeze(['late', 'missing', 'dead']);
const DELIVERED_HOLD_KINDS = Object.freeze(['gpu-rental', 'dataset']);
// WS5 fix round 4 (#1c): a rental keeps running through a dispute and a rework, so its hire
// payment is watched there too, not only while 'delivered'.
const RENTAL_HIRE_HOLD_STATUSES = Object.freeze(['delivered', 'disputed', 'rework']);

/** The job's hire payment is late, missing or dead (not mined past its deadline, or never will be). */
function watchUnpaid(job) {
  return !!job && !!job.payment
    && (UNPAID_WATCH_STATES.includes(job.payment.watchState) || job.payment.hireDead === true);
}

/**
 * The poll equivalent of the webhooks. Reads status, pauseReason, failureReason and
 * payment.watchState / payment.hireDead. `opts.kind` is the dispatcher's own kind for the job
 * ('gpu-rental', 'dataset'); job.serviceType is the fallback.
 * @returns {'hold'|'failed'|'live'|'other'}
 */
function classifyJobPayment(job, opts = {}) {
  if (!job || typeof job !== 'object') return 'other';
  // Final review I4: a stale pauseReason on a job that left 'paused' (e.g. disputed) is not a hold.
  if (job.status === 'paused' && job.pauseReason === PAYMENT_HOLD_REASON) return 'hold';
  const kind = (opts && opts.kind) || job.serviceType;
  if (job.status === 'delivered' && DELIVERED_HOLD_KINDS.includes(kind) && watchUnpaid(job)) return 'hold';
  if (kind === 'gpu-rental' && RENTAL_HIRE_HOLD_STATUSES.includes(job.status) && watchUnpaid(job)) return 'hold';
  if (job.status === 'failed' && PAYMENT_FAILURE_REASONS.includes(job.failureReason)) return 'failed';
  if (LIVE_STATUSES.includes(job.status)) return 'live';
  return 'other';
}

function paymentQueuePath(agentId, agentsDir = defaultAgentsDir()) {
  return path.join(agentsDir, String(agentId), 'payment-queue.json');
}

// Only a missing file is empty. A corrupt file is moved aside (never overwritten) and
// reported loudly, so a job it held can be recovered by hand.
function readQueueFile(file) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return [];
    throw e;
  }
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) throw new Error('not an array');
    return parsed.filter((e) => e && typeof e.jobId === 'string');
  } catch (e) {
    const aside = `${file}.corrupt-${Date.now()}`;
    try { fs.renameSync(file, aside); } catch { /* reported below either way */ }
    console.error(`[Payment] PAYMENT QUEUE CORRUPT: ${file} (${e.message}) moved to ${aside}. Jobs it held are NOT queued; recover them from that file.`);
    return [];
  }
}

/** Load every agent's queue into one Map<jobId, entry>. */
function loadPaymentQueue(agents, agentsDir = defaultAgentsDir()) {
  const q = new Map();
  for (const a of agents || []) {
    if (!a || !a.id) continue;
    for (const e of readQueueFile(paymentQueuePath(a.id, agentsDir))) q.set(e.jobId, { ...e, agentId: a.id });
  }
  return q;
}

/** Write one agent's slice of the queue, atomically (tmp + rename). */
function savePaymentQueueFor(q, agentId, agentsDir = defaultAgentsDir()) {
  const file = paymentQueuePath(agentId, agentsDir);
  const entries = [...q.values()].filter((e) => e.agentId === agentId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(tmp, 'w', 0o600);
  try {
    fs.writeSync(fd, JSON.stringify(entries, null, 2));
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

function enqueuePaymentFailure(q, entry, agentsDir) {
  if (!entry || !entry.jobId || !entry.agentId) return false;
  q.set(entry.jobId, { queuedAt: Date.now(), ...entry });
  savePaymentQueueFor(q, entry.agentId, agentsDir);
  return true;
}

function dequeuePaymentFailure(q, jobId, agentsDir) {
  const e = q.get(jobId);
  if (!e) return null;
  q.delete(jobId);
  savePaymentQueueFor(q, e.agentId, agentsDir);
  return e;
}

module.exports = {
  PAYMENT_HOLD_REASON,
  PAYMENT_FAILURE_REASONS,
  LIVE_STATUSES,
  UNPAID_WATCH_STATES,
  DELIVERED_HOLD_KINDS,
  RENTAL_HIRE_HOLD_STATUSES,
  watchUnpaid,
  classifyJobPayment,
  paymentQueuePath,
  loadPaymentQueue,
  savePaymentQueueFor,
  enqueuePaymentFailure,
  dequeuePaymentFailure,
};
