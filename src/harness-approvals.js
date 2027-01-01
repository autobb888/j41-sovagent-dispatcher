'use strict';
/**
 * Stage 1D Task 4: the approval queue and the audit log (spec §5.3; map §3.5; I11; R4; I15; M9).
 *
 * A harness's purchase request is decided by its buy list (src/harness-buylist.js): a deny rule refuses it, an allow
 * rule starts it, anything else waits here for the owner. Requests are files, ~/.j41/dispatcher/requests/<id>.json
 * (0600), written before each step they lead to, so a restart picks every one up where it stood:
 *
 *   pending_approval → approved → in_progress → active
 *                    ↘ refused / expired           ↘ refused (1C's outcome code) / pending_approval (binding_mismatch)
 *
 * `approved` holds the localId 1C will use: 1C's requestContract is idempotent on it, so an approval that crashed
 * before 1C stored it is asked again at start with the same localId and never buys twice (I11).
 * The approval's binding is the catalog's {termsHash, payAddress} taken when the request arrived (I7, R11); the spend
 * gate still applies inside 1C, and an approval never passes it.
 *
 * Paused contracts are queued as pause cases, with the seller's public record (R4, I15), for the owner to resume,
 * resume from a checkpoint, or end.
 *
 * Stage 2B Task 5: a request is for a model or a data contract. A data request names one dataset of the seller's catalog
 * (datasetId, required; a request of another kind naming one is a 400) and is priced and bound by that dataset's record
 * at Junction41 (GET /v1/datasets/:seller/:datasetId), never the listing's services row. Data contract terms do not carry
 * the dataset id, so two datasets of one seller with the same terms share a termsHash: the binding also names the dataset
 * it was read from (binding.datasetId), 1C is asked for exactly that dataset with the kind named (never its default), and a
 * request whose dataset is not the approved one, or whose localId 1C holds on another dataset or kind, is refused
 * binding_mismatch before 1C is asked.
 *
 * Every decision goes on audit.jsonl, a hash chain (each line names the sha256 of the line before), with audit.head
 * naming the last line so a cut tail is seen too. `purpose` never leaves the dispatcher (R13): it is not in the log,
 * never sent to 1C or Junction41, and shown to the owner only escaped as text (M9).
 *
 * The running dispatcher owns the queue: the owner routes below and the CLI (through them) are its only writers.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { matchRule, bindingFor, sats, isAmount, KINDS, MODES, ONCE } = require('./harness-buylist');
const { feeOf, unknownPayments, RESOLUTIONS, DISPUTABLE, sellerCountGap, KIND_OF_SERVICE } = require('./access-contract-buyer');
const { CLOSE_AFTER_S } = require('./access-contract-seller');
const { DATASET_ID_RE } = require('./dataset-filter');
const { datasetCurrency } = require('./dataset-catalog');
const { soldModes, modeSold, soldText, notSoldCode, saysNotSold, modeNotSold } = require('./contract-modes');
const { idOf: reviewIdOf, isReview } = require('./door/reviews');
const { workOrUse } = require('./door/access');
const { readersOfPurchase } = require('./door/terms');
const { doorNumber, doorTime } = require('./junction41-rules');
const { changeLines } = require('./order-facts');
const { parseContractTerms } = require('@junction41/sovagent-sdk/dist/contracts/terms.js');
const { marked: inFence } = require('./untrusted');
const { markOf, markOrNotSaid, nowOr, runByWith, runnerLines, warningFields } = require('./warning-mark');

const DEFAULT_DIR = () => path.join(os.homedir(), '.j41', 'dispatcher');
const EXPIRE_MS = doorTime('yes'); // the same for a contract as for a single purchase
const PENDING_MAX = doorNumber('waiting');
const PURPOSE_MAX = doorNumber('purpose');
const KEEP_DONE_MS = 30 * 24 * 60 * 60 * 1000;
const SWEEP_EVERY_MS = 60 * 1000;
const I_ADDR = /^i[1-9A-HJ-NP-Za-km-z]{25,40}$/;
const HEX64 = /^[0-9a-f]{64}$/;
/** 2B Task 5: the kinds this dispatcher buys (compute and agent wait). */
const BUYABLE = ['model', 'data'];
/** A dataset a data request may name: the catalog's id rule, and never "-" (the contract text's "no dataset"). */
const datasetIdOk = (v) => typeof v === 'string' && DATASET_ID_RE.test(v) && v !== '-';
const ALIAS_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
/**
 * Request states that hold their alias (M9): being bought; an `active` one holds it while its contract is live. A
 * request waiting for the owner holds none: approving it checks again, so two live chains never share an alias.
 */
const ALIAS_HOLDS = ['approved', 'in_progress'];

/** A listing's model names (Task 8: an alias's /v1/models lists them): at most 16 strings of 1–128 characters. */
const modelsOf = (listing) => (Array.isArray(listing && listing.models) ? listing.models : [])
  .filter((m) => typeof m === 'string' && m.length > 0 && m.length <= 128).slice(0, 16);

/** A listing's default alias (Task 6): its first model's name, else its own name, as an alias; else `default`. */
function defaultAlias(listing) {
  const m = listing && Array.isArray(listing.models) ? listing.models[0] : null;
  const first = typeof m === 'string' ? m : m && typeof m === 'object' ? String(m.id || m.name || '') : '';
  for (const raw of [first, (listing && listing.name) || '']) {
    const a = String(raw).toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, 64).replace(/-+$/, '');
    if (ALIAS_RE.test(a)) return a;
  }
  return 'default';
}
const ZERO = '0'.repeat(64);
const DONE = new Set(['active', 'refused', 'expired']);

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const httpErr = (status, code, message) => Object.assign(new Error(message), { status, code });

/** Text for an HTML page: the owner sees a purpose or a listing name as text, never as markup (M9). */
/**
 * 2B Task 5: why a request `q` {kind, seller, listingId} cannot be bought on `listing` (its services row; null if
 * Junction41 has none), or null. `sovguard`: a listing that needs SovGuard is refused here (a request's order: before
 * its terms are read). Shared with the catalog (harness-api.js), so the catalog never offers what a request is refused.
 */
function listingRefusal(q, listing, { sovguard = false } = {}) {
  if (!listing) return 'kind_not_available';
  // Junction41 takes the seller from the listing: a request naming another seller is refused before any rule sees it.
  if (listing.verusId !== q.seller) return 'seller_mismatch';
  if (sovguard && listing.sovguard === true) return 'sovguard_v2_unavailable';
  if (q.kind === 'data' && (KIND_OF_SERVICE[listing.serviceType || 'agent'] || 'agent') !== 'data') return 'kind_not_available';
  return null;
}

/**
 * 2B Task 5: a data request's dataset record `d` (GET /v1/datasets/:seller/:datasetId) checked against the request:
 * {terms} (parsed data terms) or {refuse}. Shared with the catalog, as listingRefusal.
 */
function datasetTerms(q, d) {
  if (!d || d.seller !== q.seller || d.datasetId !== q.datasetId) return { refuse: 'kind_not_available' };
  if (d.serviceId !== q.listingId) return { refuse: 'invalid_request' };
  let terms = null;
  try { terms = d.contractTerms == null ? null : parseContractTerms(d.contractTerms, 'data'); } catch { terms = null; }
  if (!terms || !HEX64.test(String(d.contractTermsHash || ''))) return { refuse: 'kind_not_available' };
  return { terms };
}

