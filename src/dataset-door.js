'use strict';
/**
 * The seller's dataset door. One door per dispatcher serves every data agent (stage 2A Task 7, design 2026-12-15
 * §3.5 and §3.7):
 *  - the legacy `default` dataset at /j41/datasets/orchard-apples.json (docPath, the entry's price), unchanged;
 *  - per data agent, picked by i-address: the published catalog's exact bytes, and per catalog dataset the public
 *    card, the quote (a count and a price, never a row) and the paid rows (100 a page), at
 *    /j41/datasets/<i-address>/catalog.json and /j41/datasets/<i-address>/<datasetId>.
 * The routes are in webhook-server.js. POST /j41/datasets/open mints the bearer for any paid job (v1 or v2 terms).
 *
 * A catalog dataset is served from what the PUBLISHED catalog says of it (fields, per-row price): the bytes whose hash
 * the chain names and Junction41 verified, not the local agent-config.json (which may hold edits not yet published).
 * The rows come from the file agent-config.json names for that id. The door's caps hold per dataset: 100 rows a page,
 * a JSON document over 32 MB is not parsed, a file of one JSON object per line is streamed.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');
const { normalizeDatasetTerms, datasetTermsHash } = require('./dataset-terms');
const { mintDatasetToken, readDatasetToken } = require('./dataset-token');
const {
  quoteDataset, quoteDatasetPrice, paymentCoversQuote, paidDatasetRows, sameCurrency, MAX_DATASET_ROWS_PER_HIRE,
} = require('./dataset-price');
const { formatVrsc } = require('./wallet');
const { compileFilter, checkV2Terms, normalizeV2Terms, FilterRefusal, DATASET_ID_RE, DEFAULT_DATASET_ID } = require('./dataset-filter');
const { validateCatalog } = require('./dataset-catalog');
const { catalogPathFor, datasetFileMap } = require('./data-setup');
const { publicDatasetCard } = require('./orchard-dataset');
const { keysAnswerNames } = require('./hire');

function windowExpiresMs(job) {
  const raw = job && job.reviewWindowExpiresAt;
  if (raw == null || raw === '') return null;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw > 1e12 ? raw : raw * 1000;
  const parsed = Date.parse(String(raw));
  return Number.isFinite(parsed) ? parsed : null;
}

const sha256Hex = (text) => crypto.createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex');

/**
 * v2 terms on a job (Junction41's formatJob: {v:2, termsVersion:2, datasetId, where, q?, canonical, hash}). The rows
 * follow the canonical text the buyer signed, and only when its sha256 is the hash (fail closed).
 */
function v2TermsFromJob(terms) {
  if (typeof terms.canonical !== 'string' || typeof terms.hash !== 'string') return null;
  if (sha256Hex(terms.canonical) !== terms.hash) return null;
  let parsed;
  try { parsed = JSON.parse(terms.canonical); } catch { return null; }
  const n = normalizeV2Terms(parsed);
  if (!n) return null;
  if (terms.datasetId != null && terms.datasetId !== n.dataset) return null;
  return {
    version: 2,
    dataset: n.dataset,
    where: n.where,
    q: n.q,
    canonical: terms.canonical,
    hash: terms.hash,
    // The legacy `default` dataset declares no fields, so a v2 hire of it is a question only: the legacy filter.
    normalized: normalizeDatasetTerms({ q: n.q }),
  };
}

/** The job's dataset terms: v1 (the legacy `default` dataset, as before stage 2A) or v2 (a named dataset). */
function termsFromJob(job) {
  const terms = job && job.datasetTerms;
  if (!terms || typeof terms !== 'object') return null;
  if (terms.v === 2 || terms.termsVersion === 2) return v2TermsFromJob(terms);
  const source = { ...terms };
  if (typeof terms.canonical === 'string' && terms.canonical) {
    try {
      const parsed = JSON.parse(terms.canonical);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const key of ['color', 'kind', 'taste', 'q']) {
          if ((source[key] == null || source[key] === '') && parsed[key]) source[key] = parsed[key];
        }
      }
    } catch { /* the field values on the job still filter the rows */ }
  }
  const normalized = normalizeDatasetTerms(source);
  const hash = terms.hash || datasetTermsHash(normalized);
  return { version: 1, dataset: DEFAULT_DATASET_ID, normalized, hash: String(hash) };
}

/**
 * Final fix wave (M-3, M-8): the per-row price and currency Junction41 recorded when the job was hired
 * (datasetTerms.unitPrice / unitCurrency: the catalog entry's, or for `default` the listing's), or null for a job hired
 * before they were recorded. A paid job is served at it, so a price change after the hire never makes it short.
 */
function hiredPricing(job) {
  const t = job && job.datasetTerms;
  if (!t || typeof t !== 'object' || t.unitPrice == null || t.unitPrice === '') return null;
  return { amount: String(t.unitPrice), currency: typeof t.unitCurrency === 'string' ? t.unitCurrency : null };
}

function idKey(value) {
  return String(value || '').replace(/@+$/, '').toLowerCase();
}

function buyerMatches(job, ...buyers) {
  const have = idKey(job && job.buyerVerusId);
  if (!have) return false;
  return buyers.some((buyer) => idKey(buyer) && idKey(buyer) === have);
}

// One paid response returns at most this many rows. Further rows use ?offset=.
const MAX_DATASET_ROWS = 100;

// A JSON document above this is not parsed. A line-oriented file still pages.
const MAX_DATASET_BYTES = 32 * 1024 * 1024;

// Parsed catalog-dataset documents kept in memory across requests, at most this many bytes of files (least recently
// used first out), so a door with many datasets does not hold every document.
const DOC_CACHE_MAX_BYTES = 256 * 1024 * 1024;

// The v2 terms in a quote URL: base64url of canonical JSON that is at most 8 KiB (Junction41's CANONICAL_MAX_BYTES).
const MAX_TERMS_PARAM_CHARS = 11000;

function pageOffset(query) {
  if (!query || typeof query.get !== 'function') return 0;
  const raw = query.get('offset');
  if (raw == null || raw === '') return 0;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) return 0;
  return n;
}

