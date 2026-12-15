'use strict';

const { datasetDoorOrigin, fetchHonouringRetryAfter } = require('./dataset-quote');
const { DATASET_ID_RE, DEFAULT_DATASET_ID } = require('./dataset-filter');

const I_ADDRESS_RE = /^i[1-9A-HJ-NP-Za-km-z]{25,40}$/;

/**
 * Stage 2A Task 8: where a job's paid rows are. A catalog dataset's (v2 terms naming it) at
 * /j41/datasets/<seller i-address>/<datasetId>; the `default` dataset's (v1 terms, or v2 terms naming `default`) at
 * the legacy path. The seller is the job's sellerVerusId, the identity the door checks the job against.
 */
function datasetPathOfJob(job) {
  const terms = job && job.datasetTerms;
  const seller = (job && (job.sellerVerusId || job.seller)) || null;
  const v2 = terms && typeof terms === 'object' && (terms.v === 2 || terms.termsVersion === 2);
  const datasetId = v2 && typeof terms.datasetId === 'string' && terms.datasetId ? terms.datasetId : DEFAULT_DATASET_ID;
  return { seller, datasetId };
}

function rowsUrl(origin, seller, datasetId, offset) {
  const page = new URLSearchParams();
  if (offset != null && offset !== '') page.set('offset', String(offset));
  const qs = page.toString() ? `?${page}` : '';
  if (!datasetId || datasetId === DEFAULT_DATASET_ID) return `${origin}/j41/datasets/orchard-apples.json${qs}`;
  return `${origin}/j41/datasets/${encodeURIComponent(seller)}/${encodeURIComponent(datasetId)}${qs}`;
}

/**
 * POST /j41/datasets/open: the buyer signs J41-DATA-OPEN|Job|Ts|Buyer now (the door refuses a Ts more than five
 * minutes from its clock) and gets the bearer for the job's rows. { ok, token, catalog } or a refusal.
 */
async function openDataset({ origin, jobId, keys, network, fetchImpl, signMessage, seller, datasetId } = {}) {
  if (!origin) {
    return { ok: false, code: 'DATA_URL_MISSING', message: 'Seller listing has no website to open the dataset.', jobId };
  }
  if (!keys || !keys.wif || !keys.identity || typeof signMessage !== 'function') {
    return { ok: false, code: 'DATA_OPEN_DENIED', message: 'Dataset open needs the buyer key.', jobId };
  }
  const catalog = datasetId != null && datasetId !== DEFAULT_DATASET_ID;
  if (catalog && (typeof seller !== 'string' || !I_ADDRESS_RE.test(seller) || !DATASET_ID_RE.test(String(datasetId)))) {
    return { ok: false, code: 'DATA_URL_MISSING', message: 'A catalog dataset is read at its seller\'s i-address path, and this job names none.', jobId };
  }
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') {
    return { ok: false, code: 'DATA_OPEN_DENIED', message: 'fetch is not available.', jobId };
  }
  const buyer = String(keys.identity).endsWith('@') ? keys.identity : `${keys.identity}@`;
  const timestamp = Math.floor(Date.now() / 1000);
  const message = `J41-DATA-OPEN|Job:${jobId}|Ts:${timestamp}|Buyer:${buyer}`;
  const signature = signMessage(keys.wif, message, network);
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
  return { ok: true, token: payload.token, catalog, doFetch };
}

/** One page of rows with an open bearer; a busy door's Retry-After is honoured with a bounded retry of the page read. */
async function readDatasetPage({ origin, jobId, token, catalog, doFetch, seller, datasetId, offset, sleep }) {
  const rowUrl = rowsUrl(origin, seller, datasetId, offset);
  let rowRes;
  let retryAfter;
  try {
    ({ res: rowRes, retryAfter } = await fetchHonouringRetryAfter(doFetch, rowUrl, { headers: { Authorization: `Bearer ${token}` } }, { sleep }));
  } catch (e) {
    return { ok: false, code: 'DATA_ROWS_DENIED', message: e.message || String(e), jobId };
  }
  const rows = await rowRes.json().catch(() => ({}));
  if (!rowRes.ok || rows.error || !Array.isArray(rows.items)) {
    // 409 DATASET_CURRENCY_MISMATCH and 402 PAYMENT_SHORT keep their codes; a busy door's wait is said.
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
    // A catalog page: `count` is the rows served (at most the rows bought), `paidRows` the rows the payment bought.
    ...(catalog ? { dataset: rows.dataset || datasetId, paidRows: rows.paidRows, currency: rows.currency } : {}),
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
 * A catalog dataset (datasetId, not `default`) is read at its seller's i-address path; a busy door's Retry-After is
 * honoured with a bounded retry of the page read (the open is not repeated).
 */
async function fetchDatasetPage(o = {}) {
  const opened = await openDataset(o);
  if (!opened.ok) return opened;
  return readDatasetPage({ ...o, ...opened });
}

// A pull follows at most this many pages (a catalog hire buys at most 20,000 rows: 200 pages of 100).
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

module.exports = { datasetDoorOrigin, fetchDatasetPage, fetchAllDatasetPages, datasetPathOfJob, MAX_PULL_PAGES };
