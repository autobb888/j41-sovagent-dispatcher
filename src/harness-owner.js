'use strict';
/**
 * Stage 1D Task 5: the owner routes (I10), the spend summary, and auto top-up (map §3.5).
 *
 * Every route here is under /v1/owner/: the control server gives it the owner's token only (a harness token gets 403).
 * Each has a CLI twin, which 1E's parity test checks. Money always goes through 1C's engines and the spend gate: a
 * route never sends, it asks the engine, and the engine asks the gate (an over-budget top-up is refused before any
 * send).
 *
 * The spend summary is read from the gate's own send records (spend-policy's history), attributed through the
 * approval queue (a contract's localId → its request → harness and rule), so what the owner sees is what was sent.
 *
 * Auto top-up: a rule's `autoTopUp {belowPct, amount}` tops a live metered contract up when its verified balance
 * falls below belowPct of its deposits — once per crossing (the balance must rise above the line again before the
 * next one), within the rule's daily cap and the gate. A gate refusal is shown on the contract and not retried for
 * that crossing; a retryable one (the gate's cooldown, its hourly cap) is tried again after 5 minutes.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { sats, localDay, ruleNote } = require('./harness-buylist');
const { sendsOf } = require('./spend-policy');
const { feeOf, unknownPayments, unreportedPayments } = require('./access-contract-buyer');
const { unconfirmedWith, lastAnswered } = require('./harness-approvals');
const { unconfirmedSince, behindBy, CLOSE_AFTER_S } = require('./access-contract-seller');

const DEFAULT_DIR = () => path.join(os.homedir(), '.j41', 'dispatcher');
const RETRY_MS = 5 * 60 * 1000;
const TICK_MS = 60 * 1000;
const SLOT_STATES = new Set(['requested', 'accepted', 'active', 'paused', 'suspended']);
const httpErr = (status, code, message) => Object.assign(new Error(message), { status, code });

function amount(v) {
  const s = BigInt(v);
  const neg = s < 0n;
  const a = neg ? -s : s;
  const i = a / 100000000n;
  const f = a % 100000000n;
  return `${neg ? '-' : ''}${f === 0n ? `${i}` : `${i}.${f.toString().padStart(8, '0').replace(/0+$/, '')}`}`;
}
/** A ledger amount, which may be negative (a seller statement can run past the deposits). null if unreadable. */
function signedSats(v) {
  const m = /^(-?)(0|[1-9][0-9]{0,11})(\.[0-9]{1,8})?$/.exec(String(v ?? ''));
  if (!m) return null;
  const x = sats(`${m[2]}${m[3] || ''}`);
  return m[1] ? -x : x;
}
const monthOf = (ms) => localDay(ms).slice(0, 7);
const recordSats = (r) => BigInt(Math.round(Number(r.amount) * 1e8));

function writeAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/** A 1C error as an HTTP answer: unknown → 404, a bad input → 400, anything else 1C refused → 409. */
function asHttp(e) {
  if (!e || Number.isInteger(e.status)) return e;
  if (!e.code) return httpErr(400, 'bad_request', e.message);
  if (e.code === 'unknown_contract' || e.code === 'harness_not_found') return httpErr(404, e.code, e.message);
  if (/^bad_/.test(e.code)) return httpErr(400, e.code, e.message);
  return httpErr(409, e.code, e.message);
}
const guard = (fn) => async (ctx) => {
  try { return await fn(ctx); } catch (e) { throw asHttp(e); }
};

// ── auto top-up ──────────────────────────────────────────────────────────────────────────────────────────────────
/** 1C's top-up refusals that come before its wallet send: nothing moved. Any other throw may follow a send. */
const BEFORE_SEND = new Set(['not_live', 'not_active', 'unknown_contract', 'not_metered', 'bad_amount', 'topup_in_progress', 'gate_refused', 'wallet', 'contract_paused']);
/**
 * Fable fix A1: a contract the engine has paused (or Junction41 holds paused), or one under an open dispute, is never
 * topped up on its own. A suspended one is: Junction41 suspends only for credit, and a payment reactivates it.
 */