function rowMatches(row, terms) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return false;
  for (const key of ['color', 'kind', 'taste']) {
    if (terms[key] && String(row[key] || '') !== terms[key]) return false;
  }
  if (terms.q) {
    const hay = [row.kind, row.color, row.taste].join('\n').toLowerCase();
    if (!hay.includes(terms.q.toLowerCase())) return false;
  }
  return true;
}

function pageOf(filtered, offset) {
  const start = offset > filtered.length ? filtered.length : offset;
  const items = filtered.slice(start, start + MAX_DATASET_ROWS);
  const next = start + items.length;
  return {
    count: filtered.length,
    items,
    offset: start,
    nextOffset: next < filtered.length ? next : null,
    truncated: next < filtered.length,
  };
}

function sampleLines(file, size) {
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.alloc(Math.min(size, 1024 * 1024));
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.toString('utf8', 0, n).split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  } finally {
    fs.closeSync(fd);
  }
}

function lineIsObject(line) {
  if (!line.startsWith('{') || !line.endsWith('}')) return false;
  try {
    const parsed = JSON.parse(line);
    return !!parsed && typeof parsed === 'object' && !Array.isArray(parsed);
  } catch {
    return false;
  }
}

/** A file of one JSON object per line: by its name (.jsonl, .ndjson), or two object lines at its start. */
function isLineFile(file, size) {
  if (/\.(jsonl|ndjson)$/i.test(file)) return true;
  const lines = sampleLines(file, size);
  return lines.length >= 2 && lineIsObject(lines[0]) && lineIsObject(lines[1]);
}

function tooLarge(size, byteCap) {
  return {
    error: 'DATASET_TOO_LARGE',
    maxBytes: byteCap,
    bytes: size,
    message: `This dataset file is ${size} bytes. A single JSON document must stay under ${byteCap} bytes. A file of one JSON object per line can be larger, and each open returns ${MAX_DATASET_ROWS} rows.`,
  };
}

/** Stream a line-per-object file: the matching rows from `offset`, at most MAX_DATASET_ROWS, and the match count. */
async function pageJsonl(file, match, offset) {
  const stream = fs.createReadStream(file, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  const items = [];
  let matched = 0;
  try {
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let row;
      try { row = JSON.parse(trimmed); } catch { continue; }
      if (!match(row)) continue;
      if (matched >= offset && items.length < MAX_DATASET_ROWS) items.push(row);
      matched += 1;
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  const next = offset + items.length;
  return {
    count: matched,
    items,
    offset,
    nextOffset: next < matched ? next : null,
    truncated: next < matched,
  };
}

async function countJsonl(file, match) {
  const stream = fs.createReadStream(file, { encoding: 'utf8' });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
  let matched = 0;
  try {
    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let row;
      try { row = JSON.parse(trimmed); } catch { continue; }
      if (match(row)) matched += 1;
    }
  } finally {
    rl.close();
    stream.destroy();
  }
  return { count: matched };
}

// ── what quotes may cost (fix round 1, I1) ─────────────────────────────────
// A quote is anonymous and counts a whole dataset. The door's event loop also carries the money-path webhooks, so:
//  - at most SCAN_MAX_IN_FLIGHT quote scans run at once, across every agent and dataset; SCAN_QUEUE_MAX wait; past
//    that a quote is refused busy (503, Retry-After: 5);
//  - a count is kept (QUOTE_COUNT_CACHE_MAX, least recently used first out) per file version, published fields and
//    terms hash, so a repeated quote, and Junction41's quote at hire time, cost no scan;
//  - one client (its address) may make QUOTE_MISSES_PER_MINUTE quotes a minute that need a scan (429); a counted one
//    is never refused;
//  - a scan of a parsed JSON document yields to the event loop every SCAN_YIELD_ROWS rows.
const SCAN_MAX_IN_FLIGHT = 2;
const SCAN_QUEUE_MAX = 32;
const SCAN_BUSY_RETRY_AFTER_S = 5;
const QUOTE_COUNT_CACHE_MAX = 1024;
const QUOTE_MISSES_PER_MINUTE = 60;
const QUOTE_WINDOW_MS = 60_000;
const QUOTE_CLIENTS_MAX = 10_000;
const SCAN_YIELD_ROWS = 5000;

const yieldToLoop = () => new Promise((resolve) => setImmediate(resolve));

/** At most `max` holders at once and `queue` waiting. acquire() is a promise of a release function, or null when full. */
function createScanGate({ max = SCAN_MAX_IN_FLIGHT, queue = SCAN_QUEUE_MAX } = {}) {
  let active = 0;
  const waiting = [];
  function releaser() {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const next = waiting.shift();
      if (next) next(releaser());
      else active -= 1;
    };
  }
  return {
    acquire() {
      if (active < max) {
        active += 1;
        return Promise.resolve(releaser());
      }
      if (waiting.length >= queue) return null;
      return new Promise((resolve) => waiting.push(resolve));
    },
  };
}

/** The counts kept per file version, fields and terms (QUOTE_COUNT_CACHE_MAX, least recently used out first). */
function createCountCache() {
  return createLru(QUOTE_COUNT_CACHE_MAX);
}

function createLru(max) {
  const map = new Map();
  return {
    get(key) {
      if (!map.has(key)) return undefined;
      const value = map.get(key);
      map.delete(key);
      map.set(key, value);
      return value;
    },
    set(key, value) {
      map.delete(key);
      map.set(key, value);
      while (map.size > max) map.delete(map.keys().next().value);
    },
  };
}

/** Per client, a number of scans a window. take(client): { ok: true } or { ok: false, retryAfter } in seconds. */
function createMissLimit({ perWindow = QUOTE_MISSES_PER_MINUTE, windowMs = QUOTE_WINDOW_MS, now = Date.now } = {}) {
  const clients = new Map();
  return {
    take(client) {
      const t = now();
      const key = String(client || 'unknown');
      let w = clients.get(key);
      if (!w || t - w.start >= windowMs) {
        // A bounded table: when full, the oldest client entry goes (O(1), never a sweep).
        if (!w && clients.size >= QUOTE_CLIENTS_MAX) clients.delete(clients.keys().next().value);
        w = { start: t, n: 0 };
        clients.set(key, w);
      }
      if (w.n >= perWindow) return { ok: false, retryAfter: Math.max(1, Math.ceil((w.start + windowMs - t) / 1000)) };
      w.n += 1;
      return { ok: true };
    },
  };
}

