'use strict';
/**
 * Stage 1D Task 6: the harness API (/v1/harness/*): the catalog, purchase requests, and the caller's own requests
 * and contracts.
 *
 * Every route here answers a harness token only, and only about that harness's own records: another harness's
 * request or contract is a 404, never a 403, so its existence does not leak. A request answers at once with
 * {requestId, state}; 1C's process runs after (the harness follows it by polling or by events, Task 7).
 *
 * Idempotency (R16): a request carries an idempotencyKey, kept per harness for 7 days. The same key with the same
 * body answers the same request (two at the same moment included: the second waits for the first); with a
 * different body it is a 409. `purpose` stays on this machine: it is never in any call to Junction41 (approvals
 * keeps it for the owner's queue only).
 *
 * Stage 2B Task 5: a harness buys a data contract on one dataset (kind 'data' with its datasetId, through the same
 * request and approvals) and queries it: POST /v1/harness/contracts/:id/query {where, q, offset} → {rows, total,
 * nextOffset}. The query runs on the contract's dataset; a body naming one is a 400. A query has no idempotency key: each
 * is a new query and a new charge, and 1C sends it once (its errors are mapped one by one: queryAnswer).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { KIND_OF_SERVICE, DISPUTABLE } = require('./access-contract-buyer');
const { KINDS } = require('./harness-buylist');
const { asHttp } = require('./harness-owner');
const { QUERY_BODY_MAX } = require('./contract-data-handler');
const { listingRefusal, datasetTerms } = require('./harness-approvals');
const { datasetCurrency } = require('./dataset-catalog');
const { warningFields } = require('./warning-mark');
const { datasetsSince, isDay } = require('./hire');
const { soldModes } = require('./contract-modes');
const { catalogOfSkills } = require('./door/skills');

const DEFAULT_DIR = () => path.join(os.homedir(), '.j41', 'dispatcher');
const IDEM_KEEP_MS = 7 * 24 * 3600 * 1000;
const KEY_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const Q_MAX = 200;
const DATASETS_Q_MAX = 100;
const httpErr = (status, code, message) => Object.assign(new Error(message), { status, code });
const guard = (fn) => async (ctx) => {
  try { return await fn(ctx); } catch (e) { throw asHttp(e); }
};

/** JSON with sorted keys: two bodies that differ only in key order are the same body. */
function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  return JSON.stringify(v === undefined ? null : v);
}

function createIdempotency({ dir = DEFAULT_DIR(), now = Date.now } = {}) {
  const FILE = path.join(dir, 'idempotency.json');
  // Review M8: maps with no prototype, so a key (or harness id) named __proto__ or constructor is an ordinary key.
  const table = () => Object.create(null);
  let keys = table();
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8')).keys || {};
    for (const h of Object.keys(raw)) keys[h] = Object.assign(table(), raw[h]);
  } catch { keys = table(); }
  const inflight = new Map();
  function save() {
    const t = now();
    for (const h of Object.keys(keys)) {
      for (const k of Object.keys(keys[h])) if (t - keys[h][k].at >= IDEM_KEEP_MS) delete keys[h][k];
      if (!Object.keys(keys[h]).length) delete keys[h];
    }
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${FILE}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ v: 1, keys }, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, FILE);
  }
  return {
    /**
     * Run `fn` once per (harness, key). A repeat with the same body answers {requestId, replay: true}; with another
     * body, 409. A call that failed (an error, no request) records nothing: the key can be used again.
     */
    async run(harnessId, key, body, fn) {
      const hash = crypto.createHash('sha256').update(canonical(body)).digest('hex');
      const slot = `${harnessId}\u0000${key}`;
      while (inflight.has(slot)) await inflight.get(slot).catch(() => {});
      const seen = keys[harnessId] && keys[harnessId][key];
      if (seen && now() - seen.at < IDEM_KEEP_MS) {
        if (seen.hash !== hash) throw httpErr(409, 'idempotency_conflict', 'This idempotencyKey was used with a different request');
        return { requestId: seen.requestId, replay: true };
      }
      const p = (async () => {
        const out = await fn();
        if (out && out.requestId) {
          keys[harnessId] = keys[harnessId] || table();
          keys[harnessId][key] = { hash, requestId: out.requestId, at: now() };
          save();
        }
        return out;
      })();
      inflight.set(slot, p);
      try { return await p; } finally { if (inflight.get(slot) === p) inflight.delete(slot); }
    },
  };
}

