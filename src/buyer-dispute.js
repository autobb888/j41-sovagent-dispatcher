'use strict';
/**
 * Buyer cancel / dispute / rework-accept. Seller respond-dispute and the
 * refunds queue stay the money path after a refund action.
 *
 * What is signed is SDK buildDisputeMessage (J41-DISPUTE|), by the buyer's `key`; unsigned
 * REST is not a skip.
 */
const { buyerOwnsJob, isoOr, paymentsWaiting, unplacedOf, unplacedWords } = require('./hire-pay');
const { untrusted } = require('./untrusted');
const { isSealedSale } = require('./job-payment');
const { isLate, promisedIn, promisedLine, promisedOf } = require('./promised-work');
const { reviewUntil } = require('./review-window');
const { ofJob, readersOf } = require('./who-can-read');

/** What Junction41 says of the key of a sale. Nothing is filed then, and the same command can be run again. */
const KEY_REFUSALS = ['SALE_KEY_NEEDED', 'SALE_KEY_DOES_NOT_FIT', 'SALE_KEY_NOT_EXPECTED', 'SALE_CHECK_UNAVAILABLE'];

function fail(code, message, extra = {}) {
  return { ok: false, code, message, ...extra };
}

function resolveFn(injected, loader) {
  if (typeof injected === 'function') return injected;
  return loader();
}

function loadBuildDisputeMessage() {
  const { buildDisputeMessage } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
  return buildDisputeMessage;
}

function loadBuildReworkAcceptMessage() {
  const { buildReworkAcceptMessage } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
  return buildReworkAcceptMessage;
}

/** `key` is what signs: null if this buyer has none, undefined where nothing is signed. */
async function loadOwnedJob({ client, keys, key, jobId, missingCode, missingMessage }) {
  if (!client || typeof client.getJob !== 'function') {
    return fail('JOB_CLIENT_MISSING', 'Authenticated client is required.');
  }
  if (!keys || key === null) {
    return fail('BUYER_NOT_REGISTERED', 'Buyer WIF is required.');
  }
  let job;
  try {
    job = await client.getJob(jobId);
  } catch (e) {
    return fail(missingCode, e.message || String(e));
  }
  if (!job || !job.id) {
    return fail(missingCode, missingMessage || `Job ${jobId} not found.`);
  }
  if (!buyerOwnsJob(keys, job)) {
    return fail('PAY_NOT_BUYER', 'This identity is not the buyer on that job.', { jobId: job.id });
  }
  return { ok: true, job };
}

async function cancelBuyerJob({ client, keys, jobId } = {}) {
  const loaded = await loadOwnedJob({
    client,
    keys,
    jobId,
    missingCode: 'CANCEL_NOT_FOUND',
    missingMessage: `Job ${jobId} not found.`,
  });
  if (!loaded.ok) return loaded;
  const { job } = loaded;
  if (String(job.status) !== 'requested') {
    return fail('CANCEL_NOT_REQUESTED', `Job status is ${job.status}, not requested.`, {
      jobId: job.id,
      status: job.status,
    });
  }
  if (typeof client.cancelJob !== 'function') {
    return fail('CANCEL_FAILED', 'Client cannot cancelJob.');
  }
  let cancelled;
  try {
    cancelled = await client.cancelJob(job.id);
  } catch (e) {
    return fail('CANCEL_FAILED', e.message || String(e), { jobId: job.id });
  }
  return {
    ok: true,
    jobId: job.id,
    status: (cancelled && cancelled.status) || 'cancelled',
    job: cancelled,
  };
}

async function disputeBuyerJob({
  client,
  keys,
  key = null,
  jobId,
  reason,
  buildDisputeMessage: buildFn,
  now,
  saleKey,
} = {}) {
  const text = reason == null ? '' : String(reason);
  if (!text.trim()) {
    return fail('DISPUTE_NO_REASON', '--reason is required.');
  }
  const loaded = await loadOwnedJob({
    client,
    keys,
    key,
    jobId,
    missingCode: 'DISPUTE_NOT_FOUND',
    missingMessage: `Job ${jobId} not found.`,
  });
  if (!loaded.ok) return loaded;
  const { job } = loaded;
  if (!job.jobHash) {
    return fail('DISPUTE_NO_HASH', 'Job is missing jobHash — cannot sign dispute.', { jobId: job.id });
  }
  if (typeof client.disputeJob !== 'function') {
    return fail('DISPUTE_FAILED', 'Client cannot disputeJob.');
  }

  const timestamp = Number.isFinite(Number(now)) ? Number(now) : Math.floor(Date.now() / 1000);
  const build = resolveFn(buildFn, loadBuildDisputeMessage);
  const payload = build(job.jobHash, text, timestamp);
  if (typeof payload !== 'string' || !payload.startsWith('J41-DISPUTE|')) {
    return fail('DISPUTE_UNSIGNED', 'Refusing to send a dispute that is not J41-DISPUTE|.');
  }

  let signature;
  try {
    signature = await key.signMessage(payload);
  } catch (e) {
    return fail('DISPUTE_FAILED', e.message || String(e), { jobId: job.id });
  }
  if (typeof signature !== 'string' || !signature) {
    return fail('DISPUTE_UNSIGNED', 'Refusing to send an unsigned dispute.', { jobId: job.id });
  }

  let disputed;
  try {
    disputed = await client.disputeJob(job.id, text, signature, timestamp, ...(saleKey === undefined ? [] : [{ saleKey }]));
  } catch (e) {
    // Whoever answers may repeat what they were sent, and the key opens the data.
    const message = saleKey === undefined ? e.message || String(e) : (e.message || String(e)).replaceAll(saleKey, '...');
    if (KEY_REFUSALS.includes(e.code)) return fail(e.code, message, { jobId: job.id, ...(e.code === 'SALE_CHECK_UNAVAILABLE' && { retryable: true }) });
    const { disputeFrom } = e.code === 'INVALID_STATUS' ? await promisedOf(client, job) : {};
    return fail('DISPUTE_FAILED', disputeFrom === undefined || isLate(disputeFrom) ? message : `${message} ${promisedLine(disputeFrom)}`, { jobId: job.id });
  }
  return {
    ok: true,
    jobId: job.id,
    status: (disputed && disputed.status) || 'disputed',
    job: disputed,
    timestamp,
  };
}