const held = (c) => Boolean(c.paused) || c.state === 'paused' || Boolean(c.dispute && c.dispute.state === 'open');
/**
 * 2B Task 5: one query's price, for a data contract metered by the query (null for any other: a model contract, a pass).
 * The seller answers such a contract 402 no_credit while less than this is free, and Junction41 suspends it for credit
 * only at 0, so it can stop at 0 < balance < one query's price with nothing else to say so: 1C's contract.low_credit
 * fires at its 10% line, which a large deposit keeps far below one query.
 */
function unitOf(c) {
  if (c.kind !== 'data' || c.mode === 'pass') return null;
  const u = signedSats(c.terms && c.terms.unitPrice);
  return u !== null && u > 0n ? u : null;
}

function createAutoTopUp({
  dir = DEFAULT_DIR(), approvals, buylists, ruleSpend, fleet, emit = () => {}, now = Date.now, log = () => {}, everyMs = TICK_MS,
  harnessRevoked = () => false,
}) {
  const FILE = path.join(dir, 'autotopup.json');
  let st = {};
  try { st = JSON.parse(fs.readFileSync(FILE, 'utf8')).contracts || {}; } catch { st = {}; }
  const inflight = new Set();
  let timer = null;
  let ticking = null;
  const save = () => writeAtomic(FILE, { v: 1, contracts: st });

  const fresh = () => ({ low: false, crossing: 0, fired: 0, skipped: null, lastError: null, retryAt: null, short: false });

  /** 2B Task 5: a data contract crossing below one query's price is told once (contract.no_credit), rule or no rule. */
  function creditWatch(c, unit) {
    const balance = signedSats((c.ledger || {}).balance);
    if (unit === null || balance === null) return;
    const s = st[c.nonce] || fresh();
    st[c.nonce] = s;
    const short = balance < unit;
    if (short === Boolean(s.short)) return;
    s.short = short;
    save();
    if (short) emit('contract.no_credit', { localId: c.nonce, contractId: c.id || null, balance: String(c.ledger.balance), unitPrice: String(c.terms.unitPrice) });
  }

  async function one(c) {
    const localId = c.nonce;
    if (held(c)) return;
    const unit = unitOf(c);
    creditWatch(c, unit);
    const req = approvals.forContract(localId);
    if (!req || !req.ruleId || c.mode === 'pass' || harnessRevoked(req.harnessId)) return;
    const rule = (buylists.get(req.harnessId) || []).find((r) => r.id === req.ruleId && r.effect === 'allow');
    if (!rule || !rule.autoTopUp) return;
    const L = c.ledger || {};
    const balance = signedSats(L.balance);
    const deposits = signedSats(L.deposits);
    if (balance === null || deposits === null || deposits <= 0n) return;
    const s = st[localId] || fresh();
    st[localId] = s;
    // Below the rule's line, or (2B Task 5) a data contract with less than one query's price free: either is low.
    const low = balance * 100n < deposits * BigInt(rule.autoTopUp.belowPct) || (unit !== null && balance < unit);
    if (!low) {
      if (s.low) { s.low = false; save(); }
      return;
    }
    if (!s.low) {
      Object.assign(s, { low: true, crossing: s.crossing + 1, skipped: null, lastError: null, retryAt: null });
      save();
    }
    if (s.fired === s.crossing || inflight.has(localId)) return;
    const t = now();
    if (s.retryAt && t < s.retryAt) return;
    const value = rule.autoTopUp.amount;
    const outlay = sats(value) + sats(feeOf(value));
    const spent = BigInt((ruleSpend.today(req.harnessId, t) || {})[rule.id] || '0');
    if (spent + outlay > sats(rule.dailyCap)) {
      const mark = `${s.crossing}:${localDay(t)}`;
      if (s.skipped !== mark) {
        s.skipped = mark;
        save();
        emit('contract.autotopup_skipped', { localId, contractId: c.id || null, reason: 'daily_cap' });
      }
      return;
    }
    inflight.add(localId);
    // Review I3: the firing and its spend are on disk before the money moves. A restart mid-send never fires this
    // crossing again, and the day counts the send. Only a refusal that came before the send gives them back.
    const prior = s.fired;
    Object.assign(s, { fired: s.crossing, lastError: null, retryAt: null });
    ruleSpend.add(req.harnessId, rule.id, amount(outlay), t);
    save();
    try {
      await fleet.topUp(localId, value);
      emit('contract.autotopup', { localId, contractId: c.id || null, amount: value });
    } catch (e) {
      const reason = (e && e.code) || 'error';
      s.lastError = reason;
      if (BEFORE_SEND.has(reason)) {
        ruleSpend.giveBack(req.harnessId, rule.id, amount(outlay), t);
        if (e.retryable === true) Object.assign(s, { fired: prior, retryAt: t + RETRY_MS });
      }
      log(`[harness] auto top-up of ${localId.slice(0, 12)}… refused: ${reason}`);
      emit('contract.autotopup_failed', { localId, contractId: c.id || null, reason });
    } finally {
      inflight.delete(localId);
      save();
    }
  }

  async function tick() {
    if (ticking) return ticking;
    ticking = (async () => {
      for (const c of fleet.live()) {
        try { await one(c); } catch (e) { log(`[harness] auto top-up: ${e.message}`); }
      }
    })().finally(() => { ticking = null; });
    return ticking;
  }

  return {
    tick,
    status: (localId) => {
      const s = st[localId];
      return s ? { low: s.low, crossing: s.crossing, lastError: s.lastError, retryAt: s.retryAt ? new Date(s.retryAt).toISOString() : null } : null;
    },
    start() {
      if (!timer) { timer = setInterval(() => { tick().catch(() => {}); }, everyMs); timer.unref(); }
    },
    stop() { if (timer) clearInterval(timer); timer = null; },
  };
}

