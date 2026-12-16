'use strict';
/**
 * Stage 1D Task 9: auto-renew (spec §5.3, R10, R11).
 *
 * Every minute, for each live contract a harness bought:
 *   - within 24 hours of its effective term end (Junction41's term_end, extensions included), and only if the first
 *     buy-list rule covering it is an allow rule with auto-renew on, a renewal is asked once. It goes through the
 *     approvals path like any request: the rule is re-run against the current terms (a price above the rule's limits,
 *     or above the renewed contract's own price, goes to the owner's queue), the daily cap and the spend gate apply,
 *     and 1C buys it naming its predecessor, with the rule's carry-credit choice (metered only).
 *   - the renewal keeps the alias; the base_url switches to it at the predecessor's effective term end, and 1C ends
 *     the predecessor (its Final:1 checkpoint) once the calls in flight on it have finished (switchDue).
 *   - a contract that will not be renewed — its mode is not sold now (contract-modes.js), the rule is off, no rule, a deny
 *     rule, or the renewal was refused, failed in 1C, denied by the owner or left to expire — sends `contract.expiring`
 *     with the reason, once (R10).
 *
 * State: renew.json (0600): per predecessor, the renewal asked (requestId), when, and the reason it was told.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { effectiveEnd } = require('./access-contract-buyer');
const { ruleMatches } = require('./harness-buylist');
const { modeSold, soldText } = require('./contract-modes');

/** R10: a renewal is asked this long (seconds) before the effective term end. */
const WINDOW_S = 24 * 3600;
const EVERY_MS = 60_000;
const DEFAULT_DIR = () => path.join(os.homedir(), '.j41', 'dispatcher');
/** A renewal ask that threw (not a refusal) is tried again after this long (seconds). */
const RETRY_S = 300;

function writeAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * @param {object} o
 * @param {string} [o.dir] - the front door's directory (~/.j41/dispatcher)
 * @param {object} o.approvals - Task 4/6: submit(harnessId, body, internal), get(id), forContract(localId)
 * @param {object} o.buylists - Task 3: get(harnessId) → rules
 * @param {object} o.fleet - Task 5: live(), switchDue()
 * @param {Function} o.emit - (type, data): the front door's internal events (the harness's log and callbacks)
 * @param {Function} [o.now] - milliseconds
 */
function createAutoRenew({ dir = DEFAULT_DIR(), approvals, buylists, fleet, emit = () => {}, now = Date.now, log = () => {}, everyMs = EVERY_MS }) {
  const FILE = path.join(dir, 'renew.json');
  let st = {};
  try { st = JSON.parse(fs.readFileSync(FILE, 'utf8')).contracts || {}; } catch { st = {}; }
  const save = () => writeAtomic(FILE, { v: 1, contracts: st });

  /**
   * The first rule covering the contract (kind, seller, listing, and a data contract's dataset), whatever its limits: the
   * one that decides. A rule pinned to a dataset covers that dataset's renewals.
   */
  const ruleFor = (r) => (buylists.get(r.harnessId) || []).find((x) => ruleMatches(x, {
    kind: r.kind, seller: r.seller, listingId: r.listingId, ...(r.kind === 'data' ? { datasetId: r.datasetId } : {}),
  })) || null;

  /** Once per contract: it ends at its term end, unrenewed, and why. */
  function tell(c, r, reason) {
    const s = st[c.nonce] || {};
    if (s.told) return;
    st[c.nonce] = { ...s, told: reason };
    save();
    emit('contract.expiring', { localId: c.nonce, contractId: c.id || null, harnessId: r.harnessId, state: c.state, reason });
  }

  /** A renewal already asked: told if it ended without a contract. */
  function follow(c, r, s) {
    const q = approvals.get(s.requestId);
    if (!q) return;
    if (q.state === 'refused') tell(c, r, q.reason || 'other');
    else if (q.state === 'expired') tell(c, r, 'request_expired');
  }

  async function ask(c, r, t) {
    if (!modeSold(r.mode)) {
      log(`[harness] contract ${c.nonce.slice(0, 12)}… is not renewed: it is ${r.mode}. ${soldText()}`);
      return tell(c, r, 'mode_not_sold');
    }
    const rule = ruleFor(r);
    if (!rule) return tell(c, r, 'no_rule');
    if (rule.effect !== 'allow') return tell(c, r, 'deny_rule');
    if (!rule.autoRenew) return tell(c, r, 'auto_renew_off');
    let out;
    try {
      // 2B Task 5: a data contract is renewed on its dataset (Junction41 refuses another: CONTRACT_PRED_MISMATCH).
      out = await approvals.submit(r.harnessId, {
        kind: r.kind, ...(r.kind === 'data' ? { datasetId: r.datasetId } : {}), seller: r.seller, listingId: r.listingId, mode: r.mode,
        ...(r.term !== null && r.term !== undefined ? { term: r.term } : {}),
        budget: r.budget, ...(r.deposit ? { deposit: r.deposit } : {}), ...(r.alias ? { alias: r.alias } : {}),
      }, { renewal: true, pred: c.nonce, carry: rule.carryCredit === true && r.mode === 'metered_term' ? 'all' : '0', priorPrice: r.price });
    } catch (e) {
      st[c.nonce] = { ...(st[c.nonce] || {}), retryAt: t + RETRY_S };
      save();
      log(`[harness] renewal of ${c.nonce.slice(0, 12)}… not asked: ${e && e.message}`);
      return undefined;
    }
    st[c.nonce] = { at: t, requestId: out.requestId };
    save();
    return follow(c, r, st[c.nonce]);
  }

  let running = null;
  /** One pass: the due switches first (R10), then each contract in its last 24 hours. */
  function tick() {
    if (running) return running;
    running = (async () => {
      try { await fleet.switchDue(); } catch (e) { log(`[harness] renewal switch: ${e && e.message}`); }
      // Review I6: the same minute's housekeeping files the not-served reports of finished hours.
      if (typeof fleet.fileNotServedDue === 'function') await fleet.fileNotServedDue(log);
      // Owner round: and posts again each pause Junction41 has not recorded.
      if (typeof fleet.postPausesDue === 'function') await fleet.postPausesDue(log);
      // 1F: and reads open disputes again every 10 minutes.
      if (typeof fleet.checkDisputesDue === 'function') await fleet.checkDisputesDue(log);
      // 1F: and sends the end-of-contract reviews that are due.
      if (typeof fleet.sendReviewsDue === 'function') await fleet.sendReviewsDue(log);
      const t = Math.floor(now() / 1000);
      for (const c of fleet.live()) {
        const r = approvals.forContract(c.nonce);
        if (!r) continue; // not bought by a harness
        const end = effectiveEnd(c);
        if (end === null || t >= end || t < end - WINDOW_S) continue;
        const s = st[c.nonce];
        if (s && s.told) continue;
        if (s && s.requestId) { follow(c, r, s); continue; }
        if (s && s.retryAt && t < s.retryAt) continue;
        await ask(c, r, t);
      }
    })().finally(() => { running = null; });
    return running;
  }

  let timer = null;
  return {
    tick,
    /** The renewal state of a contract (its localId), or null. */
    status: (localId) => (st[localId] ? { ...st[localId] } : null),
    start() {
      if (!timer) { timer = setInterval(() => { tick().catch(() => {}); }, everyMs); timer.unref(); }
    },
    stop() { if (timer) clearInterval(timer); timer = null; },
  };
}

module.exports = { createAutoRenew, WINDOW_S, RETRY_S };