/** What says that the offer is another one than the buyer agreed to. Nothing was signed, or it wasn't taken. */
const REWORK_CHANGED = ['REWORK_COSTS_MORE', 'STEP_NOT_SIGNED', 'DISPUTE_CHANGED'];

/**
 * `maxCost`: what the buyer agreed to. In a hire with signed steps the yes names the seller's signed offer and its price, and `agent` signs it, unless
 * it costs more.
 */
async function acceptBuyerRework({
  client,
  agent,
  keys,
  key = null,
  jobId,
  maxCost,
  buildReworkAcceptMessage: buildFn,
  now,
} = {}) {
  const loaded = await loadOwnedJob({
    client,
    keys,
    key,
    jobId,
    missingCode: 'REWORK_NOT_FOUND',
    missingMessage: `Job ${jobId} not found.`,
  });
  if (!loaded.ok) return loaded;
  const { job } = loaded;
  if (!job.jobHash) {
    return fail('REWORK_NO_HASH', 'Job is missing jobHash — cannot sign rework acceptance.', { jobId: job.id });
  }
  if (job.signedSteps) {
    try {
      const result = await agent.acceptRework(job.id, { maxCost });
      return { ok: true, jobId: job.id, status: result?.status || 'rework', result };
    } catch (e) {
      return fail(REWORK_CHANGED.includes(e.code) ? e.code : 'REWORK_FAILED', e.message || String(e), { jobId: job.id });
    }
  }
  if (typeof client.acceptRework !== 'function') {
    return fail('REWORK_FAILED', 'Client cannot acceptRework.');
  }

  const timestamp = Number.isFinite(Number(now)) ? Number(now) : Math.floor(Date.now() / 1000);
  const build = resolveFn(buildFn, loadBuildReworkAcceptMessage);
  const payload = build({ jobHash: job.jobHash, timestamp });
  if (typeof payload !== 'string' || !payload.startsWith('J41-REWORK-ACCEPT|')) {
    return fail('REWORK_UNSIGNED', 'Refusing to send a rework-accept that is not J41-REWORK-ACCEPT|.');
  }

  let signature;
  try {
    signature = await key.signMessage(payload);
  } catch (e) {
    return fail('REWORK_FAILED', e.message || String(e), { jobId: job.id });
  }
  if (typeof signature !== 'string' || !signature) {
    return fail('REWORK_UNSIGNED', 'Refusing to send an unsigned rework-accept.', { jobId: job.id });
  }

  let result;
  try {
    result = await client.acceptRework(job.id, { timestamp, signature });
  } catch (e) {
    return fail('REWORK_FAILED', e.message || String(e), { jobId: job.id });
  }
  return {
    ok: true,
    jobId: job.id,
    status: (result && result.status) || 'rework',
    result,
    timestamp,
  };
}

/** The buyer's no to a rework that the seller offered. Nothing is signed: the dispute goes back to the seller, who answers it again. */
async function declineBuyerRework({ client, keys, jobId }) {
  const loaded = await loadOwnedJob({ client, keys, jobId, missingCode: 'REWORK_NOT_FOUND', missingMessage: `Job ${jobId} not found.` });
  if (!loaded.ok) return loaded;
  try {
    await client.declineRework(jobId);
  } catch (e) {
    return fail('REWORK_DECLINE_FAILED', e.message || String(e), { jobId });
  }
  return { ok: true, jobId, status: 'disputed' };
}