// ── spend ────────────────────────────────────────────────────────────────────────────────────────────────────────
/**
 * Today's and this month's spend, per harness and per rule, from the gate's send records; and what the gate has
 * left: the kill switch, the hourly sends, and each live contract's sends and budget.
 */
function spendSummary({ approvals, fleet, history, limits, suspended, contractMaxSends, dailyRules = () => [], now = Date.now }) {
  const H = history();
  const t = now();
  const day = localDay(t);
  const month = monthOf(t);
  const owners = new Map();
  for (const r of approvals.list()) for (const l of r.attempts || []) owners.set(l, r);
  const blank = () => ({ total: 0n, byHarness: {}, byRule: {} });
  const today = blank();
  const thisMonth = blank();
  const add = (into, req, v) => {
    into.total += v;
    const h = req ? req.harnessId : '_other';
    const k = req ? `${req.harnessId}/${req.ruleId || '_owner'}` : '_other';
    into.byHarness[h] = (into.byHarness[h] || 0n) + v;
    into.byRule[k] = (into.byRule[k] || 0n) + v;
  };
  for (const [key, recs] of Object.entries(H.perJob || {})) {
    if (!key.startsWith('contract:')) continue;
    const req = owners.get(key.slice('contract:'.length)) || null;
    for (const r of recs) {
      const v = recordSats(r);
      if (monthOf(r.timestamp) !== month) continue;
      add(thisMonth, req, v);
      if (localDay(r.timestamp) === day) add(today, req, v);
    }
  }
  const out = (x) => ({
    total: amount(x.total),
    byHarness: Object.fromEntries(Object.entries(x.byHarness).map(([k, v]) => [k, amount(v)])),
    byRule: Object.fromEntries(Object.entries(x.byRule).map(([k, v]) => [k, amount(v)])),
  });
  const LIM = limits();
  const recent = sendsOf(H, 'payment').filter((r) => r.timestamp > t - 3_600_000).length; // as the gate counts its hour
  return {
    today: out(today),
    month: out(thisMonth),
    // The ceilings today's and this month's spend are held against. The only daily ceilings the dispatcher holds are the
    // buy-list rules' daily caps (what each rule may spend per local day); no monthly ceiling exists, and it says so.
    ceilings: {
      daily: dailyRules().map((r) => {
        const spent = BigInt(r.spentSats || '0');
        const cap = sats(String(r.dailyCap));
        return { harnessId: r.harnessId, ruleId: r.ruleId, cap: amount(cap), spentToday: amount(spent), left: amount(cap > spent ? cap - spent : 0n) };
      }),
      monthly: null,
      hourly: { limit: LIM.maxSendsPerHour, left: Math.max(0, LIM.maxSendsPerHour - recent) },
    },
    gate: {
      suspended: suspended(),
      hourlySendsLeft: Math.max(0, LIM.maxSendsPerHour - recent),
      hourlyLimit: LIM.maxSendsPerHour,
      contracts: fleet.live().map((c) => {
        const recs = (H.perJob || {})[`contract:${c.nonce}`] || [];
        const sent = recs.reduce((a, r) => a + recordSats(r), 0n);
        return { localId: c.nonce, agentId: c.agentId, sendsLeft: Math.max(0, contractMaxSends - recs.length), budgetLeft: amount(sats(String(c.budget)) - sent) };
      }),
    },
  };
}

