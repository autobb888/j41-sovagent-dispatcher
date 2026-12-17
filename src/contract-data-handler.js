'use strict';
/**
 * Stage 2B Task 3: the seller answers a data contract's sealed queries (design 2026-12-15 §3.4; plan 2B "A query,
 * exact"). The serve engine (access-contract-serve.js) opens the frames, checks the ledger and admission, and settles
 * the receipt; this module only turns one query into one answer.
 *
 * The query is the sealed request POST /data/query, its body {"where":[…], "q": text, "offset": n}, at most 16 KB:
 *  - `where` and `q` follow the SDK's shared rules for a question (checkQuestion: ops by field type, values of the
 *    declared type, no unsafe text, ≤ 8 conditions, ≤ 32 `in` values), checked against the dataset's PUBLISHED fields as
 *    they are now; `offset` is an integer ≥ 0 (absent: 0). Each field is optional;
 *  - the dataset is the contract's, never the body's: a body naming one, or any other key, is refused.
 * The answer is the compact JSON {"rows":[…],"total":n,"nextOffset":n|null}: the matching rows from `offset` in file
 * order, at most 100 and at most 1 MB of answer bytes (a page that would pass 1 MB ends at the last row that fits, with
 * nextOffset there); `total` counts every matching row; nextOffset is null when the page reaches the end. No match is
 * 200 with rows []. The bytes returned are the exact bytes the buyer receives (the engine hashes them as resultHash).
 *
 * Statuses: 200; 400 bad_query; 410 dataset_retired (retired, or no longer published or declared); 410
 * dataset_too_large (the file is over MAX_DATASET_BYTES, 32 MB, the most a contract query reads: 2B final fix wave, I1);
 * 500 row_too_large (one row alone passes 1 MB); 504 query_timeout (the filter ran past 20 s). Each is an answer, with
 * a receipt. A 410 also tells the runtime (onUnservable), which ends the contract by the seller (seller_revoked, I2):
 * a dataset that answers no more queries is not left sold.
 * The rows are read from the copy that `datasets publish` made of the published edition (dataset-editions.js), never from
 * the seller's own file, through the dispatcher's ONE scan gate, the door's (dataset-door.js createScanGate): when
 * it is full, or no slot comes within the pool's 30 s, the answer is { busy, retryAfter } and the engine refuses the
 * query 503 dataset_busy with Retry-After (a slot that comes later is handed straight back). A copy that cannot be read
 * is { unavailable }, which the engine refuses 503 dataset_unavailable: a refusal, never an answer (fix round 1, M5). A
 * buyer gone by the time the gate is held ({ gone }) is not scanned for.
 *
 * Fix round 1 (M1): `total` is counted once per file version, published fields and filter, and kept in the
 * dispatcher's count cache (the door's quote counts, dataset-door.js createCountCache); with the total known, the scan
 * stops at the page's end, and a page past the total reads nothing (as the door's paid page).
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { checkQuestion, rowTest } = require('@junction41/sovagent-sdk/sovdata');
const { DATASET_ID_RE } = require('./dataset-filter');
const { createCountCache, MAX_DATASET_BYTES, SCAN_BUSY_RETRY_AFTER_S } = require('./dataset-door');
const { catalogRecords, publishedCopy, scanRows } = require('./dataset-editions');
const { QUEUE_WAIT_MS } = require('./access-contract-admission');
const { catalogPathFor } = require('./data-setup');

/** The content path of a data contract (never a /j41/ path: those are control paths). */
const DATA_QUERY_PATH = '/data/query';
const QUERY_BODY_MAX = 16 * 1024;
const MAX_QUERY_ROWS = 100;
const MAX_ANSWER_BYTES = 1024 * 1024;
const QUERY_TIMEOUT_MS = 20_000;
/** Fix round 1 (I2): a query waits for the scan gate at most as long as a call waits for its pool (30 s). */
const GATE_WAIT_MS = QUEUE_WAIT_MS;
const QUERY_KEYS = ['where', 'q', 'offset'];