// ── catalog dataset files ───────────────────────────────────────────────────

const unavailable = (message) => ({ error: 'DATASET_UNAVAILABLE', message });

/** The rows of a catalog dataset's JSON document: {"items": [...]} or a list. */
function itemsOf(doc) {
  if (Array.isArray(doc)) return doc;
  return doc && Array.isArray(doc.items) ? doc.items : [];
}

function createDocCache(maxBytes = DOC_CACHE_MAX_BYTES) {
  const map = new Map();
  let total = 0;
  return {
    get(key) {
      const hit = map.get(key);
      if (!hit) return undefined;
      map.delete(key);
      map.set(key, hit);
      return hit.value;
    },
    set(key, value, size) {
      if (map.has(key)) {
        total -= map.get(key).size;
        map.delete(key);
      }
      if (size > maxBytes) return;
      map.set(key, { value, size });
      total += size;
      while (total > maxBytes && map.size > 0) {
        const [oldest, entry] = map.entries().next().value;
        map.delete(oldest);
        total -= entry.size;
      }
    },
  };
}

/**
 * How a catalog dataset's file is read right now: { mode: 'jsonl' }, { mode: 'json', items }, or an error. Re-read when
 * the file changes (size, mtime or inode), so a seller who updates a file does not restart the door.
 */
function datasetSource(file, byteCap, docCache) {
  let st;
  try { st = fs.statSync(file); } catch { return unavailable('This dataset\'s file is missing on the seller\'s side.'); }
  if (!st.isFile()) return unavailable('This dataset\'s file is missing on the seller\'s side.');
  const key = `${file}|${st.size}|${st.mtimeMs}|${st.ino}`;
  const cache = docCache || createDocCache(0);
  const hit = cache.get(key);
  if (hit) return hit;
  let out;
  if (isLineFile(file, st.size)) out = { mode: 'jsonl' };
  else if (st.size > byteCap) out = tooLarge(st.size, byteCap);
  else {
    try {
      out = { mode: 'json', items: itemsOf(JSON.parse(fs.readFileSync(file, 'utf8'))) };
    } catch {
      out = unavailable('This dataset\'s file could not be read as JSON on the seller\'s side.');
    }
  }
  cache.set(key, out, out.items ? st.size : 64);
  return out;
}

/**
 * One pass over a dataset's rows in file order: visit(row) for each row that matches, until it returns false. A line
 * file is streamed; a JSON document's rows are read from the parsed copy.
 */
async function scanMatches(file, src, match, visit) {
  if (src.mode === 'jsonl') {
    const stream = fs.createReadStream(file, { encoding: 'utf8' });
    const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });
    try {
      for await (const line of rl) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let row;
        try { row = JSON.parse(trimmed); } catch { continue; }
        if (match(row) && visit(row) === false) break;
      }
    } finally {
      rl.close();
      stream.destroy();
    }
    return;
  }
  const items = src.items;
  for (let i = 0; i < items.length; i += 1) {
    if (i > 0 && i % SCAN_YIELD_ROWS === 0) await yieldToLoop();
    if (match(items[i]) && visit(items[i]) === false) return;
  }
}

async function countSource(file, match, byteCap, docCache) {
  const src = datasetSource(file, byteCap, docCache);
  if (src.error) return src;
  let count = 0;
  await scanMatches(file, src, match, () => { count += 1; });
  return { count };
}

/** The rows of a dataset file, counted as the door counts them (for the catalog's `rows`). */
async function countDatasetRows(file, { byteCap = MAX_DATASET_BYTES } = {}) {
  return countSource(file, (row) => !!row && typeof row === 'object' && !Array.isArray(row), byteCap, null);
}

function decodeTermsParam(raw) {
  if (typeof raw !== 'string' || raw === '') {
    return { ok: false, message: 'quote=1 needs terms=<base64url of the canonical terms {"v":2,"dataset":…,"where":[…]}>.' };
  }
  if (raw.length > MAX_TERMS_PARAM_CHARS || !/^[A-Za-z0-9_-]+$/.test(raw)) return { ok: false, message: 'terms is not base64url.' };
  let text;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(raw, 'base64url'));
  } catch {
    return { ok: false, message: 'terms is not UTF-8.' };
  }
  try {
    return { ok: true, text, value: JSON.parse(text) };
  } catch {
    return { ok: false, message: 'terms is not JSON.' };
  }
}

/**
 * getUnitPrice for a door over many data agents (fix round 1, M3): a job is priced at ITS seller's listed per-row
 * price (the data agent whose i-address is the job's seller; none, no price); the anonymous legacy quote names no
 * job, so it keeps the first data agent's price, as before.
 */
function unitPriceByAgent({ dataAgents, listedPrice }) {
  return async function getUnitPrice({ job, seller } = {}) {
    const list = dataAgents() || [];
    // A job's seller, or the seller a legacy quote names (Task 7 ruling, extends round 1); else the first agent.
    const named = job ? job.sellerVerusId : seller;
    const agent = job || seller
      ? list.find((a) => a && typeof a.iAddress === 'string' && a.iAddress === named)
      : list[0];
    if (!agent) return null;
    try {
      return await listedPrice(agent);
    } catch {
      return null;
    }
  };
}

/**
 * identityAddresses for the door (fix round 1, security): an identity's primary R-addresses, read through Junction41's
 * public GET /v1/identity/:idOrName/keys (the SDK's getIdentityKeys, which verifies the platform signature when one is
 * pinned and requires it on mainnet) by a data agent's client. null when there is no answer to read.
 */
function primaryAddressesVia({ dataAgents, clientOf }) {
  return async function identityAddresses(idOrName) {
    const agent = (dataAgents() || [])[0];
    if (!agent) return null;
    const client = await clientOf(agent);
    if (!client || typeof client.getIdentityKeys !== 'function') return null;
    const keys = await client.getIdentityKeys(idOrName);
    // Final fix wave (M-7 (1)): the answer must be about the identity asked (by i-address, or by name).
    if (!keys || !Array.isArray(keys.primaryAddresses) || !keysAnswerNames(keys, idOrName)) return null;
    return keys.primaryAddresses.filter((a) => typeof a === 'string' && a);
  };
}