/** The caller, when it is a harness; the owner and anyone else get 403 here. */
function harnessOf(auth) {
  if (!auth || auth.role !== 'harness' || typeof auth.harnessId !== 'string' || !auth.harnessId) {
    throw httpErr(403, 'harness_only', 'This route takes a harness token');
  }
  return auth.harnessId;
}

/** The modes a harness can ask for now: those the terms name and contract-modes.js says are sold. The terms stay as published. */
const offeredModes = (terms) => (terms && Array.isArray(terms.modes) ? terms.modes.filter((m) => soldModes().includes(m)) : []);

function catalogView(s) {
  const terms = s.contractTerms && typeof s.contractTerms === 'object' ? s.contractTerms : null;
  const kind = KIND_OF_SERVICE[s.serviceType || 'agent'] || 'agent';
  const modes = offeredModes(terms);
  // What this dispatcher can buy now: a model listing with standing terms, without SovGuard (v2 is not built yet), that
  // names a mode sold now.
  const buyable = kind === 'model' && Boolean(s.termsHash) && terms !== null && s.sovguard !== true;
  return {
    listingId: s.id, name: s.name || null, seller: s.verusId || null, sellerName: s.qualifiedName || s.agentName || null, ...warningFields(s.warning), kind,
    modes, terms, termsHash: s.termsHash || null,
    price: s.price ?? null, currency: s.currency || null, sovguard: s.sovguard === true, models: Array.isArray(s.models) ? s.models : [],
    available: buyable && modes.length > 0,
    ...(buyable && !modes.length ? { reason: 'mode_not_sold' } : {}),
  };
}

/**
 * One dataset for sale (GET /v1/datasets, DatasetView) as a catalog item: the seller and its datasetId. 2B Task 5: it can
 * be bought (a data request naming it) when Junction41 has verified the seller's catalog record, the record carries data
 * contract terms that parse, with their hash, and its listing (`listing`: the services row, null when there is none,
 * undefined when it could not be read) passes the request's own checks (approvals' listingRefusal and datasetTerms, round
 * 1: the catalog never offers what a request is refused). Otherwise `reason` says why not.
 */
function datasetCatalogView(d, listing) {
  const terms = d.contractTerms && typeof d.contractTerms === 'object' ? d.contractTerms : null;
  const pricing = d.pricing && typeof d.pricing === 'object' ? d.pricing : {};
  const q = { kind: 'data', seller: d.seller, datasetId: d.datasetId, listingId: d.serviceId };
  let reason = null;
  if (d.catalogState !== 'verified') reason = 'catalog_not_verified';
  else if (typeof d.serviceId !== 'string' || !d.serviceId || datasetTerms(q, d).refuse) reason = 'no_contract_terms';
  else if (listing === undefined) reason = 'listing_unreadable';
  else reason = listingRefusal(q, listing, { sovguard: true });
  const modes = offeredModes(terms);
  if (reason === null && !modes.length) reason = 'mode_not_sold';
  return {
    listingId: d.serviceId || null, datasetId: d.datasetId, name: d.title || null, seller: d.seller || null, sellerName: d.sellerName || null, ...warningFields(d.warning),
    kind: 'data', modes, terms, termsHash: d.contractTermsHash || null,
    price: pricing.amount ?? null, currency: datasetCurrency(d), unit: 'row', rows: d.rows ?? null,
    fields: Array.isArray(d.fields) ? d.fields : [], sovguard: false, models: [],
    available: reason === null,
    ...(reason === null ? {} : { reason }),
  };
}