const isPlainObject = (x) => typeof x === 'object' && x !== null && !Array.isArray(x);
const TIMEOUT = Symbol('query_timeout');
const BUSY = Object.freeze({ busy: true, retryAfter: SCAN_BUSY_RETRY_AFTER_S });
const TOO_LARGE = Symbol('dataset_too_large');
const UNAVAILABLE = Object.freeze({ unavailable: true });
const sha256Hex = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * The key of a query's count: the file version, the published fields and the question as checked. It starts
 * 'contract-query|', and no key of the door does, so the two never read each other's counts.
 */
const countKeyOf = (file, st, fields, question) => ['contract-query', file, st.size, st.mtimeMs, st.ino,
  sha256Hex(JSON.stringify(fields)), sha256Hex(JSON.stringify(question))].join('|');

/** The gate's slot within ms, else null; a slot that comes after that is released at once. */
function slotWithin(slot, ms) {
  return new Promise((resolve) => {
    let late = false;
    const timer = setTimeout(() => { late = true; resolve(null); }, ms);
    slot.then((release) => {
      if (late) {
        release();
        return;
      }
      clearTimeout(timer);
      resolve(release);
    });
  });
}

/**
 * 2B final fix wave (I1, I2): why a data contract's dataset can no longer be served, or null.
 *   dataset_undeclared  no longer in the published catalog or agent-config.json, or a file there (resolve gave null);
 *   dataset_retired     retired in either;
 *   dataset_too_large   its copy is over the cap: MAX_DATASET_BYTES, 32 MB, which a query reads well inside its 20 s.
 * And 'dataset_unavailable', which is no reason to end (2B fix wave 2, N2): the config, the catalog or the dataset's
 * copy could not be read right now (an owner's edit, a damaged copy), so nothing is known of the dataset. Its
 * queries are refused 503 dataset_unavailable, uncharged; a pending end waits; a new contract is not answered yet.
 * @param {{file: string, status: string}|{unreadable: true}|null} ds - agentDatasets(agentDir).resolve(id)
 */
function unservableReason(ds, byteCap = MAX_DATASET_BYTES) {
  if (!ds) return 'dataset_undeclared';
  if (ds.unreadable) return 'dataset_unavailable';
  if (ds.status !== 'active') return 'dataset_retired';
  let st;
  try { st = fs.statSync(ds.file); } catch { return 'dataset_unavailable'; }
  if (!st.isFile()) return 'dataset_unavailable';
  return st.size > byteCap ? 'dataset_too_large' : null;
}

/** An error answer: its exact bytes, which the receipt hashes like any answer. */
function reply(status, error, message) {
  return { status, bytes: Buffer.from(JSON.stringify({ error, message }), 'utf8'), rows: 0 };
}

/** The body's shape (the filter itself is checked against the dataset's fields later). */
function readQuery(bodyText) {
  const text = String(bodyText);
  if (Buffer.byteLength(text, 'utf8') > QUERY_BODY_MAX) return { ok: false, message: `The query body is larger than ${QUERY_BODY_MAX / 1024} KB.` };
  let v;
  try {
    v = JSON.parse(text);
  } catch {
    return { ok: false, message: 'The query body is not JSON.' };
  }
  if (!isPlainObject(v)) return { ok: false, message: 'The query body must be an object {"where":[…], "q": text, "offset": n}.' };
  for (const key of Object.keys(v)) {
    if (key === 'dataset' || key === 'datasetId') return { ok: false, message: 'A query names no dataset: it runs on the contract\'s dataset.' };
    if (!QUERY_KEYS.includes(key)) return { ok: false, message: `${key.slice(0, 64)} is not a query field (where, q, offset).` };
  }
  const offset = v.offset === undefined ? 0 : v.offset;
  if (!Number.isSafeInteger(offset) || offset < 0) return { ok: false, message: 'offset must be an integer of 0 or more.' };
  return { ok: true, where: v.where, q: v.q, offset };
}

/** The exact size of {"rows":[k rows],"total":total,"nextOffset":next} from the rows' own JSON sizes. */
function answerSize(rowBytes, k, total, next) {
  let n = '{"rows":['.length + '],"total":'.length + String(total).length + ',"nextOffset":'.length + String(next).length + '}'.length;
  for (let i = 0; i < k; i += 1) n += rowBytes[i] + (i > 0 ? 1 : 0);
  return n;
}