// ── views ────────────────────────────────────────────────────────────────────────────────────────────────────────
/** Uptime from the buyer's own measurements of the seller's answers; null when no call was measured. */
function uptimeOf(L) {
  const m = L && L.measure;
  if (!m || !m.calls) return null;
  const { measureSummary } = require('./access-contract-buyer');
  const s = measureSummary(m);
  return { calls: s.calls, errors: s.errors, timeouts: s.timeouts, okPct: Math.round(((s.calls - s.errors - s.timeouts) / s.calls) * 1000) / 10, p50Ms: s.p50Ms, p95Ms: s.p95Ms };
}
/**
 * Where a contract is: 'active' (not ended), 'settling' (ended, Junction41 has not recorded its settlement) or 'settled'
 * (the record holds settledAt, which is `at`). A seller record settled before settledAt was kept has only `settled: true`.
 * null where the record holds no state, or the contract never ran (refused, expired unpaid).
 */
function settlementOf(c) {
  if (typeof c.settledAt === 'string' && c.settledAt) return { status: 'settled', at: c.settledAt };
  if (c.settled === true) return { status: 'settled', at: null };
  if (c.state === 'ended') return { status: 'settling', at: null };
  if (['requested', 'accepted', 'active', 'paused', 'suspended'].includes(c.state)) return { status: 'active', at: null };
  return null;
}
/** Top-ups sent to a contract that had ended, which the engine marked `owed`: money Junction41 files as a refund. */
function lateTopUpsOf(c) {
  const owed = (c.topups || []).filter((tu) => tu && tu.owed === true);
  let total = 0n;
  for (const tu of owed) { const v = signedSats(tu.amount); if (v !== null) total += v; }
  return { amount: amount(total), count: owed.length };
}
/** The refund Junction41 computed at settlement (the record's refundOwed, once settled), and the buyer's late top-ups. */
function refundOwedOf(c, { buyer }) {
  const settled = settlementOf(c);
  const atSettlement = settled && settled.status === 'settled' && typeof c.refundOwed === 'string' ? c.refundOwed : null;
  return { atSettlement, lateTopUps: buyer ? lateTopUpsOf(c) : null };
}
function closingOf(c) {
  if (c.state !== 'ended' || c.outcome !== 'active') return null;
  const cp = c.ledger && c.ledger.cp;
  if (cp && cp.final) return { status: 'signed', units: cp.units ?? null, price: cp.price ?? null };
  const last = cp && cp.seq > 0 ? { units: cp.units ?? null, price: cp.price ?? null } : null;
  return c.closingFailed ? { status: 'not_signed', reason: c.closingFailed.reason || null, last } : { status: c.settledAt ? 'not_signed' : 'being_made', last };
}
// W3 (I1 a): a payment that the Verus node that the seller's computer asks does not show, in the words every owner view prints (the CLI, the
// operator screen, the web page). `at` is now, in seconds. null: nothing to say.
const lasted = (s) => { const n = Math.max(1, Math.floor(s / 60)); return n < 120 ? `${n} minute${n === 1 ? '' : 's'}` : `${Math.floor(n / 60)} hours`; };
/** The contract this dispatcher bought: what its seller answers (the engine's `refusing`), once the owner has been told. */
function unconfirmedBought(c) {
  const r = c.refusing;
  if (c.state !== 'active' || !r || !r.told || !Number.isInteger(r.unconfirmedSince)) return null;
  const txids = [c.txid, ...(c.topups || []).map((t) => t && t.txid)].filter(Boolean);
  return {
    txids, since: r.unconfirmedSince,
    text: `The seller answers no calls: the Verus node that the seller's computer asks has not confirmed your payment (${txids.join(', ')}): it had waited ${lasted(lastAnswered(c).at - r.unconfirmedSince)} for it ${lastAnswered(c).text}. Junction41 has the payment: do not pay again. `
      + `Calls work once that node shows it. An honest seller ends the contract after an hour, and Junction41 works out your refund; to end it yourself: contracts end ${c.id}`,
  };
}
/** Fix round 2: a purchase that the seller left unanswered for this buyer's earlier payment (`records`: every contract bought). */
function leftUnanswered(c, records) {
  if (c.outcome !== 'seller_unavailable') return null;
  const u = unconfirmedWith(records.filter((x) => x.agentId === c.agentId), c.seller);
  return u && { ...u, text: `${u.text} Nothing was paid for this one.` };
}
/**
 * The contract this dispatcher sold: its payments that this dispatcher's node has not confirmed, once the short looks ran
 * out. `closed`: whose new contracts they hold up, 'buyer' (this buyer's), 'all' (the node is `behind` by so many blocks,
 * which closes the sovagent to everyone) or null. A settled contract that the owner has answered for has nothing left to say.
 */
