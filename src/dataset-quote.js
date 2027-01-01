'use strict';

const { doorOf } = require('./seller-door');

/** Where the seller's data is, without a slash at its end. */
function datasetDoorOrigin(listing) {
  const door = doorOf(listing);
  if (door) return door;
  const endpoint = listing && listing.endpoints && listing.endpoints[0];
  const fromEndpoint = endpoint && (typeof endpoint === 'string' ? endpoint : endpoint.url);
  const base = listing && (listing.website || fromEndpoint);
  if (!base || typeof base !== 'string') return null;
  try { return new URL(base).origin; } catch { return null; }
}

// A busy door (503 DATASET_BUSY) or a client over its minute (429 DATASET_RATE_LIMITED) says when to come back in
// Retry-After. The buyer asks again after that wait: at most RETRY_MAX_ATTEMPTS asks in all, never sooner than
// RETRY_MIN_WAIT_S, never a wait past RETRY_MAX_WAIT_S (a longer one is the caller's to make: it is told). No
// Retry-After, no second ask.
const RETRY_STATUSES = new Set([429, 503]);
const RETRY_MAX_ATTEMPTS = 3;
const RETRY_MIN_WAIT_S = 1;
const RETRY_MAX_WAIT_S = 30;
const defaultSleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Seconds from a Retry-After header (delta-seconds or an HTTP date), or null when there is none or it is unreadable. */
function retryAfterSeconds(res, now = Date.now) {
  const headers = res && res.headers;
  const raw = headers && typeof headers.get === 'function' ? headers.get('retry-after') : null;
  if (raw == null) return null;
  const text = String(raw).trim();
  if (/^\d{1,9}$/.test(text)) return Number(text);
  const at = Date.parse(text);
  if (!Number.isFinite(at)) return null;
  return Math.max(0, Math.ceil((at - now()) / 1000));
}

/**
 * fetch, honouring a 429/503's Retry-After with a bounded retry. Returns the last response and, when it is still a
 * 429/503, the wait it asked for (`retryAfter`, null when it named none).
 */
async function fetchHonouringRetryAfter(doFetch, url, init, { sleep = defaultSleep, maxAttempts = RETRY_MAX_ATTEMPTS, maxWaitS = RETRY_MAX_WAIT_S } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    const res = await (init === undefined ? doFetch(url) : doFetch(url, init));
    if (!res || !RETRY_STATUSES.has(res.status)) return { res, retryAfter: null };
    const wait = retryAfterSeconds(res);
    if (wait == null || attempt >= maxAttempts || wait > maxWaitS) return { res, retryAfter: wait };
    // Task 8 fix round 1 (M4): the answer being retried is dropped, so its body is released first: an unread body
    // holds its connection through the wait.
    await releaseBody(res);
    await sleep(Math.max(wait, RETRY_MIN_WAIT_S) * 1000);
  }
}

/** Release a response body that will not be read: cancel a web stream, else read it to the end. Never throws. */
async function releaseBody(res) {
  try {
    if (res.body && typeof res.body.cancel === 'function') await res.body.cancel();
    else if (typeof res.arrayBuffer === 'function') await res.arrayBuffer();
  } catch { /* already closed or failed: nothing to release */ }
}

module.exports = {
  datasetDoorOrigin,
  fetchHonouringRetryAfter,
  retryAfterSeconds,
  RETRY_MAX_ATTEMPTS,
  RETRY_MAX_WAIT_S,
};
