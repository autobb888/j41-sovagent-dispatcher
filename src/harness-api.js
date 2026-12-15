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
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { KIND_OF_SERVICE } = require('./access-contract-buyer');
const { KINDS } = require('./harness-buylist');
const { asHttp } = require('./harness-owner');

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

function catalogView(s) {
  const terms = s.contractTerms && typeof s.contractTerms === 'object' ? s.contractTerms : null;
  const kind = KIND_OF_SERVICE[s.serviceType || 'agent'] || 'agent';
  return {
    listingId: s.id, name: s.name || null, seller: s.verusId || null, sellerName: s.qualifiedName || s.agentName || null, kind,
    modes: terms && Array.isArray(terms.modes) ? terms.modes : [], terms, termsHash: s.termsHash || null,
    price: s.price ?? null, currency: s.currency || null, sovguard: s.sovguard === true, models: Array.isArray(s.models) ? s.models : [],
    // What this dispatcher can buy now: a model listing with standing terms, without SovGuard (v2 is not built yet).
    available: kind === 'model' && Boolean(s.termsHash) && terms !== null && s.sovguard !== true,
  };
}

// Stage 2A Task 8: data is offered per dataset; buying data through a contract arrives with plan 2B (Task 5 there).
const DATA_NOT_YET = 'data contracts arrive in stage 2B';

/** One dataset for sale (GET /v1/datasets, DatasetView) as a catalog item: the seller and its datasetId. */
function datasetCatalogView(d) {
  const terms = d.contractTerms && typeof d.contractTerms === 'object' ? d.contractTerms : null;
  const pricing = d.pricing && typeof d.pricing === 'object' ? d.pricing : {};
  return {
    listingId: d.serviceId || null, datasetId: d.datasetId, name: d.title || null, seller: d.seller || null, sellerName: d.sellerName || null,
    kind: 'data', modes: terms && Array.isArray(terms.modes) ? terms.modes : [], terms, termsHash: d.contractTermsHash || null,
    price: pricing.amount ?? null, currency: pricing.currency || null, unit: 'row', rows: d.rows ?? null,
    fields: Array.isArray(d.fields) ? d.fields : [], sovguard: false, models: [],
    available: false, reason: DATA_NOT_YET,
  };
}

function contractView(c, req) {
  const L = c.ledger || {};
  return {
    localId: c.nonce, id: c.id || null, requestId: req.id, alias: req.alias || null, state: c.state || null, step: c.step || null,
    outcome: c.outcome || null, outcomeReason: c.outcomeReason || null, seller: c.seller, listingId: c.listing, mode: c.mode,
    term: c.term ?? null, budget: c.budget, balance: L.balance ?? null, deposits: L.deposits ?? null, low: L.low === true,
    paused: c.paused ? { reason: c.paused.reason || null } : null,
  };
}

function harnessRoutes({ approvals, fleet, publicClient, idempotency }) {
  const notFound = (what) => httpErr(404, 'not_found', `No such ${what}`);
  /** The caller's contract by localId or Junction41 id, with its request; 404 for anyone else's. */
  function ownContract(harnessId, id) {
    const key = String(id || '');
    const c = fleet.listContracts().find((x) => x.nonce === key || (x.id && x.id === key));
    const req = c && approvals.forContract(c.nonce);
    if (!c || !req || req.harnessId !== harnessId) throw notFound('contract');
    return { c, req };
  }
  const answer = (r) => ({ requestId: r.id, state: r.state, ...(r.reason ? { reason: r.reason } : {}) });
  return [
    {
      method: 'GET', path: '/v1/harness/catalog', handler: guard(async ({ auth, url }) => {
        harnessOf(auth);
        const kind = url.searchParams.get('kind');
        if (kind && !KINDS.includes(kind)) throw httpErr(400, 'bad_request', `kind is one of ${KINDS.join(', ')}`);
        const q = String(url.searchParams.get('q') || '').slice(0, Q_MAX);
        let data = [];
        let datasetsUnavailable = false;
        if (kind !== 'data') {
          const res = await publicClient.getServices({ ...(q ? { q } : {}), limit: 100 });
          const list = Array.isArray(res) ? res : res && Array.isArray(res.data) ? res.data : [];
          // A dataset listing is offered as its datasets (below), not as the listing.
          data = list.map(catalogView).filter((s) => s.kind !== 'data' && (!kind || s.kind === kind));
        }
        if (!kind || kind === 'data') {
          // GET /v1/datasets takes a q of at most 100 characters (a longer one is a 400).
          const dq = q.slice(0, DATASETS_Q_MAX);
          let res = null;
          try {
            res = await publicClient.getDatasets({ ...(dq ? { q: dq } : {}), limit: 100 });
          } catch (err) {
            // Task 8 fix round 1: the datasets' own limit or timeout does not take the other items with it; the
            // whole catalog says they are missing. kind=data asked for them only, so it fails.
            if (kind === 'data') throw err;
            datasetsUnavailable = true;
          }
          const list = res && Array.isArray(res.data) ? res.data : [];
          data = data.concat(list.filter((d) => d && typeof d.datasetId === 'string').map(datasetCatalogView));
        }
        return { status: 200, body: { data, ...(datasetsUnavailable ? { datasetsUnavailable: true } : {}) } };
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
      // Sovagent jobs through the harness API come in stage 4.
      method: 'GET', path: '/v1/harness/jobs/:id', handler: guard(({ auth }) => {
        harnessOf(auth);
        throw httpErr(404, 'not_available', 'Sovagent jobs through the harness API arrive in a later stage');
      }),
    },
  ];
}

module.exports = { harnessRoutes, createIdempotency, harnessOf, canonical, catalogView, datasetCatalogView, IDEM_KEEP_MS };