function contractView(c, req) {
  const L = c.ledger || {};
  return {
    localId: c.nonce, id: c.id || null, requestId: req.id, alias: req.alias || null, state: c.state || null, step: c.step || null,
    outcome: c.outcome || null, outcomeReason: c.outcomeReason || null, seller: c.seller, listingId: c.listing,
    // 2B Task 5: a contract is a model or a data contract; a data contract is on one dataset.
    kind: c.kind || 'model', datasetId: c.kind === 'data' ? c.datasetId || null : null, mode: c.mode,
    term: c.term ?? null, budget: c.budget, balance: L.balance ?? null, deposits: L.deposits ?? null, low: L.low === true,
    paused: c.paused ? { reason: c.paused.reason || null } : null,
  };
}

// ── 2B Task 5: a query on a data contract ─────────────────────────────────────────────────────────────────────────
const QUERY_KEYS = ['where', 'q', 'offset'];
/** A seller's refusal passed to the harness as it is (its status and reason); any other refusal status is the seller's fault. */
const PASS_REFUSALS = new Set([409, 429, 503]);
/** 1C's answers to a query that are the seller's failure, not the harness's: 502 with 1C's code. */
const UPSTREAM = new Set(['row_too_large', 'query_failed', 'no_receipt', 'bad_answer', 'bad_response', 'no_answer']);
/** 1C pauses for a receipt it does not accept: DISPUTABLE (receipt_result_hash, receipt_units, …) and settle's others. */
const PAUSES = new Set([...DISPUTABLE, 'checkpoint_price', 'canary']);
const REASON_RE = /^[a-z][a-z0-9_]{0,47}$/;

/**
 * 1C's error for one query (fleet.queryContract), as the harness's answer. Each is mapped on purpose; anything else is a
 * 502 no_answer with no detail (the detail goes to the log).
 *   bad_query 400; no_credit 402 (top up or end: Junction41 suspends only at 0); request_too_large 413;
 *   contract_paused, not_active, not_data 409; a pause reason (this query's receipt) 409 contract_paused {reason};
 *   refused 409/429/503 as the seller said (dataset_busy, dataset_unavailable, busy, contract_suspended, …) with its
 *   Retry-After; refused with any other status 502 {its reason}; dataset_retired and dataset_too_large 410 (the seller
 *   ends the contract); query_timeout 504;
 *   row_too_large, query_failed, no_receipt, bad_answer, bad_response, no_answer 502; unknown_contract 404.
 */
function queryAnswer(e, log) {
  const code = e && typeof e.code === 'string' ? e.code : null;
  const msg = (m) => String(m || '').slice(0, 300);
  const out = (status, c, error, extra = {}, headers = {}) => ({ status, headers, body: { error, code: c, ...extra } });
  const retry = (sec) => (Number.isInteger(sec) && sec > 0 ? { body: { retryAfter: sec }, headers: { 'Retry-After': String(sec) } } : { body: {}, headers: {} });
  if (code === 'bad_query') return out(400, 'bad_query', msg(e.message));
  if (code === 'no_credit') return out(402, 'no_credit', 'The contract has no credit for another query: top it up or end it');
  if (code === 'request_too_large') return out(413, 'request_too_large', msg(e.message));
  if (code === 'contract_paused' || code === 'not_active' || code === 'not_data') return out(409, code, msg(e.message));
  if (code && (PAUSES.has(code) || /^receipt_/.test(code))) {
    return out(409, 'contract_paused', `The seller's receipt for this query is not one the buyer accepts: the contract is paused (${code})`, { reason: code });
  }
  if (code === 'refused') {
    const reason = typeof e.reason === 'string' && REASON_RE.test(e.reason) ? e.reason : 'refused';
    const r = retry(e.retryAfter);
    if (PASS_REFUSALS.has(e.status)) return out(e.status, reason, `The seller refused the query: ${reason}`, r.body, r.headers);
    return out(502, reason, `The seller refused the query: ${reason}`);
  }
  if (code === 'dataset_retired' || code === 'dataset_too_large') return out(410, code, msg(e.message));
  if (code === 'query_timeout') return out(504, 'query_timeout', msg(e.message));
  if (code && UPSTREAM.has(code)) return out(502, code, msg(e.message));
  if (code === 'unknown_contract') return out(404, 'not_found', 'No such contract');
  log(`[harness] data query failed: ${e && e.message}`);
  return out(502, 'no_answer', 'The query did not complete');
}

