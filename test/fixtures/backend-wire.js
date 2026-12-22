'use strict';
/**
 * Task 4b: what the J41 backend really sends the dispatcher, ported from the backend code
 * (wt-j41-pi, branch feat/payment-integrity) so a dispatcher guard is tested against the real
 * shape and not against a fake that happens to agree with it.
 *
 *  - formatJob()       src/api/routes/jobs.ts formatJob (the GET /v1/jobs/:id body's `data`)
 *  - hireWatchState()  src/payments/watch-view.ts (payment.watchState / payment.hireDead)
 *  - reworkInvoice     src/payments/rework-invoice.ts reworkInvoiceView + hasLateReworkLeg
 *  - extensionsAwait.  src/jobs/extension-awaiting.ts extensionsAwaitingView
 *  - sweep*()          src/worker/payment-watch-sweep.ts: the job-row change and the webhook a
 *                      dead / late / mined watch row produces, wrapped the way
 *                      src/notifications/webhook-engine.ts posts it ({ id, event, timestamp,
 *                      data, jobId })
 *
 * A "db" object stands for the jobs row (snake_case columns as the backend reads them).
 */
const crypto = require('crypto');

const PLATFORM_FEE_RATE = 0.05;
const PAYMENT_HOLD_REASON = 'PAYMENT_NOT_MINED';
const RETRY_REASONS = ['PAYMENT_DOUBLE_SPENT', 'PAYMENT_EXPIRED'];
const BUDGET_APPROVABLE_STATUSES = ['in_progress', 'paused', 'rework', 'delivered'];

// ── src/payments/watch-view.ts ──
const SEVERITY = ['pending', 'late', 'missing'];
const DEAD_STATES = ['conflicted', 'expired'];
const legsOf = (l) => (Array.isArray(l) ? l : typeof l === 'string' ? l.replace(/[{}]/g, '').split(',').filter(Boolean) : []);
function hireWatchState(rows) {
  let firstSeen = Infinity;
  let worst = -1;
  const mined = new Set();
  for (const r of rows) if (r.state === 'mined') for (const leg of legsOf(r.legs)) mined.add(leg);
  let hireDead = false;
  for (const r of rows) {
    if (SEVERITY.includes(r.state)) {
      firstSeen = Math.min(firstSeen, Number(r.first_seen_height));
      worst = Math.max(worst, SEVERITY.indexOf(r.state));
    } else if (DEAD_STATES.includes(r.state)) {
      const legs = legsOf(r.legs);
      if (legs.length === 0 ? !(mined.has('labour') && mined.has('fee')) : legs.some((leg) => !mined.has(leg))) hireDead = true;
    }
  }
  return {
    watchState: worst >= 0 ? SEVERITY[worst] : hireDead ? 'dead' : null,
    hireDead,
    firstSeenHeight: Number.isFinite(firstSeen) ? firstSeen : null,
  };
}

// ── src/payments/retry.ts / src/jobs/payment-settled.ts ──
const isRetryOpen = (db) => db.status === 'failed' && RETRY_REASONS.includes(db.failure_reason ?? '') && db.payment_retry_used !== true;
const jobFullyPaid = (db) => db.payment_verified === true && db.platform_fee_verified === true;
const retryAwaitingConfirmation = (db) => isRetryOpen(db) && !!db.payment_txid && !!db.platform_fee_txid;

