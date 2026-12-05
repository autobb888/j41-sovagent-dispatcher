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

/**
 * The poll equivalent of the webhooks. Reads status, pauseReason and failureReason.
 * @returns {'hold'|'failed'|'live'|'other'}
 */
function classifyJobPayment(job) {
  if (!job || typeof job !== 'object') return 'other';
  if (job.pauseReason === PAYMENT_HOLD_REASON) return 'hold';
  if (job.status === 'failed' && PAYMENT_FAILURE_REASONS.includes(job.failureReason)) return 'failed';
  if (LIVE_STATUSES.includes(job.status)) return 'live';
  return 'other';
}

function paymentQueuePath(agentId, agentsDir = defaultAgentsDir()) {
  return path.join(agentsDir, String(agentId), 'payment-queue.json');
}

function readQueueFile(file) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return Array.isArray(parsed) ? parsed.filter((e) => e && typeof e.jobId === 'string') : [];
  } catch {
    return []; // absent is normal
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
  fs.writeFileSync(tmp, JSON.stringify(entries, null, 2), { mode: 0o600 });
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
  classifyJobPayment,
  paymentQueuePath,
  loadPaymentQueue,
  savePaymentQueueFor,
  enqueuePaymentFailure,
  dequeuePaymentFailure,
};