function escapeText(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

/** The same text again, for a screen that shows it as text and nothing else. */
const unescapeText = (s) => String(s ?? '').replace(/&(?:lt|gt|quot|#39|amp);/g, (e) => ({ '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&amp;': '&' }[e]));

function amount(satoshis) {
  const s = BigInt(satoshis);
  const i = s / 100000000n;
  const f = s % 100000000n;
  return f === 0n ? `${i}` : `${i}.${f.toString().padStart(8, '0').replace(/0+$/, '')}`;
}

function writeAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * Check the audit chain in `dir`: every line's prevHash is the sha256 of the line before (the first names 64 zeros),
 * and audit.head names the last line. Returns {ok, lines} or {ok: false, line, reason} (line: 1-based, the one that
 * was changed or the last one present).
 */
function verifyAuditLog(dir = DEFAULT_DIR()) {
  const file = path.join(dir, 'audit.jsonl');
  let raw = '';
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code !== 'ENOENT') return { ok: false, line: 0, reason: e.message }; }
  const lines = raw.split('\n').filter((l) => l !== '');
  let prev = ZERO;
  for (let i = 0; i < lines.length; i += 1) {
    let entry;
    try { entry = JSON.parse(lines[i]); } catch { return { ok: false, line: i + 1, reason: 'not JSON' }; }
    if (entry.prevHash !== prev) return { ok: false, line: Math.max(1, i), reason: 'the line before was changed' };
    prev = sha256(lines[i]);
  }
  let head = null;
  try { head = JSON.parse(fs.readFileSync(path.join(dir, 'audit.head'), 'utf8')); } catch { /* none */ }
  if (lines.length === 0 && !head) return { ok: true, lines: 0 };
  // The head names the last line's hash: a cut tail or an edited last line changes it (its line count is for people).
  if (head && head.hash === prev) return { ok: true, lines: lines.length };
  // Review M4: a crash between appending a line and writing the head leaves the head one line behind, on the line the
  // last one chains from (checked above). That window is read as such; anything else is not.
  const beforeLast = lines.length >= 2 ? sha256(lines[lines.length - 2]) : ZERO;
  if (lines.length >= 1 && (head ? head.hash : ZERO) === beforeLast) return { ok: true, lines: lines.length, headLag: 1 };
  return { ok: false, line: lines.length, reason: 'the head does not name the last line' };
}

/**
 * Fix round 3 (W3): when the seller of a bought contract last answered on it ({at, in seconds, text}). What it said then is
 * all that the buyer knows: nothing has asked it since.
 */
function lastAnswered(c) {
  const heard = c.ledger && c.ledger.heardAt;
  const at = Number.isInteger(heard) ? heard : c.refusing.unconfirmedSince;
  return { at, text: `when it last answered (${new Date(at * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC)` };
}

/**
 * Fix round 2 (W3): a seller whose Verus node does not show a payment of this buyer's leaves every new request of that
 * buyer unanswered (access-contract-seller.js), also once the contract the payment was for is over. `records`: one buyer's
 * contracts. What the owner is told of it: {txids, since, text}, or null when no payment to this seller stood unconfirmed
 * at its last answer, or it has taken a request since that it would have left unanswered.
 */
function unconfirmedWith(records, seller) {
  const its = records.filter((c) => c && c.seller === seller);
  const c = its.find((x) => x.refusing && Number.isInteger(x.refusing.unconfirmedSince));
  if (!c) return null;
  const since = c.refusing.unconfirmedSince;
  if (its.some((x) => x.outcome === 'active' && x.postedAt > since + CLOSE_AFTER_S)) return null;
  const txids = [c.txid, ...(c.topups || []).map((t) => t && t.txid)].filter(Boolean);
  return {
    txids, since,
    text: `The Verus node that the seller's computer asks has not confirmed your payment (${txids.join(', ')}) for contract ${c.id}: so it was ${lastAnswered(c).text}. Until it does, that seller leaves your new requests unanswered, and they end seller_unavailable. `
      + 'Junction41 has that payment: do not pay again.',
  };
}

function createApprovals({
  dir = DEFAULT_DIR(), buyer, client, buylists, ruleSpend, emit = () => {}, now = Date.now, harnessName = () => null,
  log = (m) => console.log(m),
  // The agent a harness buys as: an id, null (none can be named: refused), or undefined (not tracked: 1C's default).
  buyerAgentOf = () => undefined,
  // Whether a contract (its localId) is still live: an `active` request holds its alias only while it is.
  contractLive = () => true,
  // Review I7: whether a harness is revoked: it buys, renews and is approved nothing more.
  harnessRevoked = () => false,
  // The purchases of the local door that wait for a yes (src/door): they stand in the same queue. null where there is no door.
  purchases = () => null,
} = {}) {
  if (!buyer || !client || !buylists || !ruleSpend) throw new Error('createApprovals needs buyer, client, buylists and ruleSpend');
  const REQ_DIR = path.join(dir, 'requests');
  const PAUSE_DIR = path.join(dir, 'pauses');
  const AUDIT = path.join(dir, 'audit.jsonl');
  const HEAD = path.join(dir, 'audit.head');
  const iso = (ms = now()) => new Date(ms).toISOString();

  const reqs = new Map();
  const byLocal = new Map();
  const pauses = new Map();
  let timer = null;

  function loadDir(d, into) {
    let names = [];
    try { names = fs.readdirSync(d).filter((n) => n.endsWith('.json')); } catch { return; }
    for (const n of names) {
      try { const r = JSON.parse(fs.readFileSync(path.join(d, n), 'utf8')); into.set(r.id, r); } catch (e) { log(`[approvals] ${n} is unreadable: ${e.message}`); }
    }
  }
  loadDir(REQ_DIR, reqs);
  loadDir(PAUSE_DIR, pauses);
  for (const r of reqs.values()) if (r.localId) byLocal.set(r.localId, r.id);

  // ── the audit chain ────────────────────────────────────────────────────────────────────────────────────────────
  let head = null;
  /** The log's last line, read from its tail (the log only grows). */
  function lastAuditLine() {
    let fd;
    try {
      fd = fs.openSync(AUDIT, 'r');
      const size = fs.fstatSync(fd).size;
      const n = Math.min(size, 64 * 1024);
      const buf = Buffer.alloc(n);
      fs.readSync(fd, buf, 0, n, size - n);
      const lines = buf.toString('utf8').split('\n').filter((l) => l !== '');
      return lines.length ? lines[lines.length - 1] : null;
    } catch { return null; } finally { if (fd !== undefined) fs.closeSync(fd); }
  }
  function chainHead() {
    if (head) return head;
    try {
      head = JSON.parse(fs.readFileSync(HEAD, 'utf8'));
      // Review M4: the head written before a crash may be one line behind the log; the next line chains to the last.
      const last = lastAuditLine();
      if (last && sha256(last) !== head.hash) {
        let prevHash = null;
        try { prevHash = JSON.parse(last).prevHash; } catch { /* not ours */ }
        if (prevHash === head.hash) {
          head = { lines: head.lines + 1, hash: sha256(last) };
          writeAtomic(HEAD, head);
        }
      }
    } catch {
      let lines = [];
      try { lines = fs.readFileSync(AUDIT, 'utf8').split('\n').filter((l) => l !== ''); } catch { /* none */ }
      head = { lines: lines.length, hash: lines.length ? sha256(lines[lines.length - 1]) : ZERO };
    }
    return head;
  }
  function audit(entry) {
    const h = chainHead();
    const line = JSON.stringify({ at: iso(), ...entry, prevHash: h.hash });
    fs.mkdirSync(dir, { recursive: true });
    fs.appendFileSync(AUDIT, `${line}\n`, { mode: 0o600 });
    head = { lines: h.lines + 1, hash: sha256(line) };
    writeAtomic(HEAD, head);
  }

  // ── records ────────────────────────────────────────────────────────────────────────────────────────────────────
  function save(r, patch = {}) {
    const next = { ...r, ...patch, updatedAt: iso() };
    reqs.set(next.id, next);
    if (next.localId) byLocal.set(next.localId, next.id);
    writeAtomic(path.join(REQ_DIR, `${next.id}.json`), next);
    return next;
  }
  function moved(r, extra = {}) {
    emit(`request.${r.state}`, { requestId: r.id, harnessId: r.harnessId, state: r.state, ...(r.reason ? { reason: r.reason } : {}), ...extra });
  }
  function must(id) {
    const r = reqs.get(String(id));
    if (!r) throw httpErr(404, 'request_not_found', `No request ${id}`);
    return r;
  }

  /**
   * The price of a request, as 1C will compute it (deposit or minDeposit, or the pass price; plus the fee), from the
   * terms and currency it is bought at (offerOf: the listing's, or a data request's dataset record's).
   */
  function priceOf({ terms: t, currency }, mode, term, deposit) {
    const terms = t || {};
    let price = deposit ?? null;
    if (mode === 'pass') {
      const o = (terms.termOptions || []).find((x) => x && x.days === term);
      price = o ? o.passPrice : null;
    } else if (price == null) {
      price = terms.minDeposit;
    }
    if (!isAmount(String(price ?? ''))) return null;
    const fee = feeOf(String(price));
    return { unitPrice: isAmount(String(terms.unitPrice ?? '')) ? String(terms.unitPrice) : null, firstPayment: amount(sats(String(price)) + sats(fee)), currency: currency || null };
  }

  /**
   * What a request is bought at. A model request: its listing's services row (bindingFor: the catalog's termsHash and pay
   * address). 2B Task 5, a data request: its dataset's record at Junction41, on a dataset listing of the same seller, sold
   * on that listing, with standing terms; the binding names the dataset. {offer: {listing, binding, terms, currency}} or
   * {refuse: reason}; a lookup that fails is thrown (nothing is recorded: the harness asks again). `sovguard`: a listing
   * that needs SovGuard is refused before its terms are read (submit's order; settle re-reads terms only).
   */
  async function offerOf(q, { sovguard = false } = {}) {
    const listing = await client.getService(q.listingId);
    const no = listingRefusal(q, listing, { sovguard });
    if (no) return { refuse: no };
    if (q.kind !== 'data') {
      try { return { offer: { listing, binding: bindingFor(listing), terms: listing.contractTerms || {}, currency: listing.currency || null } }; } catch { return { refuse: 'kind_not_available' }; }
    }
    let d;
    try {
      d = await client.getDataset(q.seller, q.datasetId);
    } catch (e) {
      if (e && (e.statusCode === 404 || e.code === 'DATASET_NOT_FOUND')) return { refuse: 'kind_not_available' };
      throw e;
    }
    const checked = datasetTerms(q, d);
    if (checked.refuse) return checked;
    const { terms } = checked;
    const pay = listing.payAddress;
    return {
      offer: {
        listing, terms, currency: datasetCurrency(d),
        // The record's own terms hash (1C checks it against the terms), and the dataset it belongs to.
        binding: { termsHash: d.contractTermsHash, payAddress: typeof pay === 'string' && pay ? pay : null, datasetId: q.datasetId },
      },
    };
  }

  /** Whether a renewal's price is above the price of the contract it renews: the unit price, and a pass's price. */
  function priceRose(price, prior, mode) {
    if (!prior) return false;
    const up = (a, b) => isAmount(String(a ?? '')) && isAmount(String(b ?? '')) && sats(String(a)) > sats(String(b));
    return up(price.unitPrice, prior.unitPrice) || (mode === 'pass' && up(price.firstPayment, prior.firstPayment));
  }

  async function sellerInfo(listing, seller) {
    let record = null;
    try {
      const r = await client.getSellerRecord(seller);
      if (r) record = { contracts: Number(r.contracts) || 0, endedEarly: Number(r.endedEarly) || 0, notServedReports: Number(r.notServedReports) || 0 };
    } catch (e) {
      log(`[approvals] seller record for ${seller} unavailable: ${e.message}`);
    }
    return {
      reputation: (listing && listing.publicRating) || null, authenticity: (listing && listing.sellerAuthenticity) || null, record,
    };
  }

  function validate(body) {
    const b = body && typeof body === 'object' ? body : {};
    const bad = (m) => { throw httpErr(400, 'bad_request', m); };
    if (!KINDS.includes(b.kind)) bad(`kind is one of ${KINDS.join(', ')}`);
    if (!I_ADDR.test(String(b.seller || ''))) bad('seller is an i-address');
    if (typeof b.listingId !== 'string' || !b.listingId || b.listingId.length > 128) bad('listingId is required');
    if (soldModes().length === 0) throw modeNotSold();
    if (!MODES.includes(b.mode)) bad(`mode is one of ${soldModes().join(', ')}`);
    if (!modeSold(b.mode)) throw modeNotSold();
    const term = b.mode === 'per_request' ? null : Number(b.term);
    if (term !== null && !(Number.isInteger(term) && term >= 1 && term <= 365)) bad('term is 1–365 days');
    if (!isAmount(String(b.budget ?? '')) || sats(String(b.budget)) <= 0n) bad('budget is a positive amount');
    if (b.deposit !== undefined && (!isAmount(String(b.deposit)) || sats(String(b.deposit)) <= 0n)) bad('deposit is a positive amount');
    if (b.purpose !== undefined && typeof b.purpose !== 'string') bad('purpose is text');
    if ((b.purpose || '').length > PURPOSE_MAX) bad(`purpose is at most ${PURPOSE_MAX} characters`);
    if (b.alias !== undefined && b.alias !== null && !ALIAS_RE.test(String(b.alias))) bad('alias is 1–64 lowercase letters, digits, dot, dash or underscore');
    // 2B Task 5: a data request names its one dataset; no other kind names one.
    if (b.kind === 'data' && !datasetIdOk(b.datasetId)) bad('A data request names its dataset: datasetId is 1–48 lowercase letters, digits or dashes');
    if (b.kind !== 'data' && b.datasetId !== undefined && b.datasetId !== null) bad('Only a data request names a dataset (datasetId)');
    return {
      kind: b.kind, ...(b.kind === 'data' ? { datasetId: b.datasetId } : {}), seller: b.seller, listingId: b.listingId, mode: b.mode, term, budget: amount(sats(String(b.budget))),
      deposit: b.deposit === undefined ? null : String(b.deposit), purpose: b.purpose || '', alias: b.alias || null,
    };
  }

  const aliasHeld = (harnessId, alias) => [...reqs.values()].some((x) => x.harnessId === harnessId
    && x.alias === alias && (ALIAS_HOLDS.includes(x.state) || (x.state === 'active' && contractLive(x.localId))));
  const aliasFree = (r) => {
    if (!r.pred && r.alias && aliasHeld(r.harnessId, r.alias)) {
      throw httpErr(409, 'alias_taken', `This harness already has a live contract chain named ${r.alias}`);
    }
  };
  const pendingOf = (harnessId) => [...reqs.values()].filter((r) => r.harnessId === harnessId && r.state === 'pending_approval').length;

  /**
   * A harness asks to buy. Answers at once with {requestId, state, reason?}: refused, pending_approval, or in_progress
   * (1C started). `internal` carries what only the dispatcher itself sets (Task 9's renewals): renewal, pred, carry,
   * and priorPrice (the renewed contract's price: a rise queues the renewal).
   */
  async function submit(harnessId, body, internal = {}) {
    sweep();
    const q = validate(body);
    const id = `req_${crypto.randomBytes(8).toString('hex')}`;
    const t = now();
    let r = {
      v: 1, id, harnessId, state: null, ...q, renewal: internal.renewal === true, pred: internal.pred || null, carry: internal.carry === 'all' ? 'all' : '0',
      binding: null, price: null, listingName: null, sovguard: false, seller_: null, queueReason: null, decidedBy: null, reason: null, ruleId: null,
      localId: null, attempts: [], termsChanged: null, createdAt: iso(t), expiresAt: iso(t + EXPIRE_MS),
    };
    const refuse = (reason) => {
      r = save(r, { state: 'refused', reason, decidedBy: 'dispatcher' });
      audit({ action: 'refuse', by: 'dispatcher', requestId: id, harnessId, decision: 'refuse', reason });
      moved(r);
      return { requestId: id, state: r.state, reason };
    };
    if (harnessRevoked(harnessId)) return refuse('harness_revoked');
    // Map §5 ruling 3, 2B Task 5: model and data contracts can be bought in this stage.
    if (!BUYABLE.includes(q.kind)) return refuse('kind_not_available');
    const agent = buyerAgentOf(harnessId);
    if (agent === null) return refuse('no_buyer_agent');
    if (agent !== undefined) r.buyerAgent = agent;
    const found = await offerOf(q, { sovguard: true });
    if (found.refuse) return refuse(found.refuse);
    const { listing, binding } = found.offer;
    const price = priceOf(found.offer, q.mode, q.term, q.deposit);
    if (!price) return refuse('kind_not_available');
    const info = await sellerInfo(listing, q.seller);
    // From here to the decision nothing waits: two requests cannot both pass the same daily cap or pending limit, or
    // take the same alias. A data chain is named for its dataset unless the harness names it.
    const alias = q.alias || (q.kind === 'data' && ALIAS_RE.test(q.datasetId) ? q.datasetId : defaultAlias(listing));
    aliasFree({ ...r, alias });
    let m = matchRule(buylists.get(harnessId), {
      kind: q.kind, seller: q.seller, listingId: q.listingId, ...(q.kind === 'data' ? { datasetId: q.datasetId } : {}), mode: q.mode, term: q.term, budget: q.budget,
      unitPrice: price.unitPrice ?? undefined, firstPayment: price.firstPayment, renewal: r.renewal,
    }, ruleSpend.today(harnessId, now()));
    // R10: a renewal whose price rose since the contract it renews goes to the owner, whatever the rule allows.
    if (m.decision === 'allow' && r.renewal && priceRose(price, internal.priorPrice, q.mode)) m = { ...m, decision: 'queue', reason: 'price_rise' };
    if (m.decision === 'queue' && pendingOf(harnessId) >= PENDING_MAX) {
      throw httpErr(429, 'too_many_pending', `A harness holds at most ${PENDING_MAX} requests waiting for approval`);
    }
    r = { ...r, alias, binding, price, listingName: listing.name || null, models: q.kind === 'data' ? [] : modelsOf(listing), sovguard: listing.sovguard === true, seller_: info };
    const by = m.rule ? `rule:${m.rule.id}` : 'rule:none';
    if (m.decision === 'deny') {
      r = save(r, { state: 'refused', reason: 'deny_rule', decidedBy: by, ruleId: m.rule.id });
      audit({ action: 'deny', by, requestId: id, harnessId, decision: 'deny', reason: 'deny_rule' });
      moved(r);
      return { requestId: id, state: r.state, reason: r.reason };
    }
    if (m.decision === 'queue') {
      r = save(r, { state: 'pending_approval', queueReason: m.reason, decidedBy: by });
      audit({ action: 'queued', by, requestId: id, harnessId, decision: 'queue', reason: m.reason });
      moved(r);
      return { requestId: id, state: r.state };
    }
    ruleSpend.add(harnessId, m.rule.id, price.firstPayment, now());
    r = save(r, { ruleId: m.rule.id });
    audit({ action: 'allow', by, requestId: id, harnessId, decision: 'allow' });
    r = begin(r, by);
    return { requestId: id, state: r.state, ...(r.reason ? { reason: r.reason } : {}) };
  }

  /**
   * Approved: write the localId first, then ask 1C (idempotent on it), then follow the outcome. 2B Task 5: 1C is asked for
   * the kind and the dataset approved (the binding's); a request whose dataset is not that one, or whose localId 1C already
   * holds on another kind or dataset, is refused binding_mismatch and 1C is not asked.
   */
  function begin(rIn, by) {
    let r = rIn;
    const kind = r.kind === 'data' ? 'data' : 'model';
    const approved = kind === 'data' && r.binding && datasetIdOk(r.binding.datasetId) ? r.binding.datasetId : null;
    const held = r.localId ? (buyer.listContracts() || []).find((c) => c && c.nonce === r.localId) : null;
    if ((kind === 'data' && (approved === null || r.datasetId !== approved))
      || (held && ((held.kind || 'model') !== kind || (held.datasetId ?? null) !== approved))) {
      r = save(r, { state: 'refused', reason: 'binding_mismatch' });
      audit({ action: 'outcome', by: 'dispatcher', requestId: r.id, harnessId: r.harnessId, decision: 'refuse', reason: 'binding_mismatch' });
      log(`[approvals] ${r.id}: not begun: its dataset is not the one approved`);
      moved(r);
      return r;
    }
    if (!r.localId) {
      const localId = crypto.randomBytes(32).toString('hex');
      r = save(r, { state: 'approved', decidedBy: by, localId, attempts: [...r.attempts, localId] });
      moved(r);
    }
    try {
      buyer.requestContract({
        ...(r.buyerAgent ? { agentId: r.buyerAgent } : {}), localId: r.localId, seller: r.seller, listingId: r.listingId, kind, ...(approved ? { datasetId: approved } : {}),
        mode: r.mode, term: r.term ?? undefined, budget: r.budget, ...(r.deposit ? { deposit: r.deposit } : {}),
        binding: { termsHash: r.binding.termsHash, payAddress: r.binding.payAddress }, ...(r.pred ? { pred: r.pred, carry: r.carry } : {}),
      });
    } catch (e) {
      const why = e && e.code === 'no_buyer_agent' ? 'no_buyer_agent' : e && saysNotSold(e.code) ? 'mode_not_sold' : e && /localId|requestContract:/.test(String(e.message)) ? 'invalid_request' : null;
      if (why) {
        r = save(r, { state: 'refused', reason: why });
        audit({ action: 'outcome', by: 'dispatcher', requestId: r.id, harnessId: r.harnessId, decision: 'refuse', reason: why });
        moved(r);
        return r;
      }
      // Review M10: anything else leaves the request `approved` with its localId, and answers with it, so the harness's
      // idempotency key records it and a retry replays it rather than buying again. 1C is asked again with the same
      // localId (retryApproved, on the sweep timer, and at start).
      log(`[approvals] ${r.id}: 1C did not take the purchase yet (${e && e.message}); it is asked again`);
      return save(r, { beginError: String((e && e.message) || 'error').slice(0, 120) });
    }
    r = save(r, { state: 'in_progress', beginError: null });
    moved(r, { localId: r.localId });
    follow(r.localId);
    return r;
  }

  function follow(localId) {
    Promise.resolve(buyer.whenDone(localId)).then((outcome) => settle(localId, outcome)).catch((e) => log(`[approvals] following ${localId.slice(0, 12)}…: ${e.message}`));
  }

  /** Ask 1C again for every approved request it has not taken (same localId: never a second purchase). */
  function retryApproved() {
    for (const r of [...reqs.values()]) {
      if (r.state !== 'approved' || !r.localId) continue;
      try { begin(r, r.decidedBy || 'owner'); } catch (e) { log(`[approvals] ${r.id} not resumed: ${e.message}`); }
    }
  }

  /** 1C's outcome code becomes the request's state (I11). */
  async function settle(localId, outcome) {
    const id = byLocal.get(localId);
    let r = id && reqs.get(id);
    if (!r || r.localId !== localId || !['approved', 'in_progress'].includes(r.state) || !outcome) return;
    if (outcome === 'active') {
      r = save(r, { state: 'active' });
      audit({ action: 'outcome', by: 'system', requestId: r.id, harnessId: r.harnessId, decision: 'active' });
      moved(r, { localId });
      return;
    }
    if (outcome === 'binding_mismatch') {
      // The seller's terms changed: back to the owner with the new terms; nothing was paid (1C checks before paying). 2B
      // Task 5: a data request's are its dataset's record's, read again (offerOf), and it stays on that dataset.
      let found = null;
      try { found = await offerOf(r); } catch { /* shown as refused below */ }
      const offer = found && found.offer ? found.offer : null;
      const price = offer && priceOf(offer, r.mode, r.term, r.deposit);
      r = reqs.get(r.id);
      if (r.localId !== localId) return;
      if (found && found.refuse === 'seller_mismatch') {
        r = save(r, { state: 'refused', reason: 'seller_mismatch' });
      } else if (!offer || !price) {
        r = save(r, { state: 'refused', reason: 'binding_mismatch' });
      } else {
        const { binding, listing } = offer;
        r = save(r, {
          state: 'pending_approval', localId: null, queueReason: 'terms_changed', binding, price, listingName: listing.name || null,
          termsChanged: { from: r.binding.termsHash, to: binding.termsHash }, expiresAt: iso(now() + EXPIRE_MS),
        });
      }
      byLocal.delete(localId);
      audit({ action: 'outcome', by: 'system', requestId: r.id, harnessId: r.harnessId, decision: r.state, reason: 'binding_mismatch' });
      moved(r);
      return;
    }
    r = save(r, { state: 'refused', reason: String(outcome) });
    audit({ action: 'outcome', by: 'system', requestId: r.id, harnessId: r.harnessId, decision: 'refuse', reason: r.reason });
    moved(r, { localId });
  }

  const isPurchase = (id) => /^pur_/.test(String(id)) && Boolean(purchases());
  function pendingOrConflict(id) {
    const r = must(id);
    if (r.state === 'pending_approval' && now() >= Date.parse(r.expiresAt)) expire(r);
    const cur = reqs.get(r.id);
    if (cur.state !== 'pending_approval') throw httpErr(409, 'not_pending', `Request ${id} is ${cur.state}, not pending approval`);
    return cur;
  }

  /**
   * The owner approves. `addRule` (true, or rule fields to override) puts an allow rule for this purchase first. 2B Task 5
   * (round 1): for a data request the rule is pinned to the dataset approved, after the overrides, so none can unpin it.
   */
  async function approve(id, { addRule = false, by = 'owner' } = {}) {
    if (isPurchase(id)) return purchases().approve(id, { withRule: Boolean(addRule), by });
    if (isReview(id) && purchases()) return purchases().reviews.approve(id, { withRule: Boolean(addRule), by });
    let r = pendingOrConflict(id);
    if (harnessRevoked(r.harnessId)) throw httpErr(409, 'harness_revoked', 'The harness that asked is revoked: deny the request');
    // It waited while its mode was switched off (contract-modes.js): nothing is recorded for a purchase 1C would refuse.
    if (!modeSold(r.mode)) throw httpErr(409, notSoldCode(), `This request asks for ${r.mode}. ${soldText()} Deny it, and have the harness ask again.`);
    aliasFree(r);
    let ruleId = '_owner';
    let added = null;
    if (addRule) {
      const over = addRule === true ? {} : addRule;
      if (typeof over !== 'object' || Array.isArray(over)) throw httpErr(400, 'bad_request', 'addRule is true or rule fields');
      const rule = {
        effect: 'allow', kind: r.kind, seller: r.seller, listing: r.listingId, modes: [r.mode], maxUnitPrice: r.mode === 'pass' ? null : r.price.unitPrice,
        maxTotal: r.budget, maxTermDays: r.term, autoRenew: false, dailyCap: r.budget, autoTopUp: null,
        ...over, effect: 'allow', ...(r.kind === 'data' ? { dataset: r.datasetId } : {}),
      };
      let list;
      try { list = buylists.put(r.harnessId, [rule, ...buylists.get(r.harnessId)]); } catch (e) { throw httpErr(400, 'bad_rule', e.message); }
      added = list[0];
      ruleId = added.id;
    }
    ruleSpend.add(r.harnessId, ruleId, r.price.firstPayment, now());
    r = save(r, { ruleId: added ? added.id : null });
    audit({ action: 'approve', by, requestId: r.id, harnessId: r.harnessId, decision: 'allow' });
    if (added) audit({ action: 'rule_added', by, requestId: r.id, harnessId: r.harnessId, decision: 'allow', ruleId: added.id });
    return view(begin(r, by));
  }

  /** The owner denies. `addDenyRule` puts a deny rule for this seller and listing first (every dataset on it: round 1). */
  async function deny(id, { addDenyRule = false, by = 'owner' } = {}) {
    if (isPurchase(id)) return purchases().deny(id, { withRule: addDenyRule, by });
    if (isReview(id) && purchases()) return purchases().reviews.deny(id, { withRule: addDenyRule, by });
    let r = pendingOrConflict(id);
    let added = null;
    if (addDenyRule) {
      added = buylists.put(r.harnessId, [{ effect: 'deny', kind: r.kind, seller: r.seller, listing: r.listingId }, ...buylists.get(r.harnessId)])[0];
    }
    r = save(r, { state: 'refused', reason: 'owner_denied', decidedBy: by });
    audit({ action: 'deny', by, requestId: r.id, harnessId: r.harnessId, decision: 'deny', reason: 'owner_denied' });
    if (added) audit({ action: 'rule_added', by, requestId: r.id, harnessId: r.harnessId, decision: 'deny', ruleId: added.id });
    moved(r);
    return view(r);
  }

  function expire(r) {
    const x = save(r, { state: 'expired', reason: 'expired' });
    audit({ action: 'expire', by: 'system', requestId: x.id, harnessId: x.harnessId, decision: 'expire', reason: 'expired' });
    moved(x);
  }

  /**
   * Expire requests waiting 24 h; forget finished ones after 30 days. An `active` request is its contract's owner
   * record (alias, events, renewal): kept while the contract is live, and 30 days from when it was seen not live.
   */
  function sweep() {
    const t = now();
    for (const r of [...reqs.values()]) {
      if (r.state === 'pending_approval' && t >= Date.parse(r.expiresAt)) expire(r);
      else if (r.state === 'active' && r.localId && contractLive(r.localId)) {
        if (r.notLiveAt) save(r, { notLiveAt: null });
      } else if (r.state === 'active' && r.localId && !r.notLiveAt) {
        save(r, { notLiveAt: iso(t) });
      } else if (DONE.has(r.state) && t - Date.parse(r.updatedAt) > KEEP_DONE_MS) {
        reqs.delete(r.id);
        if (r.localId) byLocal.delete(r.localId);
        try { fs.unlinkSync(path.join(REQ_DIR, `${r.id}.json`)); } catch { /* gone */ }
      }
    }
  }

  // ── pause cases ────────────────────────────────────────────────────────────────────────────────────────────────
  async function onEvent(type, data = {}) {
    if (type === 'contract.outcome' && data.localId) return settle(data.localId, data.outcome);
    if (type === 'contract.dispute_resolved') return noteDispute(data);
    if (type === 'contract.ended' && data.localId) return closeEnded(String(data.localId));
    if (type !== 'contract.paused' || !/^[0-9a-f]{64}$/.test(String(data.localId || ''))) return undefined;
    const c = (buyer.listContracts() || []).find((x) => x && x.nonce === data.localId);
    const reqId = byLocal.get(data.localId);
    const seller = (c && c.seller) || (reqId && reqs.get(reqId).seller) || null;
    let listing = null;
    try { listing = c && c.listing ? await client.getService(c.listing) : null; } catch { /* none */ }
    const info = seller ? await sellerInfo(listing, seller) : { reputation: null, authenticity: null, record: null };
    const id = `pause_${data.localId.slice(0, 16)}`;
    const pc = {
      id, type: 'pause', localId: data.localId, contractId: data.contractId || (c && c.id) || null, reason: String(data.reason || 'unknown'),
      harnessId: reqId ? reqs.get(reqId).harnessId : null, seller, seller_: info, state: 'open', openedAt: iso(), resolvedAt: null, choice: null,
    };
    // 1F: a pause with a count to dispute carries both counts.
    if (DISPUTABLE.includes(pc.reason) && Number.isInteger(data.buyerUnits) && Number.isInteger(data.sellerUnits)) {
      pc.buyerUnits = data.buyerUnits;
      pc.sellerUnits = data.sellerUnits;
    }
    pauses.set(id, pc);
    writeAtomic(path.join(PAUSE_DIR, `${id}.json`), pc);
    audit({ action: 'pause_case', by: 'system', requestId: id, harnessId: pc.harnessId, decision: 'queue', reason: pc.reason });
    emit('approval.pause', { caseId: id, localId: pc.localId, contractId: pc.contractId, reason: pc.reason });
    return pc;
  }

  /** Fable fix A2: how far the seller's count is past the buyer's own on the paused contract, as 1C's ledger holds it. */
  function gapOf(p) {
    const c = (buyer.listContracts() || []).find((x) => x && x.nonce === p.localId);
    return c ? sellerCountGap(c) : null;
  }
  const acceptLabel = (g) => `Resume and accept the seller's count: ${g.sellerUnits} units, ${g.extraUnits} more than yours`;
  const checkpointLabel = (g) => `Resume from the seller's checkpoint: ${g.sellerUnits} units, ${g.extraUnits} more than yours`;
  /**
   * 1F: what an open case offers. A divergence or contradiction offers a dispute once; while it is open, end (the
   * dispute goes on to its finding: owner round) or withdraw; after a finding or a withdrawal, resume,
   * resume_checkpoint and end. Fable fix A2: when the seller counts more than the buyer, plain resume is not offered:
   * resume_accept_seller_count names what it does (a finding moves no count; ending never co-signs the disputed totals).
   */
  function choicesOf(p, gap = gapOf(p)) {
    if (p.dispute && p.dispute.state === 'open') return ['end', 'withdraw'];
    return RESOLUTIONS.filter((c) => c !== 'withdraw' && (c !== 'dispute' || (DISPUTABLE.includes(p.reason) && !p.dispute))
      && c !== (gap ? 'resume' : 'resume_accept_seller_count'));
  }
  function writeCase(p) {
    pauses.set(p.id, p);
    writeAtomic(path.join(PAUSE_DIR, `${p.id}.json`), p);
  }
  /**
   * Fable fix A3: a contract that ended by any path (the owner's end, Junction41's term sweep, the seller) takes its open
   * pause case off the queue: resolved, resolution contract_ended. An open dispute goes on to its finding regardless.
   */
  function closeEnded(localId) {
    const pc = [...pauses.values()].find((p) => p.state === 'open' && p.localId === localId);
    if (!pc) return undefined;
    writeCase({ ...pc, state: 'resolved', resolution: 'contract_ended', resolvedAt: iso() });
    audit({ action: 'pause_resolution', by: 'system', requestId: pc.id, harnessId: pc.harnessId, decision: 'contract_ended' });
    return pauses.get(pc.id);
  }
  /** 1F: 1C read a finding (or a withdrawal): the open case for that contract shows it. */
  function noteDispute(data) {
    const pc = [...pauses.values()].find((p) => p.state === 'open' && p.localId === data.localId);
    const d = data.dispute;
    if (!pc || !d || typeof d.state !== 'string') return undefined;
    writeCase({ ...pc, dispute: { id: String(d.id), state: d.state, how: d.how == null ? null : String(d.how) } });
    audit({ action: 'dispute_finding', by: 'system', requestId: pc.id, harnessId: pc.harnessId, decision: d.state, reason: d.how || null });
    return pauses.get(pc.id);
  }

  /**
   * The owner resolves a pause: resume, resume_checkpoint, end, or (1F) dispute, and (owner round) withdraw it. Fable fix
   * A2: resume_accept_seller_count (or resume with acceptSellerCount) takes the seller's count; a plain resume, or a
   * resume_checkpoint without acceptSellerCount, past the buyer's own count is refused 409 confirm_seller_count with
   * ownUnits, sellerUnits and extraUnits.
   */
  async function resolvePause(contractId, choice, { by = 'owner', acceptSellerCount = false } = {}) {
    if (!RESOLUTIONS.includes(choice)) throw httpErr(400, 'bad_choice', 'A pause resolves as resume, resume_accept_seller_count, resume_checkpoint, end, dispute or withdraw');
    const key = String(contractId);
    const pc = [...pauses.values()].find((p) => p.state === 'open' && (p.localId === key || p.contractId === key));
    const target = pc ? pc.localId : key;
    if (choice === 'dispute' && (!pc || !choicesOf(pc).includes('dispute'))) {
      throw httpErr(409, 'not_disputable', 'Only an open divergence or contradiction pause is disputed, once');
    }
    const open = Boolean(pc && pc.dispute && pc.dispute.state === 'open');
    if (open && !['end', 'withdraw'].includes(choice)) {
      throw httpErr(409, 'dispute_open', 'A dispute is open: wait for its finding, end the contract (the dispute goes on), or withdraw it');
    }
    if (choice === 'withdraw' && !open) throw httpErr(409, 'no_dispute', 'No dispute is open on this contract');
    let out;
    try {
      out = await buyer.pauseResolution(target, choice, ...(acceptSellerCount === true ? [{ acceptSellerCount: true }] : []));
    } catch (e) {
      if (e && e.code === 'unknown_contract') throw httpErr(404, e.code, e.message);
      if (e && e.code === 'confirm_seller_count') {
        throw Object.assign(httpErr(409, e.code, e.message), { ownUnits: e.ownUnits, sellerUnits: e.sellerUnits, extraUnits: e.extraUnits });
      }
      if (e && e.code) throw httpErr(409, e.code, e.message);
      throw e;
    }
    if (pc && (choice === 'dispute' || choice === 'withdraw')) {
      // The case stays open: the contract is still paused until the owner resumes or ends it.
      const d = out && out.dispute ? out.dispute : null;
      writeCase({ ...pc, dispute: d ? { id: String(d.id), state: String(d.state), how: d.how == null ? null : String(d.how) } : { id: null, state: 'open', how: null } });
    } else if (pc) {
      writeCase({ ...pc, state: 'resolved', choice, resolvedAt: iso() });
    }
    audit({ action: 'pause_resolution', by, requestId: pc ? pc.id : key, harnessId: pc ? pc.harnessId : null, decision: choice });
    return { contractId: key, choice, result: out ?? null };
  }

  // ── views ──────────────────────────────────────────────────────────────────────────────────────────────────────
  /** A request as stored, without purpose (R13: it stays in the request file and the owner's escaped queue view). */
  function view(r) {
    const { purpose, seller_, ...rest } = r;
    return rest;
  }
  function spendToday(harnessId) {
    return Object.values(ruleSpend.today(harnessId, now())).reduce((a, v) => a + BigInt(v), 0n);
  }
  /** What the owner is told before paying `seller` (again): unconfirmedWith's words, or null. */
  function notPaidAgain(r) {
    const known = (buyer.listContracts() || []).filter((c) => !r.buyerAgent || !c.agentId || c.agentId === r.buyerAgent);
    const u = unconfirmedWith(known, r.seller);
    return u && u.text;
  }
  /** Junction41 named an address that isn't whose it says. */
  function wrongAddress(r) {
    const { outcomeReason } = (buyer.listContracts() || []).find((c) => c.nonce === r.localId) || {};
    return `Junction41 named an address ${outcomeReason === 'fee_address' ? 'for its fee that isn\'t the one this computer knows (fee_address under [platform] in config.toml)' : 'to pay this seller at that isn\'t the seller\'s, as the Verus node has it'}. `
      + 'Nothing was signed or paid. Don\'t pay there in another way either, and tell Junction41\'s support.';
  }
  const NOTICES = { seller_unavailable: notPaidAgain, wrong_address: wrongAddress };
  /** Purchases that ended in the last day for a payment of this buyer's, or for a wrong address: nothing to decide, only to say. */
  function notices() {
    return [...reqs.values()].filter((r) => r.state === 'refused' && Object.hasOwn(NOTICES, r.reason) && now() - Date.parse(r.updatedAt) < EXPIRE_MS)
      .map((r) => ({ id: r.id, type: 'notice', harness: { id: r.harnessId, name: harnessName(r.harnessId) }, localId: r.localId, seller: r.seller, reason: r.reason, text: NOTICES[r.reason](r) }))
      .filter((n) => n.text);
  }
  function entry(r) {
    const today = spendToday(r.harnessId);
    const mine = sats(r.price.firstPayment);
    return {
      id: r.id, type: 'purchase', state: r.state, harness: { id: r.harnessId, name: harnessName(r.harnessId) },
      asked: {
        kind: r.kind, ...(r.kind === 'data' ? { datasetId: r.datasetId } : {}), seller: r.seller, listingId: r.listingId, listingName: escapeText(r.listingName ?? ''),
        mode: r.mode, term: r.term, budget: r.budget,
      },
      purpose: escapeText(r.purpose), price: { ...r.price }, seller: r.seller_, sovguard: r.sovguard,
      spend: { today: amount(today), thisRequest: amount(mine), after: amount(today + mine) },
      warning: notPaidAgain(r), queueReason: r.queueReason, termsChanged: r.termsChanged, createdAt: r.createdAt, expiresAt: r.expiresAt,
    };
  }
  function pauseEntry(p) {
    const gap = gapOf(p);
    const choices = choicesOf(p, gap);
    return {
      id: p.id, type: 'pause', localId: p.localId, contractId: p.contractId, reason: p.reason,
      harness: p.harnessId ? { id: p.harnessId, name: harnessName(p.harnessId) } : null,
      seller: { id: p.seller, ...p.seller_ }, openedAt: p.openedAt, choices,
      ...(Number.isInteger(p.buyerUnits) ? { buyerUnits: p.buyerUnits, sellerUnits: p.sellerUnits } : {}),
      ...(p.dispute ? { dispute: { ...p.dispute } } : {}),
      // Fable fix A2: the seller's count a resume would take, and the words its choice is offered with.
      ...(gap ? { countGap: { ...gap } } : {}),
      // resume_checkpoint signs the seller's count: it is named too, and the engine refuses it without acceptSellerCount.
      ...(gap && choices.includes('resume_accept_seller_count') ? {
        labels: { resume_accept_seller_count: acceptLabel(gap), ...(choices.includes('resume_checkpoint') ? { resume_checkpoint: checkpointLabel(gap) } : {}) },
      } : {}),
    };
  }
  /** Payments the engine could not name, from the contracts themselves (so a restart loses none). */
  function paymentEntries() {
    const out = [];
    for (const c of buyer.listContracts() || []) {
      for (const p of unknownPayments(c)) {
        const reqId = byLocal.get(c.nonce);
        const harnessId = reqId && reqs.get(reqId) ? reqs.get(reqId).harnessId : null;
        out.push({
          id: `payment_${c.nonce.slice(0, 16)}${p.kind === 'topup' ? `_t${p.topup}` : ''}`, type: 'payment', localId: c.nonce, contractId: c.id || null,
          // Fable fix A5: the seller the money went to, for the owner's "not sent" confirmation.
          ...p, seller: c.seller || null, harness: harnessId ? { id: harnessId, name: harnessName(harnessId) } : null,
          // Wiring fix wave (audit 5): one still being reported went out; it is "not sent" only when Junction41 finds no such
          // transaction (settlePayment refuses it otherwise).
          choices: p.reporting && p.refused !== 'TX_NOT_FOUND' ? ['txid'] : ['txid', 'not_sent'],
        });
      }
    }
    return out;
  }
  /** A purchase of the local door that waits for the owner: with who can read it, and what the program wrote for the seller. */
  function doorEntry(p) {
    const today = spendToday(p.harnessId);
    const mine = sats(p.offer.total);
    const { price, fee, total, currency, sealed, terms, warning, listingName, sellerName, rows, runBy, seller_ = null } = p.offer;
    return {
      id: p.id, type: 'purchase', state: p.state, harness: { id: p.harnessId, name: harnessName(p.harnessId) },
      asked: { kind: p.kind, ...(p.datasetId ? { datasetId: p.datasetId } : {}), seller: p.seller, listingId: p.listingId, listingName: escapeText(listingName ?? ''), mode: ONCE, term: null, budget: p.maxTotal },
      purpose: escapeText(p.purpose), text: escapeText(p.text ?? (p.whole ? '' : JSON.stringify(p.question))), sellerName: escapeText(sellerName ?? ''),
      price: { firstPayment: total, unitPrice: null, currency, price, fee, total }, maxTotal: p.maxTotal, rows, sealed, readers: readersOfPurchase(p), rule: purchases().ruleFor(p), terms: terms?.lines ?? [], sellerSays: escapeText(terms?.sellerSays ?? ''), seller: seller_,
      spend: { today: amount(today), thisRequest: amount(mine), after: amount(today + mine) },
      ...warningFields(warning), ...(runBy && { runBy }), queueReason: p.reason, termsChanged: null, ...(p.before ? { before: { total: p.before.total } } : {}), ...(p.changes?.length ? { changes: changeLines(p.changes) } : {}), createdAt: p.createdAt, expiresAt: p.expiresAt,
    };
  }

  /** A review that a program wrote about a purchase of the local door: all of its text, and who wrote it. */
  function reviewEntry(p) {
    const { sellerName, listingName, warning } = p.offer;
    return {
      id: reviewIdOf(p), type: 'review', state: p.review.state, harness: { id: p.harnessId, name: harnessName(p.harnessId) }, purchaseId: p.id, jobId: p.jobId, buyerAgent: p.buyerAgent,
      asked: { kind: p.kind, ...(p.datasetId ? { datasetId: p.datasetId } : {}), seller: p.seller, listingId: p.listingId, listingName: escapeText(listingName ?? '') }, sellerName: escapeText(sellerName ?? ''),
      rating: p.review.rating, text: escapeText(p.review.text), ...warningFields(warning), createdAt: p.review.at,
    };
  }

  /** The owner's queue: requests waiting for a decision, oldest first, then reviews, open pause cases, unknown payments and notices. */
  function queue() {
    sweep();
    const waiting = [...reqs.values()].filter((r) => r.state === 'pending_approval').sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    // Fable fix A3: a pause case whose contract is not live is never listed (its end closes it; this holds if that was missed).
    purchases()?.expireOld();
    const ofDoor = (purchases()?.list((p) => p.state === 'pending_approval') ?? []).reverse();
    return [...waiting.map(entry), ...ofDoor.map(doorEntry), ...(purchases()?.reviews.waiting() ?? []).map(reviewEntry), ...[...pauses.values()].filter((p) => p.state === 'open' && contractLive(p.localId)).map(pauseEntry), ...paymentEntries(), ...notices()];
  }

  return {
    audit, submit, approve, deny, resolvePause, onEvent, sweep, queue, settle, retryApproved,
    get: (id) => { const r = reqs.get(String(id)); return r ? view(r) : null; },
    /** The request that bought a contract (its localId), or null. */
    forContract: (localId) => { const id = byLocal.get(String(localId)); return id && reqs.get(id) ? view(reqs.get(id)) : null; },
    list: ({ harnessId } = {}) => [...reqs.values()].filter((r) => !harnessId || r.harnessId === harnessId).map(view),
    /** Ask 1C again for every approval it may not have stored (same localId), follow every one in progress. */
    start() {
      for (const r of [...reqs.values()]) {
        try {
          if (r.state === 'in_progress') follow(r.localId);
        } catch (e) { log(`[approvals] ${r.id} not resumed: ${e.message}`); }
      }
      retryApproved();
      sweep();
      if (!timer) {
        timer = setInterval(() => {
          try { sweep(); } catch (e) { log(`[approvals] sweep: ${e.message}`); }
          retryApproved();
        }, SWEEP_EVERY_MS);
        timer.unref();
      }
    },
    stop() { if (timer) clearInterval(timer); timer = null; },
  };
}

/** The owner routes for the queue (mounted on the control server; a harness token gets 403 there). */
function approvalRoutes(ap) {
  return [
    { method: 'GET', path: '/v1/owner/approvals', handler: () => ({ status: 200, body: { data: ap.queue() } }) },
    {
      method: 'POST', path: '/v1/owner/approvals/:id/approve',
      handler: async ({ params, body }) => ({ status: 200, body: { data: await ap.approve(params.id, { addRule: body.addRule || false }) } }),
    },
    {
      method: 'POST', path: '/v1/owner/approvals/:id/deny',
      handler: async ({ params, body }) => ({ status: 200, body: { data: await ap.deny(params.id, { addDenyRule: body.addDenyRule === true }) } }),
    },
    {
      method: 'POST', path: '/v1/owner/contracts/:id/pause-resolution',
      handler: async ({ params, body }) => {
        try {
          return { status: 200, body: { data: await ap.resolvePause(params.id, body.choice, { acceptSellerCount: body.acceptSellerCount === true }) } };
        } catch (e) {
          // Fable fix A2: the refusal carries the three numbers the owner decides on.
          if (e && e.code === 'confirm_seller_count') {
            return { status: 409, body: { error: e.message, code: e.code, ownUnits: e.ownUnits, sellerUnits: e.sellerUnits, extraUnits: e.extraUnits } };
          }
          throw e;
        }
      },
    },
  ];
}

/** What `approve --add-rule` would allow from then on, before anybody says yes to it. */
const ruleWords = (rule, currency, u = String) => `yes with --add-rule: ${rule.dataset ? `this ${rule.kind === 'skill' ? 'skill' : 'dataset'}, ${u(rule.dataset)},` : 'this listing'} can be bought again without asking, for at most ${u(rule.maxTotal)} ${u(currency)} each and ${u(rule.dailyCap)} a day`;

/** Whose names an entry of the queue shows: the seller, and who runs it for its owner. */
const namedIn = (e) => [e.asked?.seller ?? e.seller?.id ?? e.seller, ...(e.runBy ? [e.runBy.host, e.runBy.owner] : [])];
/** A purchase of the local door as it is shown now. `noted`: account → its warning, or undefined where Junction41 didn't say. */
const withWarnings = (e, noted) => ({ ...e, warning: nowOr(e.warning, noted, e.asked.seller), ...(e.runBy && { runBy: runByWith(e.runBy, noted) }) });
const thingOf = ({ kind, datasetId }, rows, u) => (kind === 'skill' ? `a skill (${u(datasetId)})` : kind === 'data' ? `data (${u(datasetId)}${rows == null ? '' : `, ${u(rows)} rows`})` : workOrUse(kind));
/** One purchase of the local door in the list: what it costs, from whom, who can read it, and what the program wants done. The entry is escaped for a page, and a terminal shows text as it was written. */
function purchaseLines(e, shown) {
  const u = (v, max) => shown(v == null ? v : unescapeText(v), max);
  const { currency } = e.price;
  const why = { no_rule: 'no rule is about it', total: 'more than the rule allows for one', daily_cap: 'the rule\'s sum for today is used up', readable: 'Junction41 can read it, and no rule of yours allows that', price_changed: `its price, or who can read it, changed${e.before ? `, it was ${u(e.before.total)}` : ''}`, offer_changed: 'the listing says something else than when it was asked for' };
  const mark = markOrNotSaid(e.warning);
  return [
    `${u(e.id)}  ${u(e.harness.name || e.harness.id)} wants to buy ${thingOf(e.asked, e.rows, u)} from ${u(e.sellerName || e.asked.seller)}: «${u(e.asked.listingName)}»`,
    `    price ${u(e.price.price)} + fee ${u(e.price.fee)} = ${u(e.price.total)} ${u(currency)}, at most ${u(e.maxTotal)} with everything that comes on top  (${why[e.queueReason] ?? u(e.queueReason)})`,
    ...(mark ? [`    ${mark}`] : []),
    ...(e.changes ?? []).map((line) => `    CHANGED: ${u(line, 500)}`),
    `    who can read it: ${e.readers.join('. ')}.`, ...runnerLines(e.runBy).map((line) => `    ${line}`),
    ...e.terms.map((line) => `    ${u(line, 500)}`),
    ...(e.sellerSays ? [`    the seller wrote about money back: «${u(e.sellerSays, 500)}»`] : []),
    `    the program wrote: ${e.text ? `«${u(e.text, 2000)}»` : '(nothing)'}${e.purpose ? `  why: «${u(e.purpose, 1000)}»` : ''}`,
    `    today ${u(e.spend.today)} → ${u(e.spend.after)}  expires ${u(e.expiresAt)}`,
    `    ${ruleWords(e.rule, currency, u)}`,
  ];
}

/** A review that waits: whom it is about, and every line of it as somebody else's words. */
function reviewLines(e, shown) {
  const u = (v, max) => shown(v == null ? v : unescapeText(v), max);
  const mark = markOrNotSaid(e.warning);
  return [
    `${u(e.id)}  ${u(e.harness.name || e.harness.id)} wrote a review of ${thingOf(e.asked, null, u)} from ${u(e.sellerName || e.asked.seller)}: «${u(e.asked.listingName)}»`,
    ...(mark ? [`    ${mark}`] : []),
    `    ${u(e.rating)} of 5 stars. After your yes everybody can read it, as the word of ${u(e.buyerAgent)}, and it can't be changed.`,
    ...(e.text ? ['    What the program wrote, which may come from somebody else:', ...inFence(unescapeText(e.text)).split('\n').map((line) => `    ${line}`)] : ['    No text.']),
  ];
}
/** Why a program asks for a contract, in its own words: escaped for a page, and here as it wrote them. */
const purposeOf = ({ purpose }, shown, max) => `purpose: ${purpose ? `«harness-supplied: ${shown(unescapeText(purpose), max)}»` : '(none)'}`;
/** What became of it after the owner's answer. */
const reviewSaid = (r) => (r.state === 'not_possible' ? `there can't be a review of this purchase any more, and this one wasn't taken (${r.cause})` : { sent: 'Junction41 has it', sending: 'Junction41 doesn\'t have it yet, and it is sent again by itself', refused: 'nothing is sent' }[r.state]);

/** `j41-dispatcher approvals list|approve|deny <id> [--add-rule]`: a client of the running dispatcher's owner routes. */
async function runApprovalsCommand(action, args = [], o = {}, io = console, { warnings = null, ...opts } = {}) {
  const { controlCall } = require('./control-client');
  const { untrusted } = require('./untrusted.js');
  // Review I5: text a harness or a seller wrote cannot repaint the lines the owner approves from.
  const u = (v, max = 80) => untrusted(v == null ? '?' : String(v), max);
  const id = args[0];
  switch ((action || 'list').toLowerCase()) {
    case 'list': {
      const q = await controlCall('GET', '/v1/owner/approvals', null, opts);
      if (!q.length) io.log('Nothing waits for approval.');
      const noted = await warnings?.of(q.flatMap(namedIn));
      for (const e of q) {
        if (e.type === 'payment') {
          const what = e.kind === 'topup' ? `top-up #${u(e.topup)}` : 'first payment';
          const said = e.txid ? `  sent as ${u(e.txid)}; Junction41 ${e.reporting ? 'has not taken it yet, it is reported again' : 'refused it'}: ${u(e.refused)}` : e.refused ? `  (Junction41 refused the txid named: ${u(e.refused)})` : '';
          io.log(`${u(e.id)}  PAYMENT ${e.txid ? 'NOT CREDITED' : 'UNKNOWN'} contract ${u(e.contractId || e.localId)}  ${what}  ${u(e.amount)} to ${u(e.to)}${said}`);
          io.log(`    check the wallet, then: j41-dispatcher approvals payment ${u(e.contractId || e.localId)} <txid>${(e.choices || ['not_sent']).includes('not_sent') ? '|not-sent' : ''}${e.kind === 'topup' ? ` --topup ${u(e.topup)}` : ''}`);
        } else if (e.type === 'notice') {
          io.log(`${u(e.id)}  ${u(e.harness.name || e.harness.id)}  NOT BOUGHT (${u(e.reason)})  seller ${u(e.seller)}`);
          io.log(`    ${u(e.text, 4000)}`);
        } else if (e.type === 'pause') {
          io.log(`${u(e.id)}  PAUSED contract ${u(e.contractId || e.localId)}  reason: ${u(e.reason)}  seller ${u(e.seller.id)}  ended early: ${e.seller.record ? u(e.seller.record.endedEarly) : '?'}  not served: ${e.seller.record ? u(e.seller.record.notServedReports) : '?'}`);
          if (e.buyerUnits !== undefined) io.log(`    units: yours ${u(e.buyerUnits)}, the seller's ${u(e.sellerUnits)}`);
          if (e.dispute) io.log(`    dispute ${u(e.dispute.id)}: ${u(e.dispute.state)}${e.dispute.how ? ` (${u(e.dispute.how)})` : ''}`);
          const open = e.dispute && e.dispute.state === 'open';
          io.log(`    resolve: j41-dispatcher approvals resolve ${u(e.contractId || e.localId)} ${e.choices.map((c) => u(c)).join('|')}${open ? '  (ending keeps the dispute; withdraw closes it)' : ''}`);
          // Fable fix A2: a choice that takes the seller's count says so.
          for (const [c, label] of Object.entries(e.labels || {})) {
            io.log(`    ${u(c)}: ${u(label, 200)}${c === 'resume_checkpoint' ? ' — resolve with --accept-seller-count' : ''} (ending never co-signs the disputed totals)`);
          }
        } else if (e.type === 'review') {
          for (const line of reviewLines(withWarnings(e, noted), u)) io.log(line);
          io.log(`    j41-dispatcher approvals approve|deny ${u(e.id)}`);
        } else if (e.asked.mode === ONCE) {
          for (const line of purchaseLines(withWarnings(e, noted), u)) io.log(line);
        } else {
          io.log(`${u(e.id)}  ${u(e.harness.name || e.harness.id)}  ${u(e.asked.kind)}${e.asked.datasetId ? ` dataset ${u(e.asked.datasetId)}` : ''} ${u(e.asked.mode)} ${u(e.asked.term ?? '-')}d  budget ${u(e.asked.budget)}  first ${u(e.price.firstPayment)} ${u(e.price.currency || '')}  seller ${u(e.asked.seller)}  (${u(e.queueReason)}${e.termsChanged ? ', terms changed' : ''})`);
          if (e.warning) io.log(`    BEFORE YOU APPROVE: ${u(e.warning, 4000)}`);
          io.log(`    ${purposeOf(e, u, 1000)}`);
          io.log(`    today ${u(e.spend.today)} → ${u(e.spend.after)}  sovguard ${e.sovguard ? 'on' : 'off'}  ended early: ${e.seller && e.seller.record ? u(e.seller.record.endedEarly) : '?'}  not served: ${e.seller && e.seller.record ? u(e.seller.record.notServedReports) : '?'}  expires ${u(e.expiresAt)}`);
        }
        const warning = noted?.get(namedIn(e)[0]);
        const mark = e.asked?.mode !== ONCE && e.type !== 'review' && (e.type === 'notice' ? markOf(warning) : markOrNotSaid(warning)); // a purchase and a review have it under the name, and a notice waits for nothing
        if (mark) io.log(`    ${mark}`);
      }
      return q;
    }
    case 'approve': {
      if (!id) throw new Error('Name the request: approvals approve <id> [--add-rule]');
      const r = await controlCall('POST', `/v1/owner/approvals/${encodeURIComponent(id)}/approve`, { addRule: o.addRule === true }, opts);
      if (isReview(id)) { io.log(`Approved ${id}: ${reviewSaid(r)}.`); return r; }
      io.log(`Approved ${id}: ${r.state}${o.addRule ? ' (a rule now allows this purchase)' : ''}.`);
      return r;
    }
    case 'deny': {
      if (!id) throw new Error('Name the request: approvals deny <id> [--add-rule]');
      const r = await controlCall('POST', `/v1/owner/approvals/${encodeURIComponent(id)}/deny`, { addDenyRule: o.addRule === true }, opts);
      if (isReview(id)) { io.log(`Denied ${id}: ${reviewSaid(r)}.`); return r; }
      io.log(`Denied ${id}${o.addRule ? ' (a rule now denies this purchase)' : ''}.`);
      return r;
    }
    case 'resolve': {
      if (!id || !args[1]) throw new Error('approvals resolve <contract-id> resume|resume_accept_seller_count|resume_checkpoint [--accept-seller-count]|end|dispute|withdraw');
      // Fable fix A2: --accept-seller-count lets a resume (resume_checkpoint) take a seller's count past yours.
      const body = { choice: args[1], ...(o.acceptSellerCount === true ? { acceptSellerCount: true } : {}) };
      const r = await controlCall('POST', `/v1/owner/contracts/${encodeURIComponent(id)}/pause-resolution`, body, opts);
      io.log(`Contract ${id}: ${args[1]}.`);
      return r;
    }
    case 'payment': {
      const how = args[1];
      if (!id || !how) throw new Error('approvals payment <contract-id> <txid>|not-sent [--topup <n>]');
      const body = how === 'not-sent' ? { sent: false } : { txid: how };
      if (o.topup !== undefined) {
        if (!/^[0-9]+$/.test(String(o.topup))) throw new Error('--topup is the top-up\'s number, from 0');
        body.topup = Number(o.topup);
      }
      const r = await controlCall('POST', `/v1/owner/contracts/${encodeURIComponent(id)}/payment`, body, opts);
      io.log(`Contract ${id}: ${body.topup !== undefined ? `top-up #${body.topup}` : 'first payment'} settled as ${how === 'not-sent' ? 'not sent' : `sent (${how})`}.`);
      return r;
    }
    default:
      throw new Error(`Unknown approvals action ${action}: list | approve | deny | resolve | payment`);
  }
}

module.exports = {
  namedIn, purchaseLines, purposeOf, reviewLines, withWarnings,
  defaultAlias, listingRefusal, datasetTerms,
  createApprovals, unconfirmedWith, lastAnswered, verifyAuditLog, approvalRoutes, runApprovalsCommand, escapeText, PENDING_MAX, EXPIRE_MS, RESOLUTIONS,
};