/**
 * @param {object} o
 * @param {(datasetId: string) => ({file: string, fields: Array, status: string}|null)} o.datasets - the dataset as this
 *   seller serves it now (agentDatasets(agentDir).resolve), null when it is no longer published or declared
 * @param {{acquire(): (Promise<Function>|null)}} o.scanGate - the dispatcher's one scan gate (the door's)
 * @param {{get(key:string):number|undefined, set(key:string, n:number):void}} [o.countCache] - the dispatcher's count
 *   cache, shared with the door (none given: one of its own)
 * @param {(rec: object, why: string) => void} [o.onUnservable] - 2B final fix wave (I2): told when a query finds the
 *   contract's dataset unservable (unservableReason), so the runtime ends the contract; it must not throw
 */
function createDataHandler({ datasets, scanGate, countCache = null, now = Date.now, timeoutMs = QUERY_TIMEOUT_MS,
  gateWaitMs = GATE_WAIT_MS, byteCap = MAX_DATASET_BYTES, onUnservable = () => {} } = {}) {
  if (!scanGate || typeof scanGate.acquire !== 'function') throw new Error('A data handler reads through the dispatcher\'s scan gate; none was given');
  if (typeof datasets !== 'function') throw new Error('A data handler needs the agent\'s datasets');
  const counts = countCache || createCountCache();
  /** Rows read from dataset files, for the owner's view and the tests. */
  const stats = { rowsRead: 0 };

  /** The terms a data contract is served at: the ones agreed at accept (never the live record), or null. */
  function terms(rec) {
    return rec && rec.kind === 'data' && rec.terms && typeof rec.datasetId === 'string' ? rec.terms : null;
  }

  /**
   * One scan: the page from `offset` within the bounds. With the total unknown it reads the whole file and counts it
   * (`counted`); known, it stops at the page's end. Throws TIMEOUT past the deadline.
   */
  async function page(file, match, offset, known) {
    const deadline = now() + timeoutMs;
    const timed = (row) => {
      stats.rowsRead += 1;
      if (now() > deadline) throw TIMEOUT;
      return match(row);
    };
    const rows = [];
    const rowBytes = [];
    let kept = '{"rows":['.length;
    let full = false;
    let seen = 0;
    await scanRows(file, timed, (r) => {
      if (seen >= offset && !full && rows.length < MAX_QUERY_ROWS) {
        const b = Buffer.byteLength(JSON.stringify(r), 'utf8');
        // Keep rows while they alone fit; the exact size, with the tail, is settled below.
        if (kept + b + (rows.length > 0 ? 1 : 0) > MAX_ANSWER_BYTES) full = true;
        else {
          kept += b + (rows.length > 0 ? 1 : 0);
          rows.push(r);
          rowBytes.push(b);
        }
      }
      seen += 1;
      return known === undefined || !(full || rows.length >= MAX_QUERY_ROWS);
    });
    const total = known === undefined ? seen : known;
    // The page ends at the last row whose answer, tail included, fits in MAX_ANSWER_BYTES.
    const nextOf = (k) => (offset + k < total ? offset + k : null);
    let k = rows.length;
    while (k > 0 && answerSize(rowBytes, k, total, nextOf(k)) > MAX_ANSWER_BYTES) k -= 1;
    return { rows: rows.slice(0, k), total, nextOffset: nextOf(k), counted: known === undefined ? seen : undefined };
  }

  const ok = (p) => {
    const bytes = Buffer.from(JSON.stringify({ rows: p.rows, total: p.total, nextOffset: p.nextOffset }), 'utf8');
    if (bytes.length > MAX_ANSWER_BYTES) throw new Error('an answer passed 1 MB'); // never: the page is sized in page()
    return { status: 200, bytes, rows: p.rows.length };
  };

  /**
   * One query on the contract's dataset. `gone()` is true once the buyer's connection is gone.
   * @returns {Promise<{status: number, bytes: Buffer, rows: number} | {busy: true, retryAfter: number}
   *   | {unavailable: true} | {gone: true}>}
   */
  /** The 410 for a dataset that answers no more queries; the runtime is told, and ends the contract (I2). */
  function unservable(rec, why) {
    try { onUnservable(rec, why); } catch { /* the answer stands; the reconcile sweep ends it */ }
    if (why === 'dataset_too_large') {
      return reply(410, 'dataset_too_large', `This dataset is larger than ${Math.floor(byteCap / (1024 * 1024))} MB, more than a contract query reads: it answers no more queries, and the seller ends the contract.`);
    }
    return reply(410, 'dataset_retired', 'This dataset is retired: it answers no more queries, and the seller ends the contract.');
  }

  async function answer(rec, bodyText, { gone = () => false } = {}) {
    const query = readQuery(bodyText);
    if (!query.ok) return reply(400, 'bad_query', query.message);
    const ds = DATASET_ID_RE.test(String(rec && rec.datasetId)) ? datasets(rec.datasetId) : null;
    if (ds && ds.unreadable) return UNAVAILABLE;
    if (!ds || ds.status !== 'active') return unservable(rec, unservableReason(ds, byteCap));
    const checked = checkQuestion({ buy: 'rows', where: query.where === undefined ? [] : query.where, q: query.q }, ds.fields);
    if (!checked.ok) return reply(400, 'bad_query', checked.message);
    const match = rowTest(checked.question, ds.fields);
    /**
     * The count's key and the count kept for the file as it is now; null when the file cannot be read; TOO_LARGE when it
     * is over the cap (2B final fix wave, I1: never read, under the gate too).
     */
    const version = () => {
      let st;
      try { st = fs.statSync(ds.file); } catch { return null; }
      if (st.isFile() && st.size > byteCap) return TOO_LARGE;
      const key = countKeyOf(ds.file, st, ds.fields, checked.question);
      return { key, known: counts.get(key) };
    };
    let v = version();
    if (!v) return UNAVAILABLE;
    if (v === TOO_LARGE) return unservable(rec, 'dataset_too_large');
    // Past the known total there is nothing to read.
    if (v.known !== undefined && query.offset >= v.known) return ok({ rows: [], total: v.known, nextOffset: null });
    const slot = scanGate.acquire();
    if (!slot) return BUSY;
    const release = await slotWithin(slot, gateWaitMs);
    if (!release) return BUSY;
    try {
      if (gone()) return { gone: true };
      // 2B final fix wave (M4): the file's version is read again under the gate. A file replaced while this query waited
      // is answered, and its count kept, as the new version: never its rows under the old version's total.
      v = version();
      if (!v) return UNAVAILABLE;
      if (v === TOO_LARGE) return unservable(rec, 'dataset_too_large');
      if (v.known !== undefined && query.offset >= v.known) return ok({ rows: [], total: v.known, nextOffset: null });
      const { key, known } = v;
      let p;
      try {
        p = await page(ds.file, match, query.offset, known);
      } catch (e) {
        // 2B final fix wave (I1): the time is the file's to read, whatever the filter; a narrower one is no faster.
        if (e === TIMEOUT) return reply(504, 'query_timeout', `The seller could not read this dataset within ${Math.round(timeoutMs / 1000)} s. Ask again later; this query is not charged.`);
        if (e && (e.syscall || e.code === 'DATASET_COPY_DAMAGED')) return UNAVAILABLE;
        throw e;
      }
      if (p.counted !== undefined) counts.set(key, p.counted);
      if (p.rows.length === 0 && query.offset < p.total) {
        return reply(500, 'row_too_large', `Row ${query.offset} of this query is larger than 1 MB, so it cannot be answered here. Ask from offset ${query.offset + 1} to pass it.`);
      }
      return ok(p);
    } finally {
      release();
    }
  }

  return { terms, answer, stats };
}