function unconfirmedSold(c, at, behind) {
  const held = Object.entries(c.unconfirmedAt || {}).filter(([, x]) => x.told || x.ack);
  const open = unconfirmedSince(c, { acked: false });
  if (!held.length || (c.settled && open === null)) return null;
  const since = Math.min(...held.map(([, x]) => x.since));
  const closed = open === null || at - open <= CLOSE_AFTER_S ? null : behind ? 'all' : 'buyer';
  const live = ['active', 'paused', 'suspended'].includes(c.state);
  const txids = held.map(([t]) => t);
  return {
    txids, since, closed,
    text: `${live ? '' : 'This contract is over. '}The Verus node that this computer asks has not confirmed the payment that Junction41 reports (${txids.join(', ')}) for ${lasted(at - since)}. Check that it is running and in sync. `
      + (live ? 'Calls that only this payment would pay for are refused, and after an hour the contract is ended. ' : '')
      + 'A refund of money your node has not seen is held until it does, or until you approve it: refunds list'
      + (closed === 'all' ? `. Your node is ${behind} blocks behind Junction41's, so no new contract is accepted from anyone until it has caught up` : '')
      + (closed === 'buyer' ? `. Nothing more is accepted from this buyer until your node shows the payment, or until you ${live ? 'end this contract' : 'answer for it'}: contracts end --sold ${c.id}` : ''),
  };
}
function buyerView(c, { approvals, autoTopUp, at = Math.floor(Date.now() / 1000), records = [] }) {
  const L = c.ledger || {};
  const req = approvals.forContract(c.nonce);
  return {
    agentId: c.agentId, localId: c.nonce, id: c.id || null, state: c.state, step: c.step, outcome: c.outcome, outcomeReason: c.outcomeReason || null,
    seller: c.seller, listing: c.listing, kind: c.kind || 'model', datasetId: c.kind === 'data' ? c.datasetId || null : null,
    mode: c.mode, term: c.term ?? null, budget: c.budget, price: c.price || null, currency: c.currency || null,
    paused: c.paused ? { reason: c.paused.reason || null } : null, balance: L.balance ?? null, deposits: L.deposits ?? null, low: L.low === true,
    harnessId: req ? req.harnessId : null, requestId: req ? req.id : null, pred: c.pred || null,
    autoTopUp: autoTopUp.status(c.nonce),
    paymentUnknown: unknownPayments(c),
    // Wiring fix wave (audit 5): payments that went out and that Junction41 has not taken yet (they are being reported).
    paymentUnreported: unreportedPayments(c),
    unconfirmed: unconfirmedBought(c) || leftUnanswered(c, records),
    // 1F: the end-of-contract review: the harness's rating, and whether it was sent.
    review: c.review ? { rating: c.review.rating ?? null, sent: c.review.sent === true, optedOut: c.review.optedOut === true } : null,
    // 1E: what the local record holds for the owner's contract table. null = not held (the page says "not reported").
    sovguard: typeof c.sovguard === 'boolean' ? c.sovguard : null,
    settlement: settlementOf(c),
    // Wiring fix wave (audit 4): an ended contract's closing checkpoint: signed by both, not signed (and why: Junction41
    // settles from the last one both signed), or still being made. null: not ended.
    closing: closingOf(c),
    refundOwed: refundOwedOf(c, { buyer: true }),
    uptime: uptimeOf(L),
    // 2B final fix wave (I3), a data contract: queries sent whose receipts never came: `open` is what the next checkpoint
    // may still pay for, `paid` what checkpoints have.
    unreceipted: c.kind === 'data' ? { open: L.unreceipted || 0, paid: L.unreceiptedPaid || 0 } : null,
    // The dispute the engine keeps for this contract (open or found), so "withdraw" is offered only while one is open.
    dispute: c.dispute ? { id: c.dispute.id ?? null, state: c.dispute.state ?? null, how: c.dispute.how ?? null } : null,
  };
}
/** `behind`: by how many blocks the node is behind, when that closes this sovagent to everyone (behindBy), or 0. */
function sellerView(agentId, c, at = Math.floor(Date.now() / 1000), behind = 0) {
  return {
    agentId, localId: c.nonce, id: c.id || null, state: c.state, listing: c.listing, kind: c.kind || 'model', datasetId: c.kind === 'data' ? c.datasetId || null : null,
    mode: c.mode, term: c.term ?? null, buyer: c.buyer || null,
    price: c.price || null, currency: c.currency || null, credited: ((c.ledger && c.ledger.creditedTxids) || []).length,
    unconfirmed: unconfirmedSold(c, at, behind),
    sovguard: typeof c.sovguard === 'boolean' ? c.sovguard : null,
    settlement: settlementOf(c),
    refundOwed: refundOwedOf(c, { buyer: false }), // what the seller must pay, once settled
    uptime: null, // uptime is the buyer's own measurement
  };
}