// A buyer's primary addresses are kept this long (Junction41's keys route caches them for as long).
const BUYER_KEYS_TTL_MS = 60_000;
const BUYER_KEYS_MAX = 1024;

// Final fix wave (I-1 a): a paid job's view is kept this long, so the open and every page of one pull cost one
// Junction41 read per job per 30 s (GET /v1/jobs/:id allows the data agent 30 a minute in all).
const JOB_VIEW_TTL_MS = 30_000;
const JOB_CACHE_MAX = 1024;

// Final fix wave (I-2): POST /j41/datasets/open. A job not found or not paid is kept this long per route, so repeated
// opens for it do not read Junction41 again; each client may open this many times a minute, checked before any work;
// the signed Ts must be within this many seconds of the door's clock (a captured open body is stale after it); the
// body is at most this many bytes.
const JOB_MISS_TTL_MS = 60_000;
const OPEN_PER_MINUTE = 30;
const OPEN_TS_SKEW_S = 300;
const DATA_OPEN_BODY_LIMIT = 4096;

// Final fix wave (I-2 residual): an open whose key is a primary address of the buyer it claims may be made this many
// times a minute per buyer identity; and the door reads at most this many jobs a minute from Junction41 per data agent
// (a kept view or a kept miss is not a read), so the rest of that agent's 30 a minute stays for its own accept and
// deliver. Over it, the open or page is busy: 503 with Retry-After.
const OPEN_PER_BUYER_PER_MINUTE = 10;
const JOB_READS_PER_MINUTE = 10;
const JOB_READ_AGENTS_MAX = 1024;

/**
 * Per data agent, job reads a window. admit(agents): when every agent named has a read left, each is charged one and
 * { ok: true }; else nothing is charged and { ok: false, retryAfter } (seconds until the last of them has one again).
 */
function createJobReadLimit({ perWindow = JOB_READS_PER_MINUTE, windowMs = QUOTE_WINDOW_MS, now = Date.now } = {}) {
  const agents = new Map();
  return {
    admit(names) {
      const t = now();
      const windows = [...new Set(names.map((n) => String(n || '')))].map((key) => {
        let w = agents.get(key);
        if (!w || t - w.start >= windowMs) {
          if (!w && agents.size >= JOB_READ_AGENTS_MAX) agents.delete(agents.keys().next().value);
          w = { start: t, n: 0 };
          agents.set(key, w);
        }
        return w;
      });
      const spent = windows.filter((w) => w.n >= perWindow);
      if (spent.length > 0) {
        return { ok: false, retryAfter: Math.max(...spent.map((w) => Math.max(1, Math.ceil((w.start + windowMs - t) / 1000)))) };
      }
      for (const w of windows) w.n += 1;
      return { ok: true };
    },
  };
}

