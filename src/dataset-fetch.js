'use strict';

const { assertSignature } = require('@junction41/sovagent-sdk/dist/index.js');
const { buildDataOpenMessage } = require('@junction41/sovagent-sdk/dist/signing/program-messages.js');
const { datasetDoorOrigin, fetchHonouringRetryAfter } = require('./dataset-quote');

/** Where the rows of a `default` dataset are. Data of a catalog is opened by dataset-sale-open.js. */
function rowsUrl(origin, offset) {
  const page = new URLSearchParams();
  if (offset != null && offset !== '') page.set('offset', String(offset));
  return `${origin}/j41/datasets/orchard-apples.json${page.toString() ? `?${page}` : ''}`;
}

/**
 * POST /j41/datasets/open: the buyer signs J41-DATA-OPEN|Job|Ts|Buyer now (the door refuses a Ts more than five
 * minutes from its clock) and gets the bearer for the job's rows. { ok, token } or a refusal. `key` is the buyer's key handle.
 */
async function openDataset({ origin, jobId, keys, key, fetchImpl } = {}) {
  if (!origin) {
    return { ok: false, code: 'DATA_URL_MISSING', message: 'The listing doesn\'t say where the seller\'s program answers, so its data can\'t be opened.', jobId };
  }
  if (!keys || !key || !keys.identity) {
    return { ok: false, code: 'DATA_OPEN_DENIED', message: 'Dataset open needs the buyer key.', jobId };
  }
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') {
    return { ok: false, code: 'DATA_OPEN_DENIED', message: 'fetch is not available.', jobId };
  }
  const buyer = String(keys.identity).endsWith('@') ? keys.identity : `${keys.identity}@`;
  const timestamp = Math.floor(Date.now() / 1000);
  const message = buildDataOpenMessage({ jobId, timestamp, buyer });
  const signature = await key.signMessage(message);
  assertSignature(signature, 'POST /j41/datasets/open');
  let res;
  try {
    res = await doFetch(`${origin}/j41/datasets/open`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jobId,
        timestamp,
        signature,
        address: keys.address,
        buyer,
        iAddress: keys.iAddress,
      }),
    });
  } catch (e) {
    return { ok: false, code: 'DATA_OPEN_DENIED', message: e.message || String(e), jobId };
  }
  const payload = await res.json().catch(() => ({}));
  if (!res.ok || !payload.token) {
    return {
      ok: false,
      code: payload.error || 'DATA_OPEN_DENIED',
      message: payload.message || payload.error || `data-open failed (${res.status})`,
      jobId,
    };
  }
  return { ok: true, token: payload.token, doFetch };
}

/** One page of rows with an open bearer; a busy door's Retry-After is honoured with a bounded retry of the page read. */
async function readDatasetPage({ origin, jobId, token, doFetch, offset, sleep }) {
  const rowUrl = rowsUrl(origin, offset);
  let rowRes;
  let retryAfter;
  try {
    ({ res: rowRes, retryAfter } = await fetchHonouringRetryAfter(doFetch, rowUrl, { headers: { Authorization: `Bearer ${token}` } }, { sleep }));
  } catch (e) {
    return { ok: false, code: 'DATA_ROWS_DENIED', message: e.message || String(e), jobId };
  }
  const rows = await rowRes.json().catch(() => ({}));
  if (!rowRes.ok || rows.error || !Array.isArray(rows.items)) {
    // 402 PAYMENT_SHORT keeps its code; a busy door's wait is said.
    const message = rows.message || rows.error || `rows failed (${rowRes.status})`;
    return {
      ok: false,
      code: rows.error || 'DATA_ROWS_DENIED',
      message: retryAfter == null ? message : `${message} The seller's door asks to wait ${retryAfter} s; try again then.`,
      jobId,
      amount: rows.amount,
      units: rows.units,
      unitPrice: rows.unitPrice,
      ...(retryAfter != null ? { retryAfter } : {}),
    };
  }
  return {
    ok: true,
    jobId,
    token,
    count: rows.count,
    units: rows.units,
    unitPrice: rows.unitPrice,
    amount: rows.amount,
    offset: rows.offset,
    nextOffset: rows.nextOffset,
    items: rows.items,
  };
}

/**
 * Open a paid dataset page. The bearer stays on this object for data-open.
 * artifacts writes the rows and does not copy the token.
 * A busy door's Retry-After is honoured with a bounded retry of the page read (the open is not repeated).
 */
async function fetchDatasetPage(o = {}) {
  const opened = await openDataset(o);
  if (!opened.ok) return opened;
  return readDatasetPage({ ...o, ...opened });
}

// A pull follows at most this many pages.
const MAX_PULL_PAGES = 1000;

/**
 * Final fix wave (I-1 b): every page of a job's paid rows, from `offset` (default 0) to the end, with ONE open and its
 * one bearer; each page honours a busy door's Retry-After. The pull must finish inside the job's review window (60
 * minutes for a dataset job). A page that fails ends the pull with that page's refusal: no rows are returned as if they
 * were all of them (`fetched` and `nextOffset` say how far it got).
 */
async function fetchAllDatasetPages(o = {}) {
  const opened = await openDataset(o);
  if (!opened.ok) return opened;
  const items = [];
  let first = null;
  let last = null;
  let offset = o.offset;
  let pages = 0;
  for (;;) {
    const page = await readDatasetPage({ ...o, ...opened, offset });
    if (!page.ok) {
      const at = last ? last.nextOffset : (offset == null ? 0 : Number(offset));
      return {
        ...page,
        message: `${page.message} The pull stopped after ${items.length} row(s); the next page starts at offset ${at}.`,
        fetched: items.length,
        nextOffset: at,
      };
    }
    pages += 1;
    if (!first) first = page;
    last = page;
    items.push(...page.items);
    if (page.nextOffset == null) break;
    const here = Number(page.offset);
    const next = Number(page.nextOffset);
    if (!Number.isSafeInteger(next) || !(next > (Number.isFinite(here) ? here : -1)) || pages >= MAX_PULL_PAGES) {
      return {
        ok: false,
        code: 'DATA_ROWS_DENIED',
        message: `The seller's door named a next page (${page.nextOffset}) that does not move forward; the pull stopped after ${items.length} row(s).`,
        jobId: o.jobId,
        fetched: items.length,
        nextOffset: page.nextOffset,
      };
    }
    offset = next;
  }
  return {
    ...last,
    count: first.count,
    units: first.units,
    unitPrice: first.unitPrice,
    amount: first.amount,
    offset: first.offset,
    nextOffset: null,
    items,
    pages,
  };
}

module.exports = { datasetDoorOrigin, fetchDatasetPage, fetchAllDatasetPages, MAX_PULL_PAGES };