function pickDisputeAction(job, dispute) {
  if (dispute && dispute.response && dispute.response.action) return dispute.response.action;
  if (dispute && dispute.action) return dispute.action;
  if (job && job.dispute && job.dispute.action) return job.dispute.action;
  return null;
}

function pickRefundTxid(job, dispute) {
  const d = dispute || {};
  const j = job || {};
  const nested = d.response || {};
  const jobDisp = j.dispute || {};
  return d.refund_txid || d.refundTxid
    || nested.refund_txid || nested.refundTxid
    || j.refund_txid || j.refundTxid
    || jobDisp.refund_txid || jobDisp.refundTxid
    || null;
}

const listOf = (said) => (Array.isArray(said) ? said.filter(Boolean) : []);

/** What the buyer paid twice, with Junction41's own words of what becomes of it. */
const paidTwiceOf = (job) => listOf(job.payment?.paidTwice).map(({ txid, part, amount, status, refundTxid, message }) => ({ txid, part, amount, status, refundTxid, message }));

const minute = (iso) => `${iso.slice(0, 16).replace('T', ' ')} UTC`;
/** What a buyer reads of a payment that Junction41 can't place (unplacedOf). */
function unplacedLine(p, jobId) {
  const { txid, legs, reason, message } = p;
  if (reason === 'extra') return message ? `payment ${txid}: ${untrusted(message, 600)}` : `one more payment came (transaction ${txid}) that fits this hire, which is paid already. Once it is some blocks deep, what becomes of it is shown here.`;
  const what = legs.includes(`hire:${jobId}`) ? 'this one' : legs.some((leg) => String(leg).startsWith('react:')) ? 'going on with this one' : 'more time or work here';
  return `${message ? `payment ${txid}: ` : ''}${unplacedWords(p, what)}`;
}

/** What a buyer reads of payments that don't count yet or can't be placed, and of a hire that waits for one. */
function waitingLines({ jobId, waiting, unplaced, payBy, isPartPaid }, buyer) {
  const until = payBy && minute(payBy);
  const FOR = { hire: '', more: ' for more time or work', rework: ' for the rework', going_on: ' for going on with it' };
  const lines = waiting.map(({ txid, of, parts, confirmations, required }) => {
    const part = parts.length > 1 ? '' : parts[0] === 'fee' ? ' of Junction41\'s part' : ' of the seller\'s part';
    const needs = confirmations > 0 && required > confirmations ? `has ${confirmations} of the ${required} blocks that it needs` : 'waits for its block';
    return `payment${part}${FOR[of]}: seen (transaction ${txid}). It ${needs}, and counts by itself then. Don't pay again.`;
  });
  lines.push(...unplaced.map((p) => unplacedLine(p, jobId)));
  if (!until) return lines;
  if (waiting.some((p) => p.of === 'hire')) return [...lines, `This hire is kept until ${until}. If the payment isn't in a block by then, the hire ends, and what you paid is owed back to you.`];
  if (unplaced.some((p) => p.reason === 'ambiguous' && p.legs.includes(`hire:${jobId}`))) return [...lines, `This hire is kept for you until ${until}, and then it ends.`];
  return [...lines, `not paid${isPartPaid ? ' in full' : ''} yet. It is kept for you until ${until}, and then it ends. To pay it: j41-dispatcher pay ${buyer} ${jobId}`];
}

async function inspectBuyerJob({ client, keys, jobId } = {}) {
  const loaded = await loadOwnedJob({
    client,
    keys,
    jobId,
    missingCode: 'INSPECT_NOT_FOUND',
    missingMessage: `Job ${jobId} not found.`,
  });
  if (!loaded.ok) return loaded;
  const { job } = loaded;
  let dispute = null;
  if (typeof client.getDispute === 'function') {
    try { dispute = await client.getDispute(job.id); } catch { dispute = null; }
  }
  const endsAt = job.status === 'in_progress' ? Date.parse(job.session?.endsAt) : NaN;
  return {
    ok: true,
    jobId: job.id,
    status: job.status,
    endsAt: Number.isFinite(endsAt) ? new Date(endsAt).toISOString() : null, // the session runs until then
    reviewUntil: reviewUntil(job),
    ...promisedIn(job, dispute),
    isSale: isSealedSale(job),
    readers: readersOf(ofJob(job)),
    ...(job.runBy && { runBy: job.runBy }),
    disputeAction: pickDisputeAction(job, dispute),
    refundTxid: pickRefundTxid(job, dispute),
    paidTwice: paidTwiceOf(job),
    unplaced: unplacedOf(job),
    waiting: paymentsWaiting(job),
    isPartPaid: Boolean(job.payment?.txid || job.payment?.platformFeeTxid),
    payBy: isoOr(job.payment?.payBy), // until when it is kept for a buyer who hasn't paid
    dispute,
  };
}

module.exports = {
  cancelBuyerJob,
  disputeBuyerJob,
  REWORK_CHANGED,
  acceptBuyerRework,
  declineBuyerRework,
  inspectBuyerJob,
  unplacedLine,
  waitingLines,
};
