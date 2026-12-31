'use strict';
/**
 * One paid hire ends in one of two ways: a worker goes on with it, or the buyer is refunded.
 * Never both (review of 2.38.0, I2).
 *
 * A kill of the dispatcher used to do both: crash recovery queued a refund, and the next poll
 * started the hire again. The owner's rule is that live hires go on, after a kill as after a stop.
 * So the refund queue decides, in one locked update of pending-refunds.json (cli.js
 * claimHireForWorker): a refund that a crash filed and nobody has approved is taken out in the same
 * write that lets the hire have a new worker; one that is approved, being sent, reported or paid
 * keeps the hire from being started. `refunds approve` writes its approval under the same lock.
 */
const { isLabour } = require('./labour');
const { classifyCrashOrphan } = require('./refund.js');
const { pauseMinutes } = require('./reactivation-queue');
const { isPayBack } = require('./warnings');
const { isSettledOnJ41 } = require('./stranded-refunds');

/** Filed because no worker could be kept running for the hire: it waits for the seller, not for a new worker. */
function isAbandoned(entry) {
  return !!entry && (entry.abandoned === true || /^crash-recovery: paid job abandoned/.test(String(entry.reason || '')));
}

/** A refund that a crash filed, not one of a dispute, a stranded payment or a hire that was over (warnings.js). */
function isCrashRefund(entry) {
  return !!entry && !entry.disputeId && entry.kind !== 'stranded' && !isPayBack(entry);
}

/**
 * May this hire have a new worker, seen from its refund entry (or none)?
 * { ok: true, withdraw } or { ok: false, why }.
 */
function judgeEntry(entry) {
  if (!entry || !isCrashRefund(entry)) return { ok: true, withdraw: false };
  if (entry.refundTxid) return { ok: false, why: `its refund was sent (${entry.refundTxid})` };
  if (entry.status === 'rejected') return { ok: true, withdraw: false }; // the seller keeps the money, so the hire goes on
  if (!['pending_approval', 'needs_review', 'owner_pays'].includes(entry.status)) return { ok: false, why: `its refund is ${entry.status || 'in an unknown state'}` };
  if (isAbandoned(entry)) return { ok: false, why: 'no worker could be kept running for it, and its refund waits for the seller' };
  return { ok: true, withdraw: true };
}

/** The seller says again that the money goes back: does this entry make room for that? Not one that was sent, was approved, or isn't about this hire alone. */
const isReopened = (entry) => isCrashRefund(entry) && !entry.refundTxid && !isSettledOnJ41(entry) && ['rejected', 'pending_approval', 'needs_review', 'owner_pays'].includes(entry.status);

/** The refund entry of a hire that cannot go on here, or null when nothing on file says what to pay back. */
function refundForHire({ job, agentId, payee = {}, refundPercent, why, abandoned = false }) {
  const j = job || {};
  const decision = classifyCrashOrphan({
    orphan: {
      jobAmount: payee.jobAmount || Number(j.amount) || 0,
      buyerPayAddress: payee.buyerPayAddress || j.buyerPayAddress || (j.buyer && j.buyer.payAddress) || null,
      buyerVerusId: payee.buyerVerusId || j.buyerVerusId || (j.buyer && j.buyer.verusId) || null,
      currency: payee.currency || j.currency || null,
      agentInfoId: agentId || null,
    },
    currentJob: null, fetchFailed: true, refundPercent,
  });
  if (decision.action !== 'refund') return null;
  const record = decision.record;
  record.reason = `crash-recovery: ${why}${record.status === 'needs_review' ? ' — no pay address, needs_review, not sent' : ''}`;
  if (abandoned) record.abandoned = true;
  return record;
}

/** What a refund of this hire would need, kept beside it in the queue. */
function payeeOf(row) {
  const r = row || {};
  return { jobAmount: r.jobAmount || null, buyerPayAddress: r.buyerPayAddress || null, buyerVerusId: r.buyerVerusId || null, currency: r.currency || null };
}

/** The queue entry of a hire whose dispatcher was killed: the same as after a stop (set-aside.js). */
function crashedHireEntry({ jobId, orphan, job, lookBackFrom, now }) {
  return {
    job: job || {
      id: jobId, status: 'in_progress', amount: orphan.jobAmount, buyerPayAddress: orphan.buyerPayAddress,
      buyerVerusId: orphan.buyerVerusId, currency: orphan.currency,
    },
    agentId: orphan.agentInfoId || orphan.agentId, pausedAt: now, pauseTtlMin: pauseMinutes(job), readyToRespawn: true,
    setAside: true, setAsideAt: Math.min(Number(lookBackFrom) || now, now), startedAt: orphan.startedAt || now,
    payee: payeeOf(orphan), killed: true,
  };
}

module.exports = { isLabour, isAbandoned, judgeEntry, isReopened, refundForHire, payeeOf, crashedHireEntry };
