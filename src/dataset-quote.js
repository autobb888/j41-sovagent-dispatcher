'use strict';

const { normalizeDatasetTerms } = require('./dataset-terms');
const { quoteDataset, satsOf } = require('./dataset-price');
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

/**
 * The quote URL, as Junction41 builds it: today's params, then
 * `seller=<i-address>` last (an older door ignores it).
 * @param {string} origin where the seller's program answers (datasetDoorOrigin)
 * @param {string|null} seller the seller's i-address, if it has one
 * @param {{color?:string, kind?:string, taste?:string, q?:string}} terms
 */
function datasetQuoteUrl(origin, seller, terms = {}) {
  const url = new URL(`${String(origin || '').replace(/\/+$/, '')}/j41/datasets/orchard-apples.json`);
  url.searchParams.set('quote', '1');
  const normalized = normalizeDatasetTerms(terms || {});
  for (const key of ['color', 'kind', 'taste', 'q']) {
    if (normalized[key]) url.searchParams.set(key, normalized[key]);
  }
  // Task 7 carry: the door prices the legacy quote at the data agent it names.
  if (seller) url.searchParams.set('seller', seller);
  return url.toString();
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

/** A refusal's message, with the wait a busy door asked for when it was not taken. */
function refusalMessage(body, fallback, retryAfter) {
  const message = (body && typeof body.message === 'string' && body.message) || fallback;
  return retryAfter == null ? message : `${message} The seller's door asks to wait ${retryAfter} s; try again then.`;
}

/**
 * Ask the seller of a `default` dataset what this question costs. The response is a count and a price.
 * A body that already contains rows is refused.
 */
async function fetchDatasetQuote({ origin, terms, seller, fetchImpl, sleep } = {}) {
  const base = String(origin || '').replace(/\/+$/, '');
  if (!base) {
    return { ok: false, code: 'DATA_URL_MISSING', message: 'The listing doesn\'t say where the seller\'s program answers, so nobody can say what the question costs.' };
  }
  const url = datasetQuoteUrl(base, seller || null, terms || {});
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') {
    return { ok: false, code: 'DATASET_QUOTE_UNAVAILABLE', message: 'fetch is not available.' };
  }
  let res;
  let retryAfter;
  try {
    ({ res, retryAfter } = await fetchHonouringRetryAfter(doFetch, url, undefined, { sleep }));
  } catch (e) {
    return {
      ok: false,
      code: 'DATASET_QUOTE_UNAVAILABLE',
      message: `The seller did not price this question (${e.message || e}).`,
    };
  }
  const body = await res.json().catch(() => null);
  if (!body || typeof body !== 'object') {
    // A busy answer that is not JSON (a proxy's page, say) keeps the wait it asked for.
    if (!res.ok) {
      return {
        ok: false,
        code: 'DATASET_QUOTE_UNAVAILABLE',
        message: refusalMessage(null, `The seller did not price this question (${res.status}, not JSON).`, retryAfter),
        ...(retryAfter != null ? { retryAfter } : {}),
      };
    }
    return { ok: false, code: 'DATASET_QUOTE_UNAVAILABLE', message: 'The seller price response was not JSON.' };
  }
  if (!res.ok || body.error) {
    return {
      ok: false,
      code: body.error || 'DATASET_QUOTE_UNAVAILABLE',
      message: refusalMessage(body, 'The seller did not price this question.', retryAfter),
      ...(retryAfter != null ? { retryAfter } : {}),
    };
  }
  if (body.quote !== true || body.items) {
    return { ok: false, code: 'DATASET_QUOTE', message: 'The seller price response included rows. Refusing it.' };
  }
  const quote = quoteDataset({ matchCount: body.matchCount, unitPrice: body.unitPrice });
  if (!quote.ok) return { ok: false, code: quote.code, message: quote.message };
  const stated = satsOf(body.amount);
  if (!stated.ok || stated.sats !== quote.amountSats) {
    return {
      ok: false,
      code: 'DATASET_QUOTE',
      message: 'The seller price does not equal the row count times the per-row price.',
    };
  }
  return { ok: true, quote };
}

module.exports = {
  datasetDoorOrigin,
  datasetQuoteUrl,
  fetchDatasetQuote,
  fetchHonouringRetryAfter,
  retryAfterSeconds,
  RETRY_MAX_ATTEMPTS,
  RETRY_MAX_WAIT_S,
};