// ── the agent's datasets, as the runtime serves them ───────────────────────────────────────────────────────────────

/**
 * A small file, parsed again only when it changes (size, mtime, inode); null when it could not be read: absent, or
 * `parse` threw. A failure is never kept (2B fix wave 2, N2): the next read tries again.
 */
function fileReader(parse) {
  const kept = new Map();
  return (p) => {
    let st;
    try { st = fs.statSync(p); } catch { kept.delete(p); return null; }
    if (!st.isFile()) return null;
    const key = `${st.size}:${st.mtimeMs}:${st.ino}`;
    const hit = kept.get(p);
    if (hit && hit.key === key) return hit.value;
    let value;
    try { value = parse(fs.readFileSync(p)); } catch { kept.delete(p); return null; }
    kept.set(p, { key, value });
    return value;
  };
}

/** The published catalog's records by id (the exact bytes whose hash is on chain); throws when it does not validate. */
const readCatalog = (agentDir) => (bytes) => {
  const records = catalogRecords(agentDir, bytes);
  if (!records) throw new Error('the catalog does not validate');
  return records;
};

/** What could not be read: neither there nor gone (2B fix wave 2, N2). */
const UNREADABLE = Object.freeze({ unreadable: true });

/**
 * agent-config.json's datasets by id: the status (default active). Throws when the list itself cannot be trusted to say
 * what is absent: not an object, `datasets` not a list, or an entry with no id (a typo: which dataset it is, is not
 * known). An entry with another status is UNREADABLE. A config with no `datasets` declares none.
 */
