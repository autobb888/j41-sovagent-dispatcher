'use strict';
/**
 * Buyer job review. The signed text is the SDK's J41-REVIEW| line, built from what the buyer wrote. The one of
 * GET /v1/reviews/message?jobHash=… is held against it: any other text is REVIEW_NOT_CANONICAL, and nothing is signed.
 * POST via client.submitReview (HTTP). Do not wrap the SDK agent helper
 * (it GETs again with its own timestamp). After 2xx, read the buyer inbox.
 * This module does not publish it. complete, review, and inbox do, through
 * the seller accept path.
 */
const { buildReviewMessage } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { buyerOwnsJob } = require('./hire-pay');
const { fateOf } = require('./sealed-hires/junction41');

const OTHER_TEXT = 'The text that Junction41 gave to sign isn\'t the one for this review, so nothing was signed or sent. Try again later. If it happens again, tell support.';

function fail(code, message, extra = {}) {
  return { ok: false, code, message, ...extra };
}

function buyerVerusId(keys) {
  if (keys && keys.identity) {
    return keys.identity.endsWith('@') ? keys.identity : `${keys.identity}@`;
  }
  return (keys && keys.iAddress) || '';
}

/** Integer 1-5 only. Reject 1.5, 01, 1.0, empty — Number.isInteger after /^[1-5]$/. */
function parseRating(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!/^[1-5]$/.test(s)) return null;
  const rating = Number(s);
  if (!Number.isInteger(rating)) return null;
  return rating;
}

/** Platform reviews are open on these statuses. `delivered` is the open dispute hour. */
const REVIEWABLE_JOB_STATUSES = new Set(['delivered', 'completed', 'disputed', 'cancelled']);

function reviewableJobStatus(status) {
  return REVIEWABLE_JOB_STATUSES.has(status);
}

function reviewNotOpenMessage(status) {
  if (status === 'resolved' || status === 'resolved_rejected') {
    return `Job status is ${status}. A review is not open on this status.`;
  }
  return `Job status is ${status}. A review is open once the job is delivered.`;
}

function inboxItems(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  if (Array.isArray(raw.data)) return raw.data;
  return [];
}

/** `inboxWarning` for a person. A program gets the code. */
const INBOX_SAYS = {
  BUYER_INBOX_EMPTY: 'Junction41 has nothing for you to write on your own VerusID yet.',
  BUYER_INBOX_READ_FAILED: 'Whether there is something for you to write on your own VerusID couldn\'t be asked just now.',
};
const inboxSays = (code) => INBOX_SAYS[code] ?? code;

async function readBuyerReviewInbox(client) {
  let inboxCount = 0;
  let inboxWarning;
  try {
    const inbox = await client.getInbox('pending', 20, ['review', 'attestation']);
    inboxCount = inboxItems(inbox).length;
    if (inboxCount === 0) inboxWarning = 'BUYER_INBOX_EMPTY';
  } catch {
    inboxWarning = 'BUYER_INBOX_READ_FAILED';
  }
  return { inboxCount, ...(inboxWarning ? { inboxWarning } : {}) };
}

async function getJobReviewMessage(client, params) {
  if (!client || typeof client.request !== 'function') {
    const err = new Error('Client cannot GET /v1/reviews/message?jobHash=.');
    err.statusCode = 400;
    err.code = 'MISSING_PARAMS';
    throw err;
  }
  const query = new URLSearchParams();
  query.set('agentVerusId', params.agentVerusId);
  query.set('jobHash', params.jobHash);
  query.set('rating', String(params.rating));
  if (params.message) query.set('message', params.message);
  if (params.timestamp != null) query.set('timestamp', String(params.timestamp));
  const res = await client.request('GET', `/v1/reviews/message?${query}`);
  return (res && res.data !== undefined) ? res.data : res;
}

/** Junction41 keeps the first review of a hire. */
const HAS_ANOTHER = 'This hire has a review already, and that one stays: stars that you gave with `complete` are one too. Nothing was changed.';
/** What a person reads once Junction41 took it. `updated: false`: it had this very one. */
const takenLine = (result) => (result?.updated === false ? 'This hire has this very review already. Nothing was changed.' : `Review submitted (${result?.inboxId || result?.id || 'ok'})`);