/** The owner routes for harnesses, buy lists, buyer contracts, spend and the seller side. */
function ownerRoutes({ registry, buylists, approvals, fleet, autoTopUp, ruleSpend, spend, sellerRuntimes, agentIds, now = Date.now }) {
  const harness = (id) => registry.get(id); // 404 when unknown
  const sellers = async () => {
    const all = await Promise.all([...(sellerRuntimes() || new Map())].map(async ([agentId, rt]) => {
      const records = (rt.store && rt.store.list()) || [];
      const at = Math.floor(now() / 1000);
      const behind = await behindBy(records, at, rt.nodeLag || (async () => null));
      return records.filter((c) => c.role === 'seller').map((c) => sellerView(agentId, c, at, behind));
    }));
    return all.flat();
  };
  /** A buy list as shown: a rule naming a mode that is not sold now carries why, as `note` (saving the list drops it). */
  const shown = (rules) => rules.map((r) => { const note = ruleNote(r); return note ? { ...r, note } : r; });
  return [
    { method: 'GET', path: '/v1/owner/harnesses', handler: () => ({ status: 200, body: { data: registry.list() } }) },
    {
      method: 'POST', path: '/v1/owner/harnesses', handler: guard(async ({ body }) => {
        if (body.buyerAgent != null && !agentIds().includes(body.buyerAgent)) throw httpErr(400, 'bad_agent', `This dispatcher runs no agent ${body.buyerAgent}`);
        const r = await registry.addHarness({
          name: body.name, callbackUrl: body.callbackUrl || null, aliases: body.aliases || [], buyerAgent: body.buyerAgent ?? null, typedByOwner: true,
        });
        return { status: 200, body: { data: r } };
      }),
    },
    { method: 'POST', path: '/v1/owner/harnesses/:id/rotate', handler: guard(async ({ params }) => ({ status: 200, body: { data: await registry.rotateToken(params.id) } })) },
    { method: 'DELETE', path: '/v1/owner/harnesses/:id', handler: guard(({ params }) => ({ status: 200, body: { data: registry.revoke(params.id) } })) },
    { method: 'GET', path: '/v1/owner/harnesses/:id/buylist', handler: guard(({ params }) => { harness(params.id); return { status: 200, body: { data: shown(buylists.get(params.id)) } }; }) },
    {
      method: 'PUT', path: '/v1/owner/harnesses/:id/buylist', handler: guard(({ params, body }) => {
        harness(params.id);
        return { status: 200, body: { data: shown(buylists.put(params.id, body.rules)) } };
      }),
    },
    { method: 'GET', path: '/v1/owner/contracts', handler: () => {
      const records = fleet.listContracts();
      return { status: 200, body: { data: records.map((c) => buyerView(c, { approvals, autoTopUp, records })) } };
    } },
    {
      // Owner round: ending keeps an open dispute (it still gets its finding); the route below withdraws it.
      method: 'POST', path: '/v1/owner/contracts/:id/end', handler: guard(async ({ params }) => ({
        status: 200, body: { data: (await fleet.endContract(params.id, 'buyer')) ?? null },
      })),
    },
    {
      method: 'POST', path: '/v1/owner/contracts/:id/dispute/withdraw', handler: guard(async ({ params }) => ({
        status: 200, body: { data: await fleet.withdrawDispute(params.id) },
      })),
    },
    {
      method: 'POST', path: '/v1/owner/contracts/:id/topup', handler: guard(async ({ params, body }) => {
        // Fable fix A1: a paused or disputed contract refuses a top-up (409 contract_paused) unless the owner forces it
        // (the CLI's --force; the web never sends it).
        const r = await fleet.topUp(params.id, body.amount, { force: body.force === true });
        // The owner's own top-up counts on the harness's day under `_owner`, never against a rule's cap.
        const c = fleet.listContracts().find((x) => x.nonce === params.id || x.id === params.id);
        const req = c && approvals.forContract(c.nonce);
        // It is paid already, and `_owner` limits nothing: a file that can't be read is said, and doesn't undo the answer.
        try { if (req && r && r.amount) ruleSpend.add(req.harnessId, '_owner', amount(sats(String(r.amount)) + sats(String(r.fee || feeOf(r.amount)))), now()); } catch (e) { console.error(`[harness] ${e.message}`); }
        return { status: 200, body: { data: r } };
      }),
    },
    {
      // A payment the engine could not name: the owner checked the wallet. { txid } or { sent: false }; `topup` picks a top-up.
      method: 'POST', path: '/v1/owner/contracts/:id/payment', handler: guard(async ({ params, body }) => {
        const choice = {};
        if (body.txid !== undefined) choice.txid = body.txid;
        if (body.sent !== undefined) choice.sent = body.sent;
        if (body.topup !== undefined) choice.topup = body.topup;
        return { status: 200, body: { data: await fleet.settlePayment(params.id, choice) } };
      }),
    },
    { method: 'GET', path: '/v1/owner/spend', handler: () => ({ status: 200, body: { data: spend() } }) },
    { method: 'GET', path: '/v1/owner/seller/contracts', handler: guard(async () => ({ status: 200, body: { data: await sellers() } })) },
    // 1F Task 8: the seller's open contract disputes, and the owner's answer (nothing answers on its own).
    {
      method: 'GET', path: '/v1/owner/seller/disputes', handler: () => {
        const out = [];
        for (const [agentId, rt] of sellerRuntimes() || new Map()) {
          if (rt && typeof rt.disputes === 'function') for (const d of rt.disputes()) out.push({ agentId, ...d });
        }
        return { status: 200, body: { data: out } };
      },
    },
    {
      method: 'POST', path: '/v1/owner/seller/contracts/:id/answer', handler: guard(async ({ params, body }) => {
        if (body.answer !== 'accept' && body.answer !== 'reject') throw httpErr(400, 'bad_answer', 'An answer is accept or reject');
        for (const [, rt] of sellerRuntimes() || new Map()) {
          if (!rt || !rt.store || typeof rt.answerDispute !== 'function') continue;
          if (!rt.store.list().some((c) => c.role === 'seller' && c.id === params.id)) continue;
          return { status: 200, body: { data: await rt.answerDispute(params.id, body.answer) } };
        }
        throw httpErr(404, 'unknown_contract', `No seller contract ${String(params.id).slice(0, 64)}`);
      }),
    },
    {
      // 2B final fix wave (I2): the owner ends a contract its agent sold (J41-CONTRACT-END By:seller, seller_revoked).
      method: 'POST', path: '/v1/owner/seller/contracts/:id/end', handler: guard(async ({ params }) => {
        for (const [, rt] of sellerRuntimes() || new Map()) {
          if (!rt || !rt.store || typeof rt.endSold !== 'function') continue;
          if (!rt.store.list().some((c) => c.role === 'seller' && c.id === params.id)) continue;
          return { status: 200, body: { data: await rt.endSold(params.id) } };
        }
        throw httpErr(404, 'unknown_contract', `No seller contract ${String(params.id).slice(0, 64)}`);
      }),
    },
    {
      method: 'GET', path: '/v1/owner/seller/capacity', handler: () => {
        const { poolStats } = require('./access-contract-admission');
        const pools = poolStats();
        const held = new Map();
        for (const [agentId, rt] of sellerRuntimes() || new Map()) {
          for (const c of (rt.store && rt.store.list()) || []) {
            if (c.role !== 'seller' || !SLOT_STATES.has(c.state)) continue;
            // 2B final fix wave (I4): a data contract's slot is its dataset's (its pool); a model contract's the listing's.
            const k = `${agentId}\u0000${c.listing}\u0000${c.datasetId || ''}`;
            held.set(k, (held.get(k) || 0) + 1);
          }
        }
        return {
          status: 200,
          body: {
            data: {
              pools, queueDepth: pools.reduce((a, p) => a + (p.queued || 0), 0),
              slotsHeld: [...held].map(([k, n]) => {
                const [agentId, listing, dataset] = k.split('\u0000');
                return { agentId, listing, ...(dataset ? { dataset } : {}), held: n };
              }),
            },
          },
        };
      },
    },
  ];
}

module.exports = { ownerRoutes, buyerView, sellerView, createAutoTopUp, spendSummary, asHttp, RETRY_MS };