/** Where a page of the catalog goes on, in the two lists it is made of: undefined or '' from the start, null where one is at its end. */
function cursorOf(raw) {
  if (raw === null) return {};
  try {
    const { services, datasets, skills } = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if ((services === null || /^\d{1,9}$/.test(services)) && (datasets === null || (typeof datasets === 'string' && datasets.length <= 1000)) && (skills == null || (typeof skills === 'string' && skills.length <= 1000))) return { services, datasets, skills };
  } catch { /* none of ours */ }
  throw httpErr(400, 'bad_request', 'cursor is what `next` was in the answer before');
}

/** 2B Task 5 (round 1): a dataset's listing, read for the catalog, is kept this long; a failed read is not kept. */
const LISTING_TTL_MS = 60_000;
const LISTINGS_KEPT = 1000;
const LISTING_READS = 8;

/**
 * `purchaseOf(entry, listing)`: what the local door says of an entry of the catalog as a single purchase (src/door/routes.js); without it
 * the entries say nothing about that.
 */
function harnessRoutes({ approvals, fleet, publicClient, idempotency, purchaseOf = null, warnings = null, log = () => {}, now = Date.now }) {
  const notFound = (what) => httpErr(404, 'not_found', `No such ${what}`);
  /**
   * The services rows of these listing ids (null: none; undefined: not read), at most LISTING_READS at a time, each kept a
   * minute: the catalog checks a dataset's listing as a request does without reading it on every catalog call.
   */
  const listings = new Map();
  async function listingsOf(ids) {
    const out = new Map();
    const todo = [];
    for (const id of new Set(ids)) {
      const hit = listings.get(id);
      if (hit && now() - hit.at < LISTING_TTL_MS) out.set(id, hit.listing);
      else todo.push(id);
    }
    const next = async () => {
      for (let id = todo.shift(); id !== undefined; id = todo.shift()) {
        try {
          const listing = (await publicClient.getService(id)) || null;
          if (listings.size >= LISTINGS_KEPT) listings.clear();
          listings.set(id, { at: now(), listing });
          out.set(id, listing);
        } catch (e) {
          out.set(id, undefined);
          log(`[harness] catalog: listing ${String(id).slice(0, 40)} not read: ${e && e.message}`);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(LISTING_READS, todo.length) }, next));
    return out;
  }
  /** The caller's contract by localId or Junction41 id, with its request; 404 for anyone else's. */
  function ownContract(harnessId, id) {
    const key = String(id || '');
    const c = fleet.listContracts().find((x) => x.nonce === key || (x.id && x.id === key));
    const req = c && approvals.forContract(c.nonce);
    if (!c || !req || req.harnessId !== harnessId) throw notFound('contract');
    return { c, req };
  }
  const withPurchase = (entry, listing) => (purchaseOf ? { ...entry, purchase: purchaseOf(entry, listing) } : entry);
  const answer = (r) => ({ requestId: r.id, state: r.state, ...(r.reason ? { reason: r.reason } : {}) });
  return [
    {
      method: 'GET', path: '/v1/harness/catalog', handler: guard(async ({ auth, url }) => {
        harnessOf(auth);
        const kind = url.searchParams.get('kind');
        if (kind && !KINDS.includes(kind)) throw httpErr(400, 'bad_request', `kind is one of ${KINDS.join(', ')}`);
        const q = String(url.searchParams.get('q') || '').slice(0, Q_MAX);
        // `since` is about the day of a dataset's edition, so with it there are only datasets.
        const since = url.searchParams.get('since');
        if (since !== null && (!isDay(since) || (kind && kind !== 'data'))) throw httpErr(400, 'bad_request', 'since is a day like 2026-12-31, and for data only');
        const at = cursorOf(url.searchParams.get('cursor'));
        const next = {};
        let data = [];
        let datasetsUnavailable = false;
        let skillsUnavailable = false;
        if (kind !== 'data' && kind !== 'skill' && since === null && at.services !== null) {
          const res = await publicClient.getServices({ ...(q ? { q } : {}), ...(at.services ? { offset: Number(at.services) } : {}), limit: 100 });
          const list = Array.isArray(res) ? res : res && Array.isArray(res.data) ? res.data : [];
          next.services = res?.meta?.hasMore && list.length ? String(Number(at.services ?? 0) + list.length) : null;
          // A dataset listing is offered as its datasets (below), not as the listing. So is one of skills, which is of the same type.
          data = list.map((s) => withPurchase(catalogView(s), s)).filter((s) => s.kind !== 'data' && (!kind || s.kind === kind));
        }
        if ((!kind || kind === 'data') && at.datasets !== null) {
          // GET /v1/datasets takes a q of at most 100 characters (a longer one is a 400).
          const dq = q.slice(0, DATASETS_Q_MAX);
          let res = null;
          try {
            res = await datasetsSince(publicClient, { ...(dq ? { q: dq } : {}), ...(at.datasets ? { cursor: at.datasets } : {}), limit: 100 }, since);
            next.datasets = res?.nextCursor || null;
          } catch (err) {
            // Task 8 fix round 1: the datasets' own limit or timeout does not take the other items with it; the
            // whole catalog says they are missing. kind=data asked for them only, so it fails.
            if (kind === 'data') throw err;
            datasetsUnavailable = true;
            next.datasets = at.datasets ?? ''; // the next page asks for them again
          }
          const list = (res && Array.isArray(res.data) ? res.data : []).filter((d) => d && typeof d.datasetId === 'string');
          const rows = await listingsOf(list.map((d) => d.serviceId).filter((id) => typeof id === 'string' && id));
          data = data.concat(list.map((d) => withPurchase(datasetCatalogView(d, rows.get(d.serviceId)), rows.get(d.serviceId))));
        }
        if ((!kind || kind === 'skill') && since === null && at.skills !== null && purchaseOf) {
          const skills = await catalogOfSkills(publicClient, { q: q.slice(0, DATASETS_Q_MAX), cursor: at.skills, isOnly: kind === 'skill' });
          ({ next: next.skills, isAway: skillsUnavailable } = skills);
          data = data.concat(skills.entries.map((s) => withPurchase({ ...s, ...warningFields(s.warning) }))); // the card of a skill has none
        }
        const notSaid = data.filter((e) => e.warningUnknown && e.seller);
        const noted = notSaid.length ? await warnings?.of(notSaid.map((e) => e.seller)) : null; // one question for the whole page
        data = data.map(({ warningUnknown, ...e }) => (warningUnknown ? { ...e, ...warningFields(e.seller ? noted?.get(e.seller) : null) } : e));
        const isMore = Object.values(next).some((c) => c !== null);
        return { status: 200, body: { data, next: isMore ? Buffer.from(JSON.stringify({ services: next.services ?? null, datasets: next.datasets ?? null, skills: next.skills ?? null })).toString('base64url') : null, ...(datasetsUnavailable ? { datasetsUnavailable: true } : {}), ...(skillsUnavailable ? { skillsUnavailable: true } : {}) } };
      }),
    },
    {
      method: 'POST', path: '/v1/harness/requests', handler: guard(async ({ auth, body }) => {
        const harnessId = harnessOf(auth);
        const { idempotencyKey, ...rest } = body && typeof body === 'object' ? body : {};
        if (typeof idempotencyKey !== 'string' || !KEY_RE.test(idempotencyKey)) {
          throw httpErr(400, 'bad_request', 'idempotencyKey is 1–128 letters, digits, dot, colon, dash or underscore');
        }
        const out = await idempotency.run(harnessId, idempotencyKey, rest, () => approvals.submit(harnessId, rest));
        if (out.replay) {
          const r = approvals.get(out.requestId);
          return { status: 200, body: { data: r ? answer(r) : { requestId: out.requestId, state: null } } };
        }
        return { status: 200, body: { data: out } };
      }),
    },
    {
      method: 'GET', path: '/v1/harness/requests/:id', handler: guard(({ auth, params }) => {
        const harnessId = harnessOf(auth);
        const r = approvals.get(params.id);
        if (!r || r.harnessId !== harnessId) throw notFound('request');
        return { status: 200, body: { data: r } };
      }),
    },
    {
      method: 'GET', path: '/v1/harness/contracts', handler: guard(({ auth }) => {
        const harnessId = harnessOf(auth);
        const data = [];
        for (const c of fleet.listContracts()) {
          const req = approvals.forContract(c.nonce);
          if (req && req.harnessId === harnessId) data.push(contractView(c, req));
        }
        return { status: 200, body: { data } };
      }),
    },
    {
      method: 'GET', path: '/v1/harness/contracts/:id', handler: guard(({ auth, params }) => {
        const { c, req } = ownContract(harnessOf(auth), params.id);
        return { status: 200, body: { data: contractView(c, req) } };
      }),
    },
    {
      // 1F: the harness rates its own contract, 1 to 5 (the review is signed and sent by 1C, once).
      method: 'POST', path: '/v1/harness/contracts/:id/rating', handler: guard(async ({ auth, params, body }) => {
        const { c } = ownContract(harnessOf(auth), params.id);
        const rating = body ? body.rating : undefined;
        if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw httpErr(400, 'bad_rating', 'A rating is a whole number from 1 to 5');
        return { status: 200, body: { data: await fleet.rateContract(c.nonce, rating) } };
      }),
    },
    {
      // 2B Task 5: one query on the harness's own data contract, on that contract's dataset. No idempotency key: each
      // call is one query, sent once.
      method: 'POST', path: '/v1/harness/contracts/:id/query', handler: guard(async ({ auth, params, body }) => {
        const { c } = ownContract(harnessOf(auth), params.id);
        if (c.kind !== 'data') throw httpErr(409, 'not_data', 'Only a data contract is queried');
        if (c.paused || c.state === 'paused') {
          const reason = c.paused && typeof c.paused.reason === 'string' ? c.paused.reason : null;
          return { status: 409, body: { error: 'The contract is paused: the owner decides how it goes on', code: 'contract_paused', ...(reason ? { reason } : {}) } };
        }
        if (c.step !== 'done' || c.outcome !== 'active' || c.state !== 'active') {
          throw httpErr(409, 'not_active', `The contract is not active (${String(c.state || c.step || 'unknown').slice(0, 32)})`);
        }
        const b = body && typeof body === 'object' ? body : {};
        if ('dataset' in b || 'datasetId' in b) throw httpErr(400, 'bad_query', 'A query names no dataset: it runs on the contract\'s dataset.');
        const extra = Object.keys(b).find((k) => !QUERY_KEYS.includes(k));
        if (extra !== undefined) throw httpErr(400, 'bad_query', `A query is {where, q, offset}, not ${String(extra).slice(0, 32)}`);
        const query = {};
        for (const k of QUERY_KEYS) if (b[k] !== undefined) query[k] = b[k];
        if (Buffer.byteLength(JSON.stringify(query)) > QUERY_BODY_MAX) throw httpErr(400, 'bad_query', `A query is at most ${QUERY_BODY_MAX} bytes`);
        let a;
        try {
          a = await fleet.queryContract(c.nonce, query);
        } catch (e) {
          return queryAnswer(e, log);
        }
        return { status: 200, body: { data: { rows: a.rows, total: a.total, nextOffset: a.nextOffset } } };
      }),
    },
    {
      // A sovagent's work is bought and followed as a purchase (src/door/routes.js).
      method: 'GET', path: '/v1/harness/jobs/:id', handler: guard(({ auth }) => {
        harnessOf(auth);
        throw httpErr(404, 'not_available', 'A sovagent is hired with POST /v1/harness/purchases, and its work is followed at GET /v1/harness/purchases/:id');
      }),
    },
  ];
}

module.exports = { harnessRoutes, createIdempotency, harnessOf, canonical, catalogView, datasetCatalogView, queryAnswer, IDEM_KEEP_MS };