// ── src/payments/rework-invoice.ts ──
function reworkInvoiceView(exts, feeRate, opts = {}) {
  const open = exts.find((e) => e.kind === 'rework' && (e.status === 'approved' || e.status === 'unpaid'));
  if (!open) return null;
  const amount = Number(open.amount);
  const legsRecorded = { agent: !!open.agent_txid, fee: !!open.fee_txid };
  return {
    extensionId: open.id,
    amount,
    fee: +(amount * feeRate).toFixed(8),
    status: open.status,
    legsRecorded,
    awaitingConfirmation: open.status === 'unpaid' || legsRecorded.agent || legsRecorded.fee,
    paymentLate: opts.paymentLate === true,
  };
}
function currentReworkCost(dispute) {
  if (!dispute || dispute.action !== 'rework' || dispute.rework_accepted !== true) return 0;
  const n = Number(dispute.rework_cost);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

// ── src/jobs/extension-awaiting.ts ──
function extensionsAwaitingView(rows, lateExtIds) {
  return rows
    .filter((r) => r.kind === 'extension' && ['approved', 'unpaid'].includes(r.status) && (!!r.agent_txid || !!r.fee_txid))
    .map((r) => ({
      extensionId: r.id,
      amount: Number(r.amount),
      status: r.status,
      legsRecorded: { agent: !!r.agent_txid, fee: !!r.fee_txid },
      legsVerified: { agent: r.agent_txid_verified === true, fee: r.fee_txid_verified === true },
      paymentLate: lateExtIds.has(r.id),
    }));
}

/**
 * The backend's state for one job. `watch` holds every payment_watch row of the job (scope
 * hire:/ext:/react:), `exts` every job_extensions row, `dispute` the disputes row.
 */
function backendState(over = {}) {
  const id = over.id || `job-${crypto.randomUUID()}`;
  return {
    id,
    db: {
      id,
      status: 'in_progress',
      amount: 5,
      currency: 'VRSCTEST',
      job_hash: 'h'.repeat(64),
      seller_verus_id: 'iSeller',
      buyer_verus_id: 'iBuyer',
      service_id: 'svc-1',
      payment_txid: 'a'.repeat(64),
      payment_verified: true,
      platform_fee_txid: 'b'.repeat(64),
      platform_fee_verified: true,
      payment_retry_used: false,
      pause_reason: null,
      paused_from_status: null,
      failure_reason: null,
      lease_hours: null,
      ...(over.db || {}),
    },
    serviceType: over.serviceType || 'agent',
    lifecycle: over.lifecycle || { reactivationFee: 0, idleTimeout: 10, pauseTTL: 60 },
    tip: over.tip ?? 1000,
    watch: over.watch || [],
    exts: over.exts || [],
    dispute: over.dispute || null,
  };
}

function newestFirst(rows) {
  return rows.map((e, i) => ({ e, i })).sort((a, b) => {
    const ta = Date.parse(a.e.created_at);
    const tb = Date.parse(b.e.created_at);
    if (Number.isFinite(ta) && Number.isFinite(tb) && ta !== tb) return tb - ta;
    return b.i - a.i;
  }).map((x) => x.e);
}
let createdSeq = 0;
/** A created_at later than every one handed out before (rows created by the fixture). */
function nextCreatedAt() {
  createdSeq++;
  return new Date(Date.parse('2026-12-01T00:00:00.000Z') + createdSeq * 1000).toISOString();
}

/** src/api/routes/jobs.ts formatJob — the keys the dispatcher reads, computed the same way. */
function formatJob(s) {
  const db = s.db;
  const hire = s.watch.filter((r) => r.scope === `hire:${db.id}`);
  const view = hire.length ? hireWatchState(hire) : { watchState: null, hireDead: false, firstSeenHeight: null };
  const lateScopes = new Set(s.watch.filter((r) => ['late', 'missing'].includes(r.state)).map((r) => r.scope));
  // buildJobReworkRowsQuery: kind 'rework', newest first (created_at::timestamptz desc). A row a
  // test pushed without created_at sorts by insertion (later = newer).
  const reworkRows = db.status === 'rework' || db.status === 'disputed' ? newestFirst(s.exts.filter((e) => e.kind === 'rework')) : [];
  let reworkInvoice = reworkRows.length ? reworkInvoiceView(reworkRows, PLATFORM_FEE_RATE) : null;
  if (reworkInvoice) reworkInvoice = { ...reworkInvoice, paymentLate: lateScopes.has(`ext:${reworkInvoice.extensionId}`) };
  const lateExt = new Set([...lateScopes].filter((x) => x.startsWith('ext:')).map((x) => x.slice(4)));
  return {
    id: db.id,
    jobHash: db.job_hash,
    reworkInvoice,
    reworkCost: db.status === 'rework' ? currentReworkCost(s.dispute) : null,
    extensionsAwaitingConfirmation: BUDGET_APPROVABLE_STATUSES.includes(String(db.status)) ? extensionsAwaitingView(s.exts, lateExt) : [],
    buyerVerusId: db.buyer_verus_id,
    sellerVerusId: db.seller_verus_id,
    serviceId: db.service_id,
    serviceType: s.serviceType,
    datasetTerms: null,
    description: 'd',
    amount: db.amount,
    currency: db.currency,
    deadline: null,
    status: db.status,
    sovguardEnabled: false,
    payment: {
      address: 'RSeller',
      txid: db.payment_txid,
      verified: jobFullyPaid(db),
      platformFeeTxid: db.platform_fee_txid,
      platformFeeVerified: !!db.platform_fee_verified,
      platformFeeAddress: 'RFee',
      paymentTag: null,
      kind: 'transparent',
      awaitingConfirmation: retryAwaitingConfirmation(db),
      firstSeenHeight: view.firstSeenHeight,
      tipHeight: view.firstSeenHeight != null ? s.tip : null,
      watchState: view.watchState,
      hireDead: view.hireDead,
      retryUsed: db.payment_retry_used === true,
      feeRate: PLATFORM_FEE_RATE,
      feeAmount: db.amount * PLATFORM_FEE_RATE,
    },
    signatures: { request: 's', acceptance: 's', delivery: null, completion: null },
    delivery: null,
    reviewWindowExpiresAt: null,
    resolutionWindow: null,
    leaseHours: db.lease_hours != null ? Number(db.lease_hours) : null,
    timestamps: {},
    seller: { lastSeenAt: null, workspaceCapable: false },
    bountyId: null,
    workerAttachedAt: null,
    workerAttachFailedAt: null,
    workerAttachFailedReason: null,
    pausedAt: null,
    pauseCount: 0,
    pauseReason: db.pause_reason ?? null,
    pausedFromStatus: db.paused_from_status ?? null,
    failureReason: db.failure_reason ?? null,
    lifecycle: s.lifecycle,
    pricing: null,
    minAcceptableAmount: null,
    dataTerms: null,
    tokenUsage: null,
  };
}

function wrap(type, s, data) {
  // src/notifications/webhook-engine.ts emitWebhookEvent body
  return { id: crypto.randomUUID(), event: type, timestamp: new Date().toISOString(), data, jobId: s.db.id };
}

/**
 * src/worker/payment-watch-sweep.ts, a hire / react watch row going dead (next = 'expired' or
 * 'conflicted'). Mutates the backend state like the sweep's transaction and returns the
 * webhooks it emits, in order.
 */
function sweepDeadHire(s, row, next) {
  const db = s.db;
  row.state = next;
  const reason = next === 'expired' ? 'PAYMENT_EXPIRED' : 'PAYMENT_DOUBLE_SPENT';
  const deadEvent = next === 'expired' ? 'job.payment.expired' : 'job.payment.conflicted';
  const base = { jobId: db.id, txid: row.txid, scope: row.scope, legs: row.legs };
  const out = [];
  if (row.scope.startsWith('hire:')) {
    const failable = ['accepted', 'in_progress', 'delivered', 'paused'];
    const deadRetry = isRetryOpen(db);
    const requested = db.status === 'requested';
    if (failable.includes(db.status) || deadRetry || requested) {
      if (!(deadRetry || requested)) {
        Object.assign(db, { status: 'failed', failure_reason: reason, pause_reason: null, paused_from_status: null });
      }
      if (row.legs.includes('labour') && db.payment_txid === row.txid) Object.assign(db, { payment_txid: null, payment_verified: false });
      if (row.legs.includes('fee') && db.platform_fee_txid === row.txid) Object.assign(db, { platform_fee_txid: null, platform_fee_verified: false });
    }
  } else if (row.scope.startsWith('react:')) {
    if (db.status === 'paused' && db.pause_reason === PAYMENT_HOLD_REASON) {
      Object.assign(db, { pause_reason: null, paused_from_status: null });
      out.push(wrap('job.paused', s, { ...base, pauseReason: reason }));
    } else if (db.status === 'in_progress') {
      db.status = 'paused';
      out.push(wrap('job.paused', s, { ...base, pauseReason: reason }));
    }
  }
  out.push(wrap(deadEvent, s, { ...base, state: next, reason }));
  return out;
}

/** The sweep, an extension (or rework invoice) watch row going dead. */
function sweepDeadExt(s, row, next) {
  const db = s.db;
  row.state = next;
  const reason = next === 'expired' ? 'PAYMENT_EXPIRED' : 'PAYMENT_DOUBLE_SPENT';
  const deadEvent = next === 'expired' ? 'job.payment.expired' : 'job.payment.conflicted';
  const extId = row.scope.slice('ext:'.length);
  const ext = s.exts.find((e) => e.id === extId);
  const amount = Number(ext.amount) || 0;
  const tokens = ext.granted_tokens ?? ext.estimated_tokens ?? null;
  let reversed = false;
  let closed = false;
  if (ext.status === 'paid') { ext.status = 'closed'; db.amount = Math.max(db.amount - amount, 0); closed = reversed = true; }
  else if (ext.status === 'unpaid' || ext.status === 'approved') { ext.status = 'closed'; closed = true; }
  const isRework = ext.kind === 'rework';
  // revertReworkToDisputeInTrx → resetReworkOfferInTrx(trx, jobId, 'rework'): only a 'rework'
  // job; the dispute must have action 'rework' (else ReworkRevertError, caught: the close stands,
  // no revert). The dispute goes back to its pre-offer state: action 'pending',
  // rework_accepted / rework_cost NULL.
  let reworkReverted = false;
  if (closed && isRework && db.status === 'rework' && s.dispute && s.dispute.action === 'rework') {
    Object.assign(s.dispute, { action: 'pending', rework_accepted: null, rework_cost: null });
    db.status = 'disputed';
    reworkReverted = true;
  }
  const out = [wrap(deadEvent, s, {
    jobId: db.id, txid: row.txid, scope: row.scope, legs: row.legs,
    state: next, reason, extensionId: extId, amount, reversed, grantedTokens: tokens,
    ...(isRework ? { kind: 'rework', reworkReverted } : {}),
  })];
  if (reworkReverted) out.push(wrap('job.disputed', s, { jobId: db.id, txid: row.txid, scope: row.scope, legs: row.legs, systemReason: 'REWORK_PAYMENT_DEAD', reason: 'The rework payment failed.' }));
  return out;
}

/**
 * `row` mines, then the sweep's level-triggered release (levelHoldPass, payment-release-pass):
 * a job paused PAYMENT_NOT_MINED is released only when NO hire/react row of it is late, missing,
 * or pending past DEADLINE_BLOCKS (5); releasePaymentHold needs paused_from_status. job.resumed
 * reason PAYMENT_MINED names the latest-mined leg (`row`). No release → no webhook.
 */
const DEADLINE_BLOCKS = 5;
function sweepRelease(s, row) {
  const db = s.db;
  if (row) row.state = 'mined';
  const legRows = s.watch.filter((r) => r.scope === `hire:${db.id}` || r.scope === `react:${db.id}`);
  const unpaid = legRows.some((r) => ['late', 'missing'].includes(r.state)
    || (r.state === 'pending' && Number(r.first_seen_height) + DEADLINE_BLOCKS < s.tip));
  if (!(db.status === 'paused' && db.pause_reason === PAYMENT_HOLD_REASON && db.paused_from_status != null) || unpaid) return [];
  Object.assign(db, { status: db.paused_from_status, pause_reason: null, paused_from_status: null });
  return [wrap('job.resumed', s, { jobId: db.id, reason: 'PAYMENT_MINED', txid: row.txid, scope: row.scope, legs: row.legs })];
}

/** A hire watch row (as payment_watch stores it). */
function hireRow(s, over = {}) {
  return { txid: s.db.payment_txid || 'c'.repeat(64), scope: `hire:${s.db.id}`, legs: ['labour', 'fee'], state: 'pending', first_seen_height: s.tip - 1, ...over };
}

module.exports = {
  backendState, formatJob, hireWatchState, sweepDeadHire, sweepDeadExt, sweepRelease, hireRow,
  reworkInvoiceView, extensionsAwaitingView, PAYMENT_HOLD_REASON,
};

/** GET /v1/jobs/:id/extensions `data` (jobs.ts), for the poll path. */
function extensionList(s) {
  return s.exts.map((e) => ({
    id: e.id, jobId: s.db.id, requester: e.requester_verus_id || 'iSeller', amount: e.amount, reason: e.reason || null,
    status: e.status, agentTxid: e.agent_txid || null, feeTxid: e.fee_txid || null,
    estimatedTokens: e.estimated_tokens ?? null, grantedTokens: e.granted_tokens ?? null,
    kind: e.kind ?? 'extension', createdAt: e.created_at || new Date().toISOString(),
  }));
}
module.exports.extensionList = extensionList;

/**
 * The sweep, a hire watch row falling late / missing (payment-watch-sweep.ts cls 'unpaid'):
 * accepted / in_progress jobs are held (status paused, PAYMENT_NOT_MINED, job.paused); every
 * status gets job.payment.late.
 */
function sweepLateHire(s, row, next = 'late') {
  const db = s.db;
  row.state = next;
  // A failed job's open-retry rows get no hold notice and no late/mined emits.
  if (db.status === 'failed' && isRetryOpen(db)) return [];
  const base = { jobId: db.id, txid: row.txid, scope: row.scope, legs: row.legs };
  const out = [];
  if (['accepted', 'in_progress'].includes(db.status)) {
    Object.assign(db, { paused_from_status: db.status, status: 'paused', pause_reason: PAYMENT_HOLD_REASON });
    out.push(wrap('job.paused', s, { ...base, pauseReason: PAYMENT_HOLD_REASON }));
  }
  out.push(wrap('job.payment.late', s, { ...base, state: next }));
  return out;
}
module.exports.sweepLateHire = sweepLateHire;

/**
 * The sweep, a hire / react row mining after it was late (payment-watch-sweep.ts cls 'lift'):
 * job.payment.mined `{...base}` only. The hold itself is released by levelHoldPass (sweepRelease)
 * once no hire/react row of the job is unpaid, so at this signal the job may still read held.
 */
function sweepMinedHire(s, row) {
  row.state = 'mined';
  if (s.db.status === 'failed' && isRetryOpen(s.db)) return [];
  return [wrap('job.payment.mined', s, { jobId: s.db.id, txid: row.txid, scope: row.scope, legs: row.legs })];
}
module.exports.sweepMinedHire = sweepMinedHire;

/**
 * POST /v1/jobs/:id/dispute/rework-accept (jobs.ts): disputed → rework, rework_accepted, and a
 * priced rework opens its invoice (an 'approved' kind 'rework' extension row). The route does
 * not look at the hire payment. Emits job.dispute.rework_accepted: `{jobId}` for a free rework,
 * `{jobId, awaitingPayment: true, extensionId, reworkCost}` for a priced one.
 */
function reworkAccept(s, { cost = 0, extensionId = `rw-${crypto.randomUUID()}` } = {}) {
  s.db.status = 'rework';
  s.dispute = { ...(s.dispute || {}), action: 'rework', rework_accepted: true, rework_cost: cost };
  if (cost > 0) {
    s.exts.push({ id: extensionId, kind: 'rework', status: 'approved', amount: cost, created_at: nextCreatedAt() });
    return [wrap('job.dispute.rework_accepted', s, { jobId: s.db.id, awaitingPayment: true, extensionId, reworkCost: cost })];
  }
  return [wrap('job.dispute.rework_accepted', s, { jobId: s.db.id })];
}

/** The rework invoice is paid and settles (extension-settle.ts): status paid, job.extension_paid kind 'rework'. */
function reworkPaid(s, extensionId) {
  const e = s.exts.find((x) => x.id === extensionId);
  Object.assign(e, { status: 'paid', agent_txid: e.agent_txid || 'f'.repeat(64), fee_txid: e.fee_txid || 'f'.repeat(64) });
  return [wrap('job.extension_paid', s, { jobId: s.db.id, extensionId, amount: e.amount, currency: s.db.currency, kind: 'rework' })];
}
module.exports.reworkAccept = reworkAccept;
module.exports.reworkPaid = reworkPaid;
module.exports.wrap = wrap;

/**
 * A confirmed retry on a failed (retry-open) hire: POST payment records the new txid on the dead
 * legs and verifies it; its watch row mines; retry.ts completeRetryInTrx reopens the job
 * (status 'accepted', failure_reason NULL, payment_retry_used true, worker_attached_at NULL).
 */
function retryReopen(s, txid = 'r'.repeat(64)) {
  const db = s.db;
  if (!isRetryOpen(db)) throw new Error('retryReopen: the retry is not open');
  Object.assign(db, { payment_txid: txid, payment_verified: true, platform_fee_txid: txid, platform_fee_verified: true });
  s.watch.push({ txid, scope: `hire:${db.id}`, legs: ['labour', 'fee'], state: 'mined', first_seen_height: s.tip - 1 });
  Object.assign(db, { status: 'accepted', failure_reason: null, payment_retry_used: true });
}
module.exports.retryReopen = retryReopen;