function createOrchardDoor({
  getJob, secret, verifyMessage, docPath, maxBytes, unitPrice, getUnitPrice, sellers, identityAddresses, now = Date.now,
  // 2B Task 3: the dispatcher makes ONE gate and one parsed-document cache and gives both to the door and to every data
  // contract's handler (cli.js datasetReadersOf), so a query and a quote or page never scan past each other's bounds.
  // Fix round 1 (M1): the quote counts are the dispatcher's one count cache too, so a data contract's query keeps its
  // count in the same bounded LRU (its keys start 'contract-query|', never a file path, so neither reads the other's).
  scanGate = createScanGate(), docCache = createDocCache(), countCache = createCountCache(),
} = {}) {
  const file = docPath || path.join(__dirname, '..', 'templates', 'orchard-apples.json');
  const byteCap = Number.isSafeInteger(maxBytes) && maxBytes > 0 ? maxBytes : MAX_DATASET_BYTES;
  let cached;
  let mode;

  function classify() {
    if (mode) return mode;
    const size = fs.statSync(file).size;
    const lines = sampleLines(file, size);
    if (lines.length >= 2 && lineIsObject(lines[0]) && lineIsObject(lines[1])) {
      mode = 'jsonl';
      return mode;
    }
    if (size > byteCap) {
      mode = 'too-big';
      cached = tooLarge(size, byteCap);
      return mode;
    }
    mode = 'json';
    return mode;
  }

  function readDoc() {
    if (cached !== undefined) return cached;
    classify();
    if (cached !== undefined) return cached;
    cached = JSON.parse(fs.readFileSync(file, 'utf8'));
    return cached;
  }

  function rowsForTerms(terms, offset) {
    const doc = readDoc();
    if (doc && doc.error) return doc;
    const filtered = (Array.isArray(doc.items) ? doc.items : []).filter((row) => rowMatches(row, terms));
    return pageOf(filtered, offset);
  }

  async function matchCount(terms) {
    const kind = classify();
    if (kind === 'too-big') return readDoc();
    if (kind === 'jsonl') return countJsonl(file, (row) => rowMatches(row, terms));
    const doc = readDoc();
    if (doc && doc.error) return doc;
    const filtered = (Array.isArray(doc.items) ? doc.items : []).filter((row) => rowMatches(row, terms));
    return { count: filtered.length };
  }

  // A paid job is priced at its own seller's price (getUnitPrice({ job })); a legacy quote that names its seller at that
  // agent's (getUnitPrice({ seller })); a quote that names neither as before.
  async function unitPriceNow({ job, seller } = {}) {
    if (unitPrice != null && unitPrice !== '') return unitPrice;
    if (typeof getUnitPrice !== 'function') return null;
    if (job) return getUnitPrice({ job });
    return getUnitPrice(seller ? { seller } : {});
  }

  function priced(count, price) {
    const quote = quoteDataset({ matchCount: count, unitPrice: price });
    if (!quote.ok) return { error: quote.code, message: quote.message };
    return quote;
  }

  function pricedPage(page, quote) {
    return {
      ...page,
      unit: quote.unit,
      unitPrice: quote.unitPrice,
      units: quote.units,
      amount: quote.amount,
    };
  }

  /** A job as the door serves it: paid (verified), inside its review window, with terms. null otherwise. */
  function paidView(job) {
    if (!job || !job.payment || job.payment.verified !== true) return null;
    const exp = windowExpiresMs(job);
    if (exp == null || Date.now() > exp) return null;
    const terms = termsFromJob(job);
    if (!terms) return null;
    return { job, exp, terms };
  }

  // The legacy calls read the job as before (getJob(jobId)); a catalog route names its seller, so the dispatcher
  // reads the job through that data agent. A paid job's view is kept JOB_VIEW_TTL_MS (final fix wave, I-1 a): it is the
  // same job whichever agent read it (each route still checks its seller), and it is checked again on every use (the
  // review window closes while it is kept).
  // A job not found or not paid is kept JOB_MISS_TTL_MS per route (I-2): the seller a route names is part of the key,
  // so a miss through one data agent never hides the job from its own seller's route. A failed read is not kept.
  // A read that is neither kept view nor kept miss spends one of JOB_READS_PER_MINUTE (I-2 residual): a route that
  // names its seller, that data agent's; one that names none (the open, the legacy page), every data agent's, since
  // the dispatcher may read it through each of them. Over it: { error: 'DATASET_BUSY', retryAfter }, and no read.
  const jobViews = createLru(JOB_CACHE_MAX);
  const jobMisses = createLru(JOB_CACHE_MAX);
  const jobReads = createJobReadLimit({ now });
  function readersOf(seller) {
    if (seller) return [seller];
    let list;
    try { list = typeof sellers === 'function' ? sellers() : sellers; } catch { list = null; }
    const named = Array.isArray(list) ? list.map((s) => s && s.iAddress).filter((a) => typeof a === 'string' && a) : [];
    return named.length > 0 ? named : [''];
  }
  async function paidJob(jobId, seller) {
    const id = String(jobId);
    const kept = jobViews.get(id);
    if (kept && now() - kept.at < JOB_VIEW_TTL_MS) return paidView(kept.job);
    const missKey = `${seller || ''}|${id}`;
    const missed = jobMisses.get(missKey);
    if (missed !== undefined && now() - missed < JOB_MISS_TTL_MS) return null;
    const allowed = jobReads.admit(readersOf(seller));
    if (!allowed.ok) {
      return {
        error: 'DATASET_BUSY',
        retryAfter: allowed.retryAfter,
        message: `The seller's door has read its share of jobs from Junction41 this minute. Try again in ${allowed.retryAfter} s.`,
      };
    }
    const job = seller ? await getJob(jobId, { seller }) : await getJob(jobId);
    const view = paidView(job);
    if (view) jobViews.set(id, { at: now(), job });
    else jobMisses.set(missKey, now());
    return view;
  }

  // ── many data agents, many datasets ──────────────────────────────────────

  const fileCache = new Map();
  const buyerKeys = createLru(BUYER_KEYS_MAX);

  /** The buyer identity's primary R-addresses: kept a minute; a failed lookup is null and not kept (fail closed). */
  async function buyerPrimaries(buyerId) {
    const key = String(buyerId || '');
    if (!key || typeof identityAddresses !== 'function') return null;
    const kept = buyerKeys.get(key);
    if (kept && now() - kept.at < BUYER_KEYS_TTL_MS) return kept.addresses;
    let addresses;
    try { addresses = await identityAddresses(key); } catch { return null; }
    if (!Array.isArray(addresses)) return null;
    buyerKeys.set(key, { at: now(), addresses });
    return addresses;
  }
  const quoteCounts = countCache;
  const quoteMisses = createMissLimit({ now });
  const openLimit = createMissLimit({ perWindow: OPEN_PER_MINUTE, windowMs: QUOTE_WINDOW_MS, now });
  const openBuyerLimit = createMissLimit({ perWindow: OPEN_PER_BUYER_PER_MINUTE, windowMs: QUOTE_WINDOW_MS, now });
  // A paid job's served-row count, min(matching, bought), per file version, fields, terms and rows bought (I-1 c).
  const paidCounts = createLru(QUOTE_COUNT_CACHE_MAX);

  /** The key of a catalog dataset's count: the file version, the published fields, the terms. */
  const countKeyOf = (dataFile, st, rec, termsHash) => [dataFile, st.size, st.mtimeMs, st.ino, sha256Hex(JSON.stringify(rec.fields)), termsHash].join('|');

  /** Every scan of a dataset file (quote or paid page, catalog or legacy) holds one slot of the gate; full is busy. */
  async function gated(scan) {
    const slot = scanGate.acquire();
    if (!slot) return { error: 'DATASET_BUSY', retryAfter: SCAN_BUSY_RETRY_AFTER_S, message: 'The door is reading other requests. Try again shortly.' };
    const release = await slot;
    try {
      return await scan();
    } finally {
      release();
    }
  }

  /** A quote's count: from the kept counts, or one gated scan that this client's minute allows. */
  async function limitedCount(key, clientIp, count) {
    const kept = quoteCounts.get(key);
    if (kept !== undefined) return { count: kept };
    const allowed = quoteMisses.take(clientIp);
    if (!allowed.ok) {
      return { error: 'DATASET_RATE_LIMITED', retryAfter: allowed.retryAfter, message: `Too many quotes that need a count from this address. Try again in ${allowed.retryAfter} s.` };
    }
    return gated(async () => {
      const counted = await count();
      if (counted && !counted.error) quoteCounts.set(key, counted.count);
      return counted;
    });
  }

  async function quoteCount(dataFile, match, rec, termsHash, clientIp) {
    let st;
    try { st = fs.statSync(dataFile); } catch { return unavailable('This dataset\'s file is missing on the seller\'s side.'); }
    return limitedCount(countKeyOf(dataFile, st, rec, termsHash), clientIp, () => countSource(dataFile, match, byteCap, docCache));
  }

  /** The legacy quote's count (the door's one legacy file; a missing file throws, as before, and the route answers the card). */
  async function legacyQuoteCount(normalized, clientIp) {
    const st = fs.statSync(file);
    const key = ['legacy', file, st.size, st.mtimeMs, st.ino, datasetTermsHash(normalized)].join('|');
    return limitedCount(key, clientIp, () => matchCount(normalized));
  }

  /** A small file read again only when it changes (atomic replace: a new inode). null when absent or unreadable. */
  function cachedFile(p, parse) {
    let st;
    try { st = fs.statSync(p); } catch { fileCache.delete(p); return null; }
    if (!st.isFile()) return null;
    const key = `${st.size}:${st.mtimeMs}:${st.ino}`;
    const hit = fileCache.get(p);
    if (hit && hit.key === key) return hit.value;
    let value;
    try { value = parse(fs.readFileSync(p)); } catch { value = null; }
    fileCache.set(p, { key, value });
    return value;
  }

  /** The data agent this door serves at that i-address (exact match), or null. */
  function sellerOf(iAddress) {
    let list;
    try { list = typeof sellers === 'function' ? sellers() : sellers; } catch { list = null; }
    if (!Array.isArray(list)) return null;
    return list.find((s) => s && typeof s.iAddress === 'string' && s.iAddress === iAddress && typeof s.agentDir === 'string') || null;
  }

  /** The published catalog: its exact bytes, and its records by id when it validates. */
  function catalogOf(seller) {
    return cachedFile(catalogPathFor(seller.agentDir), (bytes) => {
      const v = validateCatalog(bytes);
      return { bytes, records: v.ok ? new Map(v.datasets.map((d) => [d.datasetId, d])) : null };
    });
  }

  function recordOf(seller, datasetId) {
    const cat = catalogOf(seller);
    return cat && cat.records ? cat.records.get(datasetId) || null : null;
  }

  function datasetFileOf(seller, datasetId) {
    const files = cachedFile(path.join(seller.agentDir, 'agent-config.json'),
      (bytes) => datasetFileMap(JSON.parse(bytes.toString('utf8')), seller.agentDir));
    return files ? files.get(datasetId) || null : null;
  }

  function matcherFor(where, q, rec) {
    try {
      return { match: compileFilter({ where, q }, rec.fields) };
    } catch (e) {
      if (e instanceof FilterRefusal) return { error: 'DATASET_TERMS', message: e.message };
      throw e;
    }
  }

  return {
    /** I-2: may this client open now? Checked by the route before the body is read. { ok } or { ok: false, retryAfter }. */
    admitOpen(clientIp) {
      return openLimit.take(clientIp);
    },
    async openGrant({ jobId, timestamp, signature, address, buyer, iAddress } = {}) {
      if (!jobId || !signature || !address || !buyer) return { error: 'DATA_OPEN_FIELDS' };
      // I-2: the signed Ts is within five minutes of this door's clock, before the signature or the job is looked at.
      const ts = typeof timestamp === 'number' ? timestamp : (typeof timestamp === 'string' && /^\d{1,12}$/.test(timestamp) ? Number(timestamp) : NaN);
      if (!Number.isSafeInteger(ts) || Math.abs(Math.floor(now() / 1000) - ts) > OPEN_TS_SKEW_S) {
        return { error: 'DATA_OPEN_STALE', message: 'The open\'s Ts is more than five minutes from the seller\'s clock. Check the clock and open again.' };
      }
      const message = `J41-DATA-OPEN|Job:${jobId}|Ts:${timestamp}|Buyer:${buyer}`;
      if (typeof verifyMessage !== 'function' || !verifyMessage(message, address, signature)) {
        return { error: 'DATA_OPEN_SIGNATURE' };
      }
      // I-2 residual: the key must be a primary address of the buyer the open CLAIMS (its keys read through Junction41
      // and kept a minute; the answer must name that identity) before any job is read, so a self-made key reads no
      // job. Then that buyer identity may open OPEN_PER_BUYER_PER_MINUTE times a minute (a refused key spends none).
      const claimed = await buyerPrimaries(buyer);
      if (!claimed || !claimed.includes(address)) return { error: 'DATA_OPEN_SIGNER' };
      const perBuyer = openBuyerLimit.take(idKey(buyer));
      if (!perBuyer.ok) {
        return { error: 'DATA_OPEN_RATE_LIMITED', retryAfter: perBuyer.retryAfter, message: `Too many opens for this buyer identity. Try again in ${perBuyer.retryAfter} s.` };
      }
      const paid = await paidJob(jobId);
      if (paid && paid.error) return paid;
      if (!paid || !buyerMatches(paid.job, buyer, iAddress)) return { error: 'DATA_NOT_PAID' };
      // Fix round 1 (security): a signature over the buyer's NAME proves nothing by itself; the key that made it must
      // be a primary address of the job's buyer, as the chain says (read through Junction41, never the request). The
      // claimed buyer may match the job only through the iAddress the request names, so the job's buyer is checked too.
      const primaries = await buyerPrimaries(paid.job.buyerVerusId);
      if (!primaries || !primaries.includes(address)) return { error: 'DATA_OPEN_SIGNER' };
      const token = mintDatasetToken({
        buyer: paid.job.buyerVerusId,
        jobId,
        hash: paid.terms.hash,
        exp: paid.exp,
        secret,
      });
      return { token };
    },
    /** The legacy route: the `default` dataset only (v1 terms, or v2 terms naming `default` with a question). */
    async rowsForToken(token, query) {
      const body = readDatasetToken(token, secret);
      if (!body || Date.now() > Number(body.exp)) return null;
      const paid = await paidJob(body.jobId);
      if (paid && paid.error) return paid;
      if (!paid) return null;
      if (paid.terms.version === 2 && paid.terms.dataset !== DEFAULT_DATASET_ID) return null;
      if (paid.terms.hash !== body.hash) return null;
      if (!buyerMatches(paid.job, body.buyer)) return null;
      // Task 8 fix round 1: a v2 job naming `default` is served by its question only. The legacy dataset declares no
      // fields here, so conditions cannot be applied, and it is never sold whole (Junction41's rule): both are refused
      // to the job's own bearer, never answered with every row.
      if (paid.terms.version === 2 && paid.terms.where.length > 0) {
        return { error: 'DATASET_TERMS', message: 'This job sets conditions on the legacy dataset, which declares no fields at this door. No rows are returned.' };
      }
      if (paid.terms.version === 2 && !paid.terms.normalized.q) {
        return { error: 'DATASET_TERMS_REQUIRED', message: 'The legacy dataset is sold by a question or a condition, not whole. No rows are returned.' };
      }
      if (query && typeof query.get === 'function') {
        const asked = normalizeDatasetTerms({
          color: query.get('color'), kind: query.get('kind'), taste: query.get('taste'), q: query.get('q'),
        });
        const askedSomething = ['color', 'kind', 'taste', 'q'].some((key) => asked[key]);
        if (askedSomething) {
          const same = ['color', 'kind', 'taste', 'q'].every((key) => asked[key] === paid.terms.normalized[key]);
          if (!same) return null;
        }
      }
      // The price is the one the job was hired at (M-8), else read now (it may ask Junction41); the count and the page
      // then hold one slot of the scan gate.
      const hired = hiredPricing(paid.job);
      const price = hired ? hired.amount : await unitPriceNow({ job: paid.job });
      return gated(async () => {
        const counted = await matchCount(paid.terms.normalized);
        if (counted && counted.error) return counted;
        const quote = priced(counted.count, price);
        if (quote.error) return quote;
        const cover = paymentCoversQuote({ paid: paid.job.amount, quote });
        if (!cover.ok) {
          return {
            error: cover.code,
            message: cover.message,
            unit: quote.unit,
            unitPrice: quote.unitPrice,
            matchCount: quote.matchCount,
            units: quote.units,
            amount: quote.amount,
          };
        }
        const offset = pageOffset(query);
        if (classify() === 'jsonl') {
          const rows = await pageJsonl(file, (row) => rowMatches(row, paid.terms.normalized), offset);
          return { dataset: 'orchardapples', ...pricedPage(rows, quote) };
        }
        const rows = rowsForTerms(paid.terms.normalized, offset);
        if (rows && rows.error) return rows;
        return {
          dataset: 'orchardapples',
          ...pricedPage({
            count: rows.count,
            items: rows.items,
            offset: rows.offset,
            nextOffset: rows.nextOffset,
            truncated: rows.truncated,
          }, quote),
        };
      });
    },
    /** The legacy route's quote (v1 params). */
    async quote(terms, { seller = null, clientIp } = {}) {
      const normalized = normalizeDatasetTerms(terms || {});
      // Task 7 ruling (extends round 1): seller=<i-address> names the data agent whose price answers. It must be one
      // this door serves, exactly; no param is the quote as before (the first data agent's price).
      if (seller !== null && seller !== undefined && !sellerOf(seller)) {
        return { error: 'DATASET_SELLER_UNKNOWN', message: 'No data agent of this door has that i-address.' };
      }
      // The count holds a slot of the scan gate and counts against this client's minute (a counted quote does not).
      const counted = await legacyQuoteCount(normalized, clientIp);
      if (counted && counted.error) return counted;
      const quote = priced(counted.count, await unitPriceNow({ seller }));
      if (quote.error) return quote;
      return {
        quote: true,
        unit: quote.unit,
        unitPrice: quote.unitPrice,
        matchCount: quote.matchCount,
        units: quote.units,
        amount: quote.amount,
      };
    },

    /** The exact published catalog bytes of the data agent at that i-address, or null. Never re-serialized. */
    catalogBytes(iAddress) {
      const seller = sellerOf(iAddress);
      if (!seller) return null;
      const cat = catalogOf(seller);
      return cat ? cat.bytes : null;
    },
    /** The public card of one published dataset, or null when the agent or the dataset is unknown. */
    datasetCard(iAddress, datasetId) {
      const seller = sellerOf(iAddress);
      if (!seller || !DATASET_ID_RE.test(String(datasetId))) return null;
      const rec = recordOf(seller, datasetId);
      return rec ? publicDatasetCard({ seller: iAddress, record: rec }) : null;
    },
    /**
     * A count and a price for v2 terms (base64url of their canonical JSON), never a row. null when the agent or the
     * dataset is unknown; { error } when the terms are refused or the file cannot be read.
     */
    async quoteDataset(iAddress, datasetId, termsParam, { clientIp } = {}) {
      const seller = sellerOf(iAddress);
      if (!seller || !DATASET_ID_RE.test(String(datasetId))) return null;
      const rec = recordOf(seller, datasetId);
      if (!rec) return null;
      const decoded = decodeTermsParam(termsParam);
      if (!decoded.ok) return { error: 'DATASET_TERMS', message: decoded.message };
      const checked = checkV2Terms(decoded.value, { datasetId, fields: rec.fields });
      if (!checked.ok) return { error: 'DATASET_TERMS', message: checked.message };
      const dataFile = datasetFileOf(seller, datasetId);
      if (!dataFile) return unavailable('This dataset has no file on the seller\'s side.');
      const m = matcherFor(checked.terms.where, checked.terms.q, rec);
      if (m.error) return m;
      const counted = await quoteCount(dataFile, m.match, rec, checked.hash, clientIp);
      if (counted.error) return counted;
      // Final fix wave (I-1 d): one hire buys at most MAX_DATASET_ROWS_PER_HIRE rows, so a larger question has no price.
      if (counted.count > MAX_DATASET_ROWS_PER_HIRE) {
        return {
          error: 'DATASET_QUOTE_TOO_LARGE',
          message: `This question matches ${counted.count.toLocaleString('en-US')} rows; one hire buys at most ${MAX_DATASET_ROWS_PER_HIRE.toLocaleString('en-US')}. Narrow the filter.`,
          matchCount: counted.count,
          maxRows: MAX_DATASET_ROWS_PER_HIRE,
        };
      }
      const quote = quoteDatasetPrice({ matchCount: counted.count, pricing: rec.pricing });
      if (!quote.ok) return { error: quote.code, message: quote.message };
      return { quote: true, dataset: datasetId, unit: quote.unit, unitPrice: quote.unitPrice, currency: quote.currency, matchCount: quote.matchCount, units: quote.units, amount: quote.amount };
    },
    /**
     * The paid rows of a v2 job for this dataset of this seller: the bearer's job must be paid, in its review window,
     * sold by the agent at that i-address, for this dataset, with the hash the bearer carries. null otherwise (the
     * route answers with the public card).
     */
    async rowsForDataset(iAddress, datasetId, token, query) {
      const seller = sellerOf(iAddress);
      if (!seller || !DATASET_ID_RE.test(String(datasetId))) return null;
      const body = readDatasetToken(token, secret);
      if (!body || Date.now() > Number(body.exp)) return null;
      const paid = await paidJob(body.jobId, iAddress);
      if (paid && paid.error) return paid;
      if (!paid) return null;
      if (paid.job.sellerVerusId !== iAddress) return null;
      const terms = paid.terms;
      if (terms.version !== 2 || terms.dataset !== datasetId) return null;
      if (terms.hash !== body.hash) return null;
      if (!buyerMatches(paid.job, body.buyer)) return null;
      if (query && typeof query.get === 'function') {
        const asked = query.get('terms');
        if (asked != null && asked !== '') {
          const decoded = decodeTermsParam(asked);
          if (!decoded.ok || decoded.text !== terms.canonical) return null;
        }
      }
      const rec = recordOf(seller, datasetId);
      if (!rec) return unavailable('This dataset is not in the seller\'s published catalog.');
      const dataFile = datasetFileOf(seller, datasetId);
      if (!dataFile) return unavailable('This dataset has no file on the seller\'s side.');
      const m = matcherFor(terms.where, terms.q, rec);
      if (m.error) return { ...m, message: `The paid terms do not fit this dataset's published fields: ${m.message}` };
      // Fix round 1 (I2): the job bought floor(amount / per-row price) rows, in the dataset's currency. It is served the
      // first that many matching rows in file order, so rows the seller adds later never make a paid job short. The
      // price is the one the job was hired at (final fix wave, M-3), else the catalog's now (a job from before it was
      // recorded).
      const pricing = hiredPricing(paid.job) || rec.pricing;
      if (!sameCurrency(paid.job.currency, pricing && pricing.currency)) {
        return {
          error: 'DATASET_CURRENCY_MISMATCH',
          message: `This dataset is priced in ${pricing && pricing.currency}; the job is in ${paid.job.currency || 'no currency'}. No rows are returned.`,
        };
      }
      const bought = paidDatasetRows({ paid: paid.job.amount, pricing });
      if (!bought.ok) return { error: bought.code, message: bought.message };
      if (bought.rows === 0) {
        return {
          error: 'PAYMENT_SHORT',
          message: `This dataset is ${bought.unitPrice} ${bought.currency} a row. The payment does not cover one row, so no rows are returned.`,
          unit: bought.unit, unitPrice: bought.unitPrice, currency: bought.currency, units: 0, amount: '0.00000000',
        };
      }
      // How many of the paid rows there are (min(matching, bought)): from the quote's count of these terms or a kept
      // paid count, both per file version (final fix wave, I-1 c). Unknown, this page's pass counts them (it stops at the
      // paid count) and keeps the number; known, the pass stops at this page's end, and a page past the paid rows reads
      // nothing. Each pass holds one slot of the scan gate.
      /** The paid count's key and the count kept for the file as it is now (quoted or paid), or an error. */
      const version = () => {
        let st;
        try { st = fs.statSync(dataFile); } catch { return unavailable('This dataset\'s file is missing on the seller\'s side.'); }
        const countKey = countKeyOf(dataFile, st, rec, terms.hash);
        const paidKey = `${countKey}|${bought.rows}`;
        const quoted = quoteCounts.get(countKey);
        return { paidKey, total: quoted !== undefined ? Math.min(quoted, bought.rows) : paidCounts.get(paidKey) };
      };
      const before = version();
      if (before.error) return before;
      let total = before.total;
      const start = pageOffset(query);
      const items = [];
      if (total === undefined || start < total) {
        let served = 0;
        const scanned = await gated(async () => {
          // 2B final fix wave (M4): the file's version is read again under the gate. A file replaced while this page
          // waited is served, and its count kept, as the new version: never its rows under the old version's count.
          const now = version();
          if (now.error) return now;
          total = now.total;
          if (total !== undefined && start >= total) return null;
          const stopAt = total === undefined ? bought.rows : Math.min(start + MAX_DATASET_ROWS, total);
          const end = Math.min(start + MAX_DATASET_ROWS, stopAt);
          const src = datasetSource(dataFile, byteCap, docCache);
          if (src.error) return src;
          await scanMatches(dataFile, src, m.match, (row) => {
            if (served >= start && served < end) items.push(row);
            served += 1;
            return served < stopAt;
          });
          if (total === undefined) {
            total = served;
            paidCounts.set(now.paidKey, total);
          }
          return null;
        });
        if (scanned) return scanned;
      }
      const offset = Math.min(start, total);
      const next = offset + items.length;
      return {
        dataset: datasetId,
        count: total,
        items,
        offset,
        nextOffset: next < total ? next : null,
        truncated: next < total,
        unit: bought.unit,
        unitPrice: bought.unitPrice,
        currency: bought.currency,
        units: total,
        amount: formatVrsc(total * bought.unitPriceSats),
        paidRows: bought.rows,
      };
    },
  };
}

module.exports = {
  createOrchardDoor,
  unitPriceByAgent,
  primaryAddressesVia,
  createScanGate,
  createDocCache,
  createCountCache,
  datasetSource,
  scanMatches,
  SCAN_BUSY_RETRY_AFTER_S,
  SCAN_MAX_IN_FLIGHT,
  SCAN_QUEUE_MAX,
  SCAN_YIELD_ROWS,
  QUOTE_COUNT_CACHE_MAX,
  QUOTE_MISSES_PER_MINUTE,
  JOB_VIEW_TTL_MS,
  JOB_MISS_TTL_MS,
  OPEN_PER_MINUTE,
  OPEN_PER_BUYER_PER_MINUTE,
  JOB_READS_PER_MINUTE,
  OPEN_TS_SKEW_S,
  DATA_OPEN_BODY_LIMIT,
  termsFromJob,
  countDatasetRows,
  windowExpiresMs,
  MAX_DATASET_ROWS,
  MAX_DATASET_BYTES,
};