const readLocal = (bytes) => {
  const cfg = JSON.parse(bytes.toString('utf8'));
  if (!isPlainObject(cfg) || (cfg.datasets !== undefined && !Array.isArray(cfg.datasets))) throw new Error('no datasets list');
  const out = new Map();
  for (const d of cfg.datasets || []) {
    if (!d || typeof d.id !== 'string') throw new Error('a datasets entry with no id');
    if (out.has(d.id)) continue;
    const status = d.status === undefined ? 'active' : d.status;
    out.set(d.id, status === 'active' || status === 'retired' ? { id: d.id, status } : UNREADABLE);
  }
  return out;
};

/**
 * One data agent's datasets. local(id): its own agent-config.json entry ({id, status}) or null — what the seller
 * declares (accept checks it). resolve(id): what a query is served from — the PUBLISHED record's fields and status, and
 * the copy of its edition (as the door serves a catalog dataset, design §3.5); retired when either says so, and then
 * without a file; null when either no longer has it as rows. Each is { unreadable: true } when a file it needs could not be
 * read, the copy too: the dataset is then neither served nor taken as gone (2B fix wave 2, N2).
 */
function agentDatasets(agentDir) {
  const catalog = fileReader(readCatalog(agentDir));
  const config = fileReader(readLocal);
  const local = (id) => {
    const m = config(path.join(agentDir, 'agent-config.json'));
    return m ? m.get(id) || null : UNREADABLE;
  };
  const published = (id) => {
    const m = catalog(catalogPathFor(agentDir));
    return m ? m.get(id) || null : UNREADABLE;
  };
  return {
    local,
    published,
    resolve(id) {
      const rec = published(id);
      const own = local(id);
      if ((rec && rec.unreadable) || (own && own.unreadable)) return UNREADABLE;
      // Published as a file now: the rows that were sold are no longer there.
      if (!rec || !own || rec.kind !== 'rows') return null;
      if (rec.status !== 'active' || own.status !== 'active') return { file: null, fields: rec.fields, status: 'retired' };
      let copy;
      try { copy = publishedCopy(agentDir, rec); } catch { return UNREADABLE; }
      return copy ? { file: copy.rowsFile, fields: rec.fields, status: 'active' } : UNREADABLE;
    },
  };
}

/** True when the agent's published catalog has an active dataset with contract terms (it sells data by contract). */
function sellsDataByContract(agentDir) {
  let records;
  try { records = readCatalog(agentDir)(fs.readFileSync(catalogPathFor(agentDir))); } catch { return false; } // asked again at each profile sync
  return [...records.values()].some((d) => d.status === 'active' && d.contractTerms !== undefined);
}

module.exports = {
  createDataHandler, agentDatasets, sellsDataByContract, readQuery, unservableReason,
  DATA_QUERY_PATH, QUERY_BODY_MAX, MAX_QUERY_ROWS, MAX_ANSWER_BYTES, QUERY_TIMEOUT_MS, GATE_WAIT_MS,
};