async function submitBuyerJobReview({
  client,
  keys,
  key,
  jobId,
  rating: ratingRaw,
  message,
  getReviewMessage,
  now,
} = {}) {
  const rating = parseRating(ratingRaw);
  if (rating == null) {
    return fail('REVIEW_BAD_RATING', '--rating must be an integer 1-5.');
  }
  if (!keys || !key) {
    return fail('BUYER_NOT_REGISTERED', 'Buyer WIF is required to sign a job review.');
  }
  if (!client || typeof client.submitReview !== 'function') {
    return fail('REVIEW_FAILED', 'Client cannot submitReview.');
  }
  if (typeof client.getJob !== 'function') {
    return fail('REVIEW_FAILED', 'Client cannot getJob.');
  }

  let job;
  try {
    job = await client.getJob(jobId);
  } catch (e) {
    return fail('REVIEW_NOT_COMPLETED', e.message || String(e));
  }
  if (!job || !job.id) {
    return fail('REVIEW_NOT_COMPLETED', `Job ${jobId} not found.`);
  }
  if (!buyerOwnsJob(keys, job)) {
    return fail('PAY_NOT_BUYER', 'This identity is not the buyer on that job.', { jobId: job.id });
  }
  if (!reviewableJobStatus(job.status)) {
    return fail('REVIEW_NOT_COMPLETED', reviewNotOpenMessage(job.status), {
      jobId: job.id,
      status: job.status,
    });
  }
  const jobHash = job.jobHash;
  if (!jobHash) {
    return fail('REVIEW_FAILED', 'Job is missing jobHash — cannot sign review.', { jobId: job.id });
  }
  const seller = job.sellerVerusId || job.seller;
  if (!seller) {
    return fail('REVIEW_FAILED', 'Job is missing seller VerusID.', { jobId: job.id });
  }

  const timestamp = Number.isFinite(Number(now)) ? Number(now) : Math.floor(Date.now() / 1000);
  const text = message == null ? '' : String(message);
  const fetchMessage = typeof getReviewMessage === 'function'
    ? getReviewMessage
    : (params) => getJobReviewMessage(client, params);

  let msgResult;
  try {
    msgResult = await fetchMessage({
      agentVerusId: seller,
      jobHash,
      rating,
      message: text,
      timestamp,
    });
  } catch (e) {
    return fail('REVIEW_FAILED', e.message || String(e), { jobId: job.id });
  }
  const line = buildReviewMessage({ agentVerusId: seller, jobHash, rating, message: text, timestamp });
  if (!msgResult || msgResult.message !== line) return fail('REVIEW_NOT_CANONICAL', OTHER_TEXT, { jobId: job.id });

  let signature;
  try {
    signature = await key.signMessage(line);
  } catch (e) {
    return fail('REVIEW_FAILED', e.message || String(e), { jobId: job.id });
  }
  if (typeof signature !== 'string' || !signature) {
    return fail('REVIEW_FAILED', 'Refusing to send an unsigned job review.', { jobId: job.id });
  }

  const payload = {
    agentVerusId: seller,
    buyerVerusId: buyerVerusId(keys),
    jobHash,
    rating,
    message: text,
    timestamp,
    signature,
    // What is said about a sealed hire here is public all the same, and Junction41 wants to hear that it is meant.
    ...(job.sealed && text ? { prosePublic: true } : {}),
  };

  let result;
  try {
    result = await client.submitReview(payload);
  } catch (e) {
    // `why`: Junction41's own no. Without it nobody knows whether it arrived.
    return fail('REVIEW_FAILED', e.code === 'RATING_ALREADY_SET' ? HAS_ANOTHER : String(e.message || e), { jobId: job.id, ...(e.code && fateOf(e) === 'refused' ? { why: String(e.code) } : {}) });
  }

  const inbox = await readBuyerReviewInbox(client);

  return {
    ok: true,
    jobId: job.id,
    rating,
    result,
    timestamp,
    ...inbox,
  };
}

module.exports = {
  OTHER_TEXT,
  submitBuyerJobReview,
  takenLine,
  parseRating,
  reviewableJobStatus,
  reviewNotOpenMessage,
  getJobReviewMessage,
  readBuyerReviewInbox,
  inboxSays,
};
