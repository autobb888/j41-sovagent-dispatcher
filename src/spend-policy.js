'use strict';
/**
 * Spend-policy — the dispatcher's outbound-money gate.
 *
 * Extracted VERBATIM from cli.js (P1, spec 2026-08-18): the financial allowlist,
 * the send-history rate limiter and its cross-process lock, and the fleet-wide
 * financial kill switch. cli.js re-imports and re-exports every name below, so
 * suites that import these from cli.js keep working unchanged.
 *
 * Paths are resolved from os.homedir() at require time — identical to cli.js, and
 * the test harness overrides os.homedir() BEFORE requiring cli.js (which requires
 * this module), so a sandboxed HOME still lands here.
 */
const fs = require('fs');
const path = require('path');
const os = require('os');
const { loadDispatcherConfig } = require('./config-loader.js');
const { untrusted } = require('./untrusted.js');
const { parseVrscAmount } = require('./wallet.js'); // string→Number-sats (checked, capped 2^50)
const { flushFolder } = require('./disk-files.js');

const J41_DIR = path.join(os.homedir(), '.j41');
const DISPATCHER_DIR = path.join(J41_DIR, 'dispatcher');

// ── Financial Allowlist (Plan C) ──
const ALLOWLIST_PATH = path.join(os.homedir(), '.j41', 'financial-allowlist.json');

/** The list as it is in the file, with what the MCP server keeps there. Throws when it can't be read. */
function readAllowlist() {
  const list = JSON.parse(fs.readFileSync(ALLOWLIST_PATH, 'utf8'));
  if (!list || typeof list !== 'object' || Array.isArray(list)) throw new Error('it holds no list');
  const rows = (name) => (Array.isArray(list[name]) ? list[name] : []);
  return { ...list, permanent: rows('permanent'), operator: rows('operator'), active_jobs: rows('active_jobs') };
}

/** The list to look at. Where it can't be read nobody is on it, and `unreadable` says why. */
function loadFinancialAllowlist() {
  try {
    if (!fs.existsSync(ALLOWLIST_PATH)) {
      // Create deny-all default
      fs.mkdirSync(path.dirname(ALLOWLIST_PATH), { recursive: true });
      const empty = { permanent: [], operator: [], active_jobs: [] };
      try {
        fs.writeFileSync(ALLOWLIST_PATH, JSON.stringify(empty, null, 2), { flag: 'wx' });
        return empty;
      } catch (e) {
        if (e.code !== 'EEXIST') throw e; // else another program has just made it
      }
    }
    return readAllowlist();
  } catch (err) {
    console.error(`[allowlist] Failed to load ${ALLOWLIST_PATH}: ${err.message} — deny-all mode`);
    return { permanent: [], operator: [], active_jobs: [], unreadable: err.message };
  }
}

/**
 * Reads the list, changes it and writes it in one go, while no other program does (src/payment-lock.js): the MCP server writes here
 * too. The new list takes the place of the old one at once, so that nobody reads half of it. Throws when the lock can't be had, and
 * when the list can't be read: then it isn't written over. `change` says false where nothing is to be written.
 */
function changeAllowlist(change) {
  require('./payment-lock').locked(path.dirname(ALLOWLIST_PATH), () => {
    const list = loadFinancialAllowlist();
    if (list.unreadable) {
      throw new Error(`${ALLOWLIST_PATH} can't be read (${list.unreadable}), so nothing was changed in it. Mend it, or move it away: without the file no address is allowed until you allow it.`);
    }
    if (change(list) === false) return;
    const tmp = `${ALLOWLIST_PATH}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(list, null, 2), { mode: fs.statSync(ALLOWLIST_PATH).mode & 0o777 });
    fs.renameSync(tmp, ALLOWLIST_PATH);
  });
}

/**
 * Stage 1C Task 9 (R11): approving a contract allows its payment address for that contract only, under the allowlist's
 * own `contracts` list (never `active_jobs`, which the refund check reads). Removed when the contract settles.
 */
function allowContractRecipient(nonce, address, seller = null) {
  changeAllowlist((list) => {
    const others = Array.isArray(list.contracts) ? list.contracts.filter((e) => e && e.nonce !== nonce) : [];
    list.contracts = [...others, { nonce, address, seller, addedAt: new Date().toISOString() }];
  });
}

/** Never throws: what else ends with the contract goes on. An entry that stays allows nothing but a payment for this contract. */
function removeContractRecipient(nonce) {
  try {
    changeAllowlist((list) => {
      if (!Array.isArray(list.contracts) || !list.contracts.some((e) => e && e.nonce === nonce)) return false;
      list.contracts = list.contracts.filter((e) => e && e.nonce !== nonce);
      return true;
    });
  } catch (err) {
    console.error(`[allowlist] The address of contract ${String(nonce).slice(0, 12)}… stays on the list: ${err.message}`);
  }
}

function contractRecipientAllowed(allowlist, nonce, address) {
  return Array.isArray(allowlist.contracts) && allowlist.contracts.some((e) => e && e.nonce === nonce && e.address === address);
}

function isAddressInAllowlist(allowlist, address) {
  const all = [
    ...allowlist.permanent.map(e => e.address),
    ...allowlist.operator.map(e => e.address),
    ...allowlist.active_jobs.map(e => e.address),
  ];
  return all.includes(address);
}

/** An entry of a buyer's MCP server says what the hire may cost. Such a buyer can be on this computer, for a hire of a sovagent here. */
const isOurs = (e) => e.amount === undefined;

/** The buyer's address, for a refund. False: it couldn't be noted, and a refund waits for the owner's yes in any case. */
function addActiveJobToAllowlist(jobId, buyerAddress) {
  try {
    changeAllowlist((list) => {
      if (list.active_jobs.some((e) => e.jobId === jobId && isOurs(e))) return false;
      list.active_jobs.push({ address: buyerAddress, jobId, added: new Date().toISOString() });
      console.log(`[allowlist] Added buyer address ${untrusted(buyerAddress, 60)} for job ${jobId}`);
      return true;
    });
    return true;
  } catch (err) {
    console.error(`[allowlist] Failed to add job address: ${err.message}`);
    return false;
  }
}

/** The hire is over here. `ofAll`: for everybody, so what the MCP server noted for it goes too. What stays goes with the next sweep. */
function removeActiveJobFromAllowlist(jobId, { ofAll = false } = {}) {
  try {
    changeAllowlist((list) => {
      const left = list.active_jobs.filter((e) => e.jobId !== jobId || !(ofAll || isOurs(e)));
      if (left.length === list.active_jobs.length) return false;
      list.active_jobs = left;
      console.log(`[allowlist] Removed buyer address for job ${jobId}`);
      return true;
    });
  } catch (err) {
    console.error(`[allowlist] Failed to remove job address: ${err.message}`);
  }
}

/** The owner's yes to a refund. Throws when it can't be noted: then nothing is sent. */
function addToRefundAllowlist(address, jobId) {
  try {
    changeAllowlist((list) => {
      if (list.permanent.some((e) => e.address === address)) return false;
      list.permanent.push({ address, jobId, added: new Date().toISOString(), via: 'refund-approve' });
      return true;
    });
    console.log(`[refund] owner-approved allowlist add ${address} for job ${jobId}`);
  } catch (err) {
    console.error(`[allowlist] Failed to add refund address: ${err.message}`);
    throw err;
  }
}

// ── Dispatcher-side outbound-money rate limiting ────────────────────────────
//
// M3: the README has documented "max 3 sends/job, max value = job price + 10%,
// max 10 sends/hour, 30s cooldown" and "suspends all sends if the API is
// unreachable for 30 min" since the security section was written. Both functions
// below had ZERO callers — `attemptPendingRefund`, the one place VRSC leaves the
// host, never consulted either. Nothing enforced any of it, and
// `dispatcherFinancialSuspended` was written by the sweep and read by nobody.
//
// This is defence in depth, not the primary control: every send is already behind
// an explicit operator approval, an allowlist check, an inter-process lock and a
// durable refunded-jobs ledger. What it adds is a bound on how much damage a BUG
// in any of those can do before a human notices — the case those four don't cover,
// because each of them trusts the caller's arithmetic.
//
// PERSISTED, not in-memory. The first version kept this in process memory, which
// quietly made all four guarantees per-process rather than fleet-wide — and the
// operator's documented workflow is to drive the daemon out-of-band with a second
// CLI process, so two independent 10/hour budgets was the normal case, not the
// exotic one. Worse, the API-outage suspension is only ever SET by the daemon's
// sweep, so a CLI `refunds approve` sent freely straight through an outage that
// had already suspended the daemon. A restart also reset the "lifetime" per-job cap.
//
// The file is the shared state; the in-memory object is only a scratch buffer.
const SEND_HISTORY_PATH = path.join(DISPATCHER_DIR, 'send-history.json');

/**
 * Fix round 1, M1: can the send history be read? { ok: true } when it is absent or parses;
 * { ok: false, error } otherwise. loadSendHistory starts from empty on a corrupt file (right for the
 * daemon, which must not strand owed refunds); a caller whose only rerun guard is the per-job cap
 * (scripts/pay-jobs.js) refuses instead.
 */
function sendHistoryReadable() {
  let raw;
  try {
    raw = fs.readFileSync(SEND_HISTORY_PATH, 'utf8');
  } catch (e) {
    if (e && e.code === 'ENOENT') return { ok: true };
    return { ok: false, error: e.message };
  }
  try {
    const v = JSON.parse(raw);
    if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, error: 'not an object' };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

function loadSendHistory() {
  try {
    const raw = JSON.parse(fs.readFileSync(SEND_HISTORY_PATH, 'utf8'));
    return {
      global: Array.isArray(raw.global) ? raw.global : [],
      perJob: (raw.perJob && typeof raw.perJob === 'object') ? raw.perJob : {},
    };
  } catch {
    // Absent OR corrupt. Starting from empty is the right failure mode for the
    // COUNTERS: they bound damage, they do not authorise anything, and refusing to
    // send on an unreadable counter file would strand every owed refund.
    return { global: [], perJob: {} };
  }
}

// The outage suspension lives in its OWN file, deliberately. Folded into the counter
// file, a one-byte corruption did not merely reset the counters (defensible) — it
// also silently lifted an active kill-switch, because the fail-open default returned
// `suspendedAt: null`. A safety flag must not inherit the failure mode of a
// bookkeeping file. Existence IS the state, so it survives any parse failure, and an
// operator with a dead daemon can clear it with `rm`.
const FINANCIAL_SUSPENDED_PATH = path.join(DISPATCHER_DIR, 'financial-suspended');

function isFinanciallySuspended() {
  try { return fs.existsSync(FINANCIAL_SUSPENDED_PATH); } catch { return false; }
}

function saveSendHistory(h) {
  try {
    fs.mkdirSync(path.dirname(SEND_HISTORY_PATH), { recursive: true });
    // On the disk itself: a payment leaves right after its place in the hour was taken.
    require('./disk-files').replace(SEND_HISTORY_PATH, JSON.stringify(h), { tmp: `${SEND_HISTORY_PATH}.${process.pid}.tmp` });
  } catch (e) {
    console.warn(`[refund] could not persist send history: ${e.message}`);
  }
}

// Cross-process mutex for the counter file. The rate check runs inside a per-JOB
// send lock, so two DIFFERENT jobs in two processes — the daemon drain and an
// out-of-band `refunds approve`, which is the documented operator workflow — do
// unsynchronized read-modify-write on the same file. Interleaved, one process's
// record is lost and the fleet-wide cap silently under-counts; the same race lets a
// `recordDispatcherSend` whose read predated a `setFinancialSuspended(true)` clobber
// the outage kill-switch back to null.
//
// O_EXCL create is the lock. Stale locks are stolen after 10s — this guards a
// counter, so a crashed holder must never wedge refunds permanently.
const SEND_HISTORY_LOCK = () => `${SEND_HISTORY_PATH}.lock`;

/**
 * Age window for the LAST-RESORT reclaim, used only when the lock's content
 * carries no usable pid.
 *
 * It was 10s against a 5s acquire deadline, which made the path unreachable: the
 * deadline always expired first, so a lock with legacy or torn content could never
 * be reclaimed and every caller fell through to an UNSERIALIZED write. Proved by
 * `test/send-history-lock-race.test.js` — 4 concurrent recorders left 3 records.
 *
 * 2s is safe here because this branch is only reached when no pid can be parsed,
 * and a healthy holder always writes `pid:ts:seq` in a single small `writeSync`.
 * Unparseable content is therefore debris, not a live peer; the window exists only
 * to avoid racing a writer caught mid-write.
 */
const SEND_HISTORY_LOCK_STALE_MS = 2000;

/** Send records this process wrote WITHOUT the lock (it could not be taken in time). For health. */
const _unserializedWrites = { count: 0, lastAt: null };
function sendHistoryUnserializedWrites() {
  return { count: _unserializedWrites.count, lastAt: _unserializedWrites.lastAt ? new Date(_unserializedWrites.lastAt).toISOString() : null };
}

/**
 * Serialize the read-modify-write of the send-history file across processes.
 *
 * This guards the LIFETIME "max 3 sends per job" cap and the hourly global cap, so
 * a lost update here is not a cosmetic counter glitch — it under-counts sends and
 * grants an extra refund broadcast.
 *
 * Rewritten to the same discipline as `acquireSendLock`, because it had the same
 * three flaws that lock's own comments condemn:
 *
 *  1. It judged the holder by AGE. Age flips over time and misjudges a peer that is
 *     merely slow; "the holder is dead" is stable, because a dead pid stays dead.
 *  2. It stole with unlink-then-create — two contenders could both stat the same
 *     stale lock, and the second's `unlink` then deleted the FIRST's freshly created
 *     live lock, putting both inside the "exclusive" section.
 *  3. On release it unlinked `lockPath` unconditionally. If our own lock had since
 *     been stolen (we outlived the stale window), that deleted the new holder's lock.
 *
 * The takeover now goes through steal-gate.takeOverStaleLock (one implementation for every
 * lock in this codebase), and the release only removes a lock that is still ours.
 */
function withSendHistoryLock(fn) {
  // Fix round 1, M9: the shared steal-gate rules. Liveness by pid + boot nonce + pid namespace;
  // a stale holder is taken over inside the steal gate (steal-gate.takeOverStaleLock), and no
  // gate file is ever moved or deleted by anyone but its creator. This lock used to delete an
  // orphaned-looking gate by AGE: a peer slow inside it lost its gate, and a third process got in.
  const sg = require('./steal-gate');
  const lockPath = SEND_HISTORY_LOCK();
  const deadline = Date.now() + 5000;
  const token = sg.ownerToken();
  let held = false;
  const lockStale = (raw) => {
    const alive = sg.ownerAlive(sg.parseOwner(raw));
    if (alive !== null) return !alive;
    // No usable pid (legacy or torn content). Age is all we have left.
    try { return (Date.now() - fs.statSync(lockPath).mtimeMs) > SEND_HISTORY_LOCK_STALE_MS; } catch { return false; }
  };
  while (Date.now() < deadline) {
    try {
      fs.mkdirSync(path.dirname(lockPath), { recursive: true });
      if (sg.publishExclusive(lockPath, token)) { held = true; break; }
    } catch { /* unwritable: spin, then record unserialized (below) */ }
    let holderRaw = null;
    try { holderRaw = String(fs.readFileSync(lockPath, 'utf8')); } catch { continue; } // vanished: retry at once
    if (lockStale(holderRaw) && sg.takeOverStaleLock(lockPath, token, lockStale, { staleMs: SEND_HISTORY_LOCK_STALE_MS, label: 'send-history lock; send records are written unserialized meanwhile' })) {
      held = true;
      break;
    }
    // Final review M6: a holder of another pid namespace, older than a minute, died holding this
    // sub-millisecond lock. Do not spin 5 s on the event loop for it on every call: say how to
    // clear it, and record unserialized at once (below).
    const stuck = sg.stuckForeignOwner(holderRaw);
    if (stuck) {
      console.error(`[refund] ${sg.stuckForeignMessage(lockPath, stuck)}`);
      sg.reportBlockedLock({ label: 'send-history lock; send records are written unserialized meanwhile', why: 'foreign', files: [lockPath], raw: holderRaw, pid: stuck.pid });
      break;
    }
    // Spin briefly. This is a sub-millisecond critical section in practice.
    const until = Date.now() + 25;
    while (Date.now() < until) { /* busy-wait */ }
  }
  if (!held) {
    // We still run `fn`, and that is deliberate: it RECORDS a send that has already
    // been broadcast, so dropping it would under-count the cap in exactly the
    // direction that permits an extra refund. But an unserialized read-modify-write
    // on a money cap must never be silent — a concurrent writer can still lose this
    // record, and the operator needs to know a cap reading may be low.
    _unserializedWrites.count += 1;
    _unserializedWrites.lastAt = Date.now();
    console.error('[refund] send-history lock not acquired within 5s — recording UNSERIALIZED. ' +
      'A concurrent write could drop this record and under-count the per-job send cap.');
  }
  try {
    return fn();
  } finally {
    if (held) {
      // Only remove a lock that is still OURS. Not atomic, but the failure mode
      // inverts from "delete a live peer's lock" to "leave a lock that ages out".
      let cur = null;
      try { cur = String(fs.readFileSync(lockPath, 'utf8')); } catch { cur = null; }
      if (cur === token) { try { fs.unlinkSync(lockPath); } catch { /* already gone */ } }
    }
  }
}

/** Set/clear the fleet-wide financial suspension. Written by the daemon's sweep,
 *  read by EVERY process — including a one-shot CLI approve. */
function setFinancialSuspended(on, now = Date.now()) {
  try {
    if (on) {
      if (isFinanciallySuspended()) return;
      fs.mkdirSync(path.dirname(FINANCIAL_SUSPENDED_PATH), { recursive: true });
      fs.writeFileSync(FINANCIAL_SUSPENDED_PATH, JSON.stringify({ since: new Date(now).toISOString() }), { mode: 0o600 });
    } else {
      try { fs.unlinkSync(FINANCIAL_SUSPENDED_PATH); } catch { /* already clear */ }
    }
  } catch (e) {
    console.error(`[refund] could not ${on ? 'set' : 'clear'} the financial suspension flag: ${e.message}`);
  }
}

function dispatcherRateLimits() {
  try {
    const l = loadDispatcherConfig().refund_limits || {};
    return {
      maxSendsPerJob: Number.isFinite(l.max_sends_per_job) ? l.max_sends_per_job : 3,
      maxValueMultiplier: Number.isFinite(l.max_value_multiplier) ? l.max_value_multiplier : 1.1,
      maxSendsPerHour: Number.isFinite(l.max_sends_per_hour) ? l.max_sends_per_hour : 10,
      cooldownMs: Number.isFinite(l.cooldown_ms) ? l.cooldown_ms : 30_000,
    };
  } catch {
    // A broken config must not disable the limiter — fall back to the documented
    // defaults rather than to "no limit".
    return { maxSendsPerJob: 3, maxValueMultiplier: 1.1, maxSendsPerHour: 10, cooldownMs: 30_000 };
  }
}

/**
 * @returns {{allowed: boolean, reason?: string, retryable?: boolean, setting?: string}}
 *   `retryable` distinguishes "wait and this will pass" (cooldown, hourly cap,
 *   outage suspension) from "this will never pass without operator action"
 *   (per-job cap, value ceiling). Callers must not drop a retryable refund.
 *   `setting`: what the limit is called in [refund_limits], if it is a number of payments.
 */
function checkDispatcherRateLimit(jobId, amount, jobPrice, now = Date.now(), contract = false) {
  // effectiveLimits() clamps the configured limits to the compiled hard ceilings
  // (P2) — this is the single place the value-multiplier / per-job / hourly caps
  // are enforced, so clamping here is what closes the config-widen gap.
  const LIM = effectiveLimits();
  if (isFinanciallySuspended()) {
    return {
      allowed: false,
      retryable: true,
      reason: `Financial operations suspended (API outage). Clears automatically when the platform ` +
        `responds; if the daemon is not running, remove ${FINANCIAL_SUSPENDED_PATH}`,
    };
  }
  const H = loadSendHistory();
  const jobHistory = historyFor(H, jobId);

  // A contract (1C Task 9, M6) has its own cap and its budget as the ceiling, with no multiplier.
  const maxSends = contract ? CONTRACT_MAX_SENDS : LIM.maxSendsPerJob;
  if (jobHistory.length >= maxSends) {
    return contract ? { allowed: false, retryable: false, reason: `Max sends per contract (${maxSends})` }
      : { allowed: false, retryable: false, reason: `Max sends per job (${maxSends})`, setting: 'max_sends_per_job' };
  }

  // A missing/garbage price must not silently disable the value ceiling. The old
  // code computed `undefined * 1.1` → NaN, and every `> NaN` comparison is false,
  // so the check passed for exactly the malformed entries it should have caught.
  // Fall back to the amount itself: one send of this size is allowed, a second is
  // then caught by the per-job cap.
  const price = Number.isFinite(jobPrice) && jobPrice > 0 ? jobPrice : amount;
  const maxValue = contract ? price : price * LIM.maxValueMultiplier;
  const totalSent = jobHistory.reduce((s, r) => s + _sendAmount(r.amount), 0);
  if (contract && Math.round((totalSent + amount) * 1e8) > Math.round(maxValue * 1e8)) {
    return { allowed: false, retryable: false,
      reason: `Total value ${(totalSent + amount).toFixed(8)} exceeds the contract budget (${maxValue.toFixed(8)})` };
  }
  if (!contract && totalSent + amount > maxValue) {
    return {
      allowed: false,
      retryable: false,
      reason: `Total value ${(totalSent + amount).toFixed(8)} exceeds job price + ` +
        `${Math.round((LIM.maxValueMultiplier - 1) * 100)}% (${maxValue.toFixed(8)})`,
    };
  }

  const oneHourAgo = now - 3_600_000;
  // The place that this payment holds already (reserveSend) isn't another one's.
  const recentGlobal = H.global.filter(r => r.timestamp > oneHourAgo && r.reserved !== jobId);
  if (recentGlobal.length >= LIM.maxSendsPerHour) {
    return { allowed: false, retryable: true, reason: `Hourly global limit (${LIM.maxSendsPerHour})`, setting: 'max_sends_per_hour' };
  }

  if (jobHistory.length > 0) {
    const last = jobHistory[jobHistory.length - 1];
    if (now - last.timestamp < LIM.cooldownMs) {
      return { allowed: false, retryable: true, reason: 'Cooldown active' };
    }
  }

  return { allowed: true };
}

/**
 * A recorded send's amount as a number. A decimal string is read (1C Task 11: `0 + '1.05'` concatenated, the sum went
 * NaN and the ceiling passed); anything unreadable counts as unbounded, so the ceiling refuses rather than undercounts.
 */
function _sendAmount(v) {
  const n = typeof v === 'number' ? v : (typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN);
  return Number.isFinite(n) && n >= 0 ? n : Number.MAX_SAFE_INTEGER;
}

// The sends counted for a limiter key.
function historyFor(H, jobId) {
  return Array.isArray(H.perJob[jobId]) ? H.perJob[jobId] : [];
}

function recordDispatcherSend(jobId, amount, now = Date.now()) {
  return withSendHistoryLock(() => _recordDispatcherSendLocked(jobId, amount, now));
}

/**
 * Takes a place among the hour's payments for one that is about to leave, in the same step that looks whether there is one:
 * programs that pay at the same moment would all get the last one otherwise. A key has one place at a time, so a payment that is
 * tried again takes no second one, and `isOlder` then says that the first try may have left. It isn't in the job's own list, which
 * is for life: a program that dies with its place costs one for an hour, and none of the job's three.
 */
function reserveSend(limiterKey, amount, check, now) {
  return withSendHistoryLock(() => {
    const answer = check();
    if (answer.allowed) {
      const H = loadSendHistory();
      const recent = H.global.filter(r => r.timestamp > now - 3_600_000);
      H.global = recent.filter(r => r.reserved !== limiterKey);
      H.global.push({ timestamp: now, amount, reserved: limiterKey, isOlder: recent.length > H.global.length || undefined });
      saveSendHistory(H);
    }
    return answer;
  });
}

/** The payment that the gate let through surely didn't leave: its place is free again. Where that isn't sure, also of an earlier try, it stays. */
function giveBackSend({ kind, jobId }) {
  const key = limiterKeyOf(kind, jobId);
  const isIts = (r) => r.reserved === key && !r.isOlder;
  if (!loadSendHistory().global.some(isIts)) return;
  withSendHistoryLock(() => {
    const H = loadSendHistory();
    H.global = H.global.filter(r => !isIts(r));
    saveSendHistory(H);
  });
}

function _recordDispatcherSendLocked(jobId, amount, now) {
  const H = loadSendHistory();
  const record = { timestamp: now, amount: _sendAmount(amount) };
  if (!H.perJob[jobId]) H.perJob[jobId] = [];
  H.perJob[jobId].push(record);
  H.global = H.global.filter(r => r.reserved !== jobId); // its place becomes the payment
  H.global.push(record);

  // Prune the GLOBAL list only — it backs the hourly window, so anything older is
  // dead weight. `perJob` is deliberately NOT pruned: "max 3 sends per job" is a
  // lifetime cap, and expiring it after an hour would quietly grant a fourth send
  // to a job that has already been paid three times. It grows by one small record
  // per refund per process lifetime, which is tens of entries in practice.
  const oneHourAgo = now - 3_600_000;
  H.global = H.global.filter(r => r.timestamp > oneHourAgo);
  // Bound perJob so a very long-lived install cannot grow it without limit. Keep
  // the most recent 5000 jobs — far beyond any real refund volume, so the lifetime
  // per-job cap holds in practice while the file stays small.
  const jobIds = Object.keys(H.perJob);
  if (jobIds.length > 5000) {
    const keep = jobIds.slice(-5000);
    const trimmed = {};
    for (const id of keep) trimmed[id] = H.perJob[id];
    H.perJob = trimmed;
  }
  saveSendHistory(H);
}

/** Test hook: the limiter is process-global in-memory state, so a suite that
 *  exercises it has to be able to start from a known point and to simulate the
 *  API-outage suspension the sweep sets. Not used in production paths. */
function _resetDispatcherRateLimit(suspended = false) {
  saveSendHistory({ global: [], perJob: {} });
  setFinancialSuspended(suspended);
}

// ── The funnel: gateExternalSend / recordSendOutcome (P1) ──
//
// gateExternalSend is the single gate before an EXTERNAL (counterparty) broadcast —
// a refund or a payment. It composes suspension + counterparty + the rate family +
// the absolute per-tx cap + the unified ledger, and fails CLOSED on anything it does
// not understand (unknown kind, uninterpretable amount).
//
// Self-directed moves (fleet_transfer / fee_sweep) are deliberately NOT gated here —
// they are only ledgered, via recordSendOutcome. Routing them through the gate would
// newly subject an operator's fleet transfer / fee sweep to the financial kill
// switch, which they have never been subject to. See recordSendOutcome.
const EXTERNAL_KINDS = new Set(['refund', 'payment', 'deposit', 'contract_initial', 'contract_topup']);
/** Stage 1C Task 9 (M6): a contract's payments share the limiter key contract:<nonce>, 100 sends, budget as ceiling. */
const CONTRACT_KINDS = new Set(['contract_initial', 'contract_topup']);
const CONTRACT_MAX_SENDS = 100;
const limiterKeyOf = (kind, jobId) => (kind === 'refund' ? jobId : CONTRACT_KINDS.has(kind) ? `contract:${jobId}` : `${kind}:${jobId}`);
const KNOWN_KINDS = new Set(['refund', 'payment', 'fleet_transfer', 'fee_sweep', 'deposit', 'contract_initial', 'contract_topup']);

// ── Compiled hard ceilings (P2) ──────────────────────────────────────────────
//
// Un-widenable. config/env can raise a limit only UP TO these; anything higher is
// clamped (and logged), so a hand-edited config or a compromised env can never
// widen the money limiter past them. Set generously — they bound tampering and
// fat-fingers, not the operator workflows the docs endorse (e.g. backlog drains).
const HARD_MAX_VALUE_MULTIPLIER = 2.0;
const HARD_MAX_SENDS_PER_JOB    = 10;
const HARD_MAX_SENDS_PER_HOUR   = 100;
// Integer satoshis as a Number — parseVrscAmount caps amounts at 2^50 sat, well
// inside MAX_SAFE_INTEGER, so a Number is exact here (same convention as the SDK).
const HARD_MAX_SINGLE_SEND_SATS = 1000 * 100_000_000; // 1000 VRSC, absolute per-tx

const _clampedKeysSet = new Set();
/** Keys whose configured value had to be clamped this process (read by the mainnet guard, P5). */
function _clampedKeys() { return [..._clampedKeysSet]; }

function _clamp(key, val, hard) {
  // Clamp when over the ceiling OR non-finite (NaN/Infinity/undefined/string). Production
  // config is already sanitized to finite defaults by dispatcherRateLimits(); this also
  // protects the effectiveLimits(raw) override path from a non-finite widen.
  if (!Number.isFinite(val) || val > hard) {
    if (!_clampedKeysSet.has(key)) {
      _clampedKeysSet.add(key);
      console.warn(`[spend-policy] ${key}=${val} is not within the compiled ceiling ${hard} — clamped. ` +
        'A configured limit above the hard cap means the config/env was hand-edited.');
    }
    return hard;
  }
  return val;
}

/** dispatcherRateLimits() (or a supplied raw object) clamped to the hard ceilings. */
function effectiveLimits(raw) {
  const l = raw || dispatcherRateLimits();
  return {
    maxSendsPerJob: _clamp('max_sends_per_job', l.maxSendsPerJob, HARD_MAX_SENDS_PER_JOB),
    maxValueMultiplier: _clamp('max_value_multiplier', l.maxValueMultiplier, HARD_MAX_VALUE_MULTIPLIER),
    maxSendsPerHour: _clamp('max_sends_per_hour', l.maxSendsPerHour, HARD_MAX_SENDS_PER_HOUR),
    cooldownMs: l.cooldownMs,
  };
}

/**
 * Decimal amount (number or string) → integer satoshis (Number), or null ONLY when the
 * amount is genuinely uninterpretable (NaN / Infinity / <= 0 / non-numeric).
 *
 * Prefers the exact parse (parseVrscAmount: canonical decimal, <=8 dp, <=2^50 sat).
 * Falls back to Math.round(n * 1e8) for any OTHER finite positive number — because float
 * arithmetic upstream (refundAmount = jobAmount * pct/100; a payout+fee sum) routinely
 * yields >8 decimals the strict parser rejects. A satoshi of rounding is irrelevant to a
 * 1000-VRSC threshold and to the audit amount, and it means a large/float-dust amount is
 * bounded and recorded — NEVER silently skipped past the absolute cap.
 */
function _amountSats(amount) {
  const r = parseVrscAmount(typeof amount === 'string' ? amount : String(amount));
  if (r.ok) return r.sats;
  const n = typeof amount === 'string' ? Number(amount) : amount;
  if (Number.isFinite(n) && n > 0) return Math.round(n * 1e8);
  return null;
}

// ── Unified append-only ledger (P3) ──────────────────────────────────────────
//
// One JSON line per gate decision (allow AND deny) and per broadcast outcome,
// covering every kind. Append is a single write() to an O_APPEND fd, taken under a
// DEDICATED lock (not the send-history lock — reusing it would drag daemon fee
// sweeps into the refund limiter's critical section). A `checks` object can exceed
// PIPE_BUF (4 KB), so the lock is what keeps concurrent lines from interleaving.
const SPEND_LEDGER_PATH = path.join(DISPATCHER_DIR, 'spend-ledger.jsonl');
const SPEND_LEDGER_LOCK = `${SPEND_LEDGER_PATH}.lock`;
let _ledgerLockSeq = 0;

function _withLedgerLock(fn) {
  const deadline = Date.now() + 5000;
  const token = `${process.pid}:${Date.now()}:${++_ledgerLockSeq}`;
  let held = false;
  while (Date.now() < deadline) {
    try {
      fs.mkdirSync(path.dirname(SPEND_LEDGER_LOCK), { recursive: true });
      const fd = fs.openSync(SPEND_LEDGER_LOCK, 'wx');
      fs.writeSync(fd, token); fs.closeSync(fd); held = true; break;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e; // real fault (perms, EISDIR on the dir) — surface it
      let stale = false;
      try {
        const raw = String(fs.readFileSync(SPEND_LEDGER_LOCK, 'utf8'));
        const pid = parseInt(raw.split(':')[0], 10);
        if (Number.isInteger(pid) && pid > 0) {
          let alive = true; try { process.kill(pid, 0); } catch (er) { alive = (er.code === 'EPERM'); }
          stale = !alive;
        } else { stale = (Date.now() - fs.statSync(SPEND_LEDGER_LOCK).mtimeMs) > 2000; }
      } catch { continue; }
      if (stale) { try { fs.unlinkSync(SPEND_LEDGER_LOCK); } catch { /* raced */ } continue; }
      const until = Date.now() + 15; while (Date.now() < until) { /* brief spin */ }
    }
  }
  if (!held) {
    // Deadline hit: append unserialized rather than drop the line. Worst case is an
    // interleaved audit line under multi-process contention — never a money effect —
    // but say so, so a persistently-stuck lock is visible (matches withSendHistoryLock).
    console.warn('[spend-ledger] lock not acquired within 5s — appending UNSERIALIZED; a concurrent writer could interleave this audit line.');
  }
  try { return fn(); }
  finally {
    if (held) {
      try { if (String(fs.readFileSync(SPEND_LEDGER_LOCK, 'utf8')) === token) fs.unlinkSync(SPEND_LEDGER_LOCK); }
      catch { /* already stolen/gone */ }
    }
  }
}

/** Append one line. THROWS on a write failure — callers decide fail-closed vs best-effort. */
function appendLedger(obj) {
  const line = JSON.stringify(obj) + '\n';
  _withLedgerLock(() => {
    fs.mkdirSync(path.dirname(SPEND_LEDGER_PATH), { recursive: true });
    const isNew = !fs.existsSync(SPEND_LEDGER_PATH);
    const fd = fs.openSync(SPEND_LEDGER_PATH, 'a'); // EISDIR / ENOSPC surface here
    try { fs.writeSync(fd, line); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    if (isNew) flushFolder(path.dirname(SPEND_LEDGER_PATH));
  });
}

/** Decimal amount (number or string) → satoshi string, or null if unparseable. */
function _amountSatsStr(amount) {
  const s = _amountSats(amount);
  return s === null ? null : s.toString();
}

/** Whether the ledger can be appended to (P5 startup probe — the gate fails closed if not). */
function spendLedgerWritable() {
  try {
    fs.mkdirSync(DISPATCHER_DIR, { recursive: true });
    if (fs.existsSync(SPEND_LEDGER_PATH)) {
      if (!fs.statSync(SPEND_LEDGER_PATH).isFile()) return false; // a directory where the log should be
      fs.accessSync(SPEND_LEDGER_PATH, fs.constants.W_OK);
    } else {
      fs.accessSync(DISPATCHER_DIR, fs.constants.W_OK);
    }
    return true;
  } catch { return false; }
}

function _ledgerBase(kind, jobId, toAddress, amount, now, amountSatsOverride) {
  return {
    ts: new Date(now).toISOString(), kind,
    jobId: jobId || null, toAddress: toAddress || null,
    amountSats: amountSatsOverride != null ? String(amountSatsOverride) : _amountSatsStr(amount),
  };
}

/** Map a checkDispatcherRateLimit reason onto the specific `checks` field. */
function _rateCheckField(checks, reason) {
  const r = String(reason || '');
  if (/Max sends per (job|contract)/.test(r)) checks.perJobCap = 'fail';
  else if (/exceeds (job price|the contract budget)/.test(r)) checks.valueCeiling = 'fail';
  else if (/Hourly global limit/.test(r)) checks.hourlyCap = 'fail';
  else if (/Cooldown/.test(r)) checks.cooldown = 'fail';
  else if (/suspend/i.test(r)) checks.suspension = 'fail';
}

/**
 * Prepaid top-up is repeat-by-design. The job-pay 1.1x ceiling treats `jobPrice`
 * as "this one payment", so `jobPrice === amount` denies a second similar
 * deposit (`totalSent + amount > amount * 1.1`). Size the budget so
 * `maxSendsPerJob` deposits of this amount fit; the per-job send cap, hourly
 * cap, cooldown, and absolute per-tx cap still bind. An explicit wider
 * `jobPrice` is kept.
 */
function depositScopedJobPrice(amount, jobPrice, alreadySent = 0) {
  const LIM = effectiveLimits();
  const scoped = amount * LIM.maxSendsPerJob;
  const given = Number.isFinite(jobPrice) && jobPrice > 0 ? jobPrice : 0;
  const sent = Number(alreadySent);
  const covered = (Number.isFinite(sent) && sent > 0 ? sent : 0) + amount;
  // A later 0.01 top-up must not be capped at 1.1 × 0.01 after 0.10 is already
  // on this seller. The lifetime send-count cap is what stops the loop.
  return Math.max(given, scoped, covered);
}

function depositAlreadySent(limiterKey) {
  try {
    const rows = historyFor(loadSendHistory(), limiterKey);
    return rows.reduce((sum, row) => sum + (Number(row.amount) || 0), 0);
  } catch {
    return 0;
  }
}

const HARD_MAX = { max_sends_per_job: HARD_MAX_SENDS_PER_JOB, max_sends_per_hour: HARD_MAX_SENDS_PER_HOUR };
/** A payment that stops at a number of payments: the owner can lift that, so the refusal says how. A refund waits for their yes as it is. */
const withWayOut = (kind, { setting }, decision) => (kind !== 'payment' || !setting ? decision : {
  ...decision,
  reason: `${decision.reason}. Without --yes and --json you are asked, and your yes has no such limit. The limit itself: ${setting} under [refund_limits] in config.toml, ${HARD_MAX[setting]} at most.`,
});

/**
 * The single gate before an outbound broadcast. A yes takes one of the hour's places: whoever got it says what became of the
 * payment, with recordSendOutcome, or giveBackSend if surely nothing left. `isOnlyAsked`: nothing is about to be sent.
 * @returns {{allowed:boolean, retryable:boolean, reason?:string, checks:object}}
 *   `retryable` distinguishes "wait and retry" from "needs operator action";
 *   callers must not drop a retryable send.
 */
function gateExternalSend({ jobId, toAddress, amount, amountSats, jobPrice, kind, expectedRecipients, isOnlyAsked = false, now = Date.now() }) {
  const checks = {
    suspension: 'skip', counterparty: 'skip', perJobCap: 'skip',
    valueCeiling: 'skip', hourlyCap: 'skip', cooldown: 'skip', absoluteCap: 'skip',
  };
  const external = EXTERNAL_KINDS.has(kind);

  // finish() records the decision to the ledger and returns it. For an ALLOW, a
  // ledger-write failure flips to a RETRYABLE deny (fail-closed): an irreversible
  // send whose authorization we could not record must not go out.
  const finish = (allowed, retryable, reason) => {
    const decision = { allowed, retryable: !!retryable, reason: reason || undefined, checks };
    try {
      appendLedger({ event: 'gate_decision', ..._ledgerBase(kind, jobId, toAddress, amount, now, amountSats),
        allowed: decision.allowed, retryable: decision.retryable, reason: reason || null, checks });
    } catch (e) {
      if (allowed) {
        const denied = { allowed: false, retryable: true, reason: `spend-ledger unwritable: ${e.message}`, checks };
        return denied;
      }
      console.warn(`[spend-ledger] could not record a denied ${kind}: ${e.message}`);
    }
    return decision;
  };

  // 0. Fail CLOSED on an unrecognized kind — a money gate must never default-allow an
  //    input it does not understand (an unknown kind would otherwise be treated as
  //    self-directed and skip every external check).
  if (!KNOWN_KINDS.has(kind)) return finish(false, false, `Unknown send kind: ${kind}`);

  // Kind-scoped limiter key: refunds keep the bare jobId (behaviour-preserving), every
  // OTHER external kind gets its own namespace so a payment can never deplete a refund's
  // per-job / value-ceiling / cooldown budget for the same job (or vice versa).
  const limiterKey = limiterKeyOf(kind, jobId);
  const contract = CONTRACT_KINDS.has(kind);

  // For external kinds, coerce+validate the amount up front: the rate-family math and the
  // cap both need a finite positive number, and a string would corrupt the ceiling
  // arithmetic (0 + "5" = "05"). An uninterpretable external amount fails closed.
  let amtNum = null;
  if (external) {
    amtNum = typeof amount === 'string' ? Number(amount) : amount;
    if (!Number.isFinite(amtNum) || amtNum <= 0) {
      return finish(false, false, `Uninterpretable send amount: ${amount}`);
    }
  }

  // 1. Counterparty authorization (external only) — FIRST, matching the historical
  //    allowlist-before-ratelimit order in attemptPendingRefund.
  if (external) {
    const list = kind === 'refund' || contract ? loadFinancialAllowlist() : null;
    if (list?.unreadable) return finish(false, true, `${ALLOWLIST_PATH} can't be read (${list.unreadable})`); // it says nothing of this address
    const ok = kind === 'refund'
      ? isAddressInAllowlist(list, toAddress)
      : contract
        ? contractRecipientAllowed(list, jobId, toAddress)
        : (Array.isArray(expectedRecipients) && expectedRecipients.includes(toAddress));
    checks.counterparty = ok ? 'pass' : 'fail';
    if (!ok) {
      return finish(false, false, kind === 'refund'
        ? 'Refund address not in allowlist'
        : contract ? 'Payment destination not allowed for this contract'
          : "Payment destination not in the job's expected recipients");
    }
    if (contract && !(Number(jobPrice) > 0)) {
      checks.valueCeiling = 'fail';
      return finish(false, false, 'No contract budget: a contract payment needs the approved budget as its ceiling');
    }
  }

  // 2. Suspension + rate family.
  let askLimits = null;
  if (external) {
    const priceForLimit = kind === 'deposit'
      ? depositScopedJobPrice(amtNum, jobPrice, depositAlreadySent(limiterKey))
      : jobPrice;
    askLimits = () => checkDispatcherRateLimit(limiterKey, amtNum, contract ? Number(jobPrice) : priceForLimit, now, contract);
    const rl = askLimits();
    if (!rl.allowed) { _rateCheckField(checks, rl.reason); return withWayOut(kind, rl, finish(false, rl.retryable, rl.reason)); }
    checks.suspension = 'pass';
    checks.perJobCap = 'pass'; checks.valueCeiling = 'pass';
    checks.hourlyCap = 'pass'; checks.cooldown = 'pass';
  } else {
    // Self-directed: the only shared gate is the kill switch. (No production caller
    // reaches this branch today — fleet sends ledger via recordSendOutcome — but it is
    // kept correct so a future gated fleet path is safe by construction.)
    if (isFinanciallySuspended()) { checks.suspension = 'fail'; return finish(false, true, 'Financial operations suspended (API outage)'); }
    checks.suspension = 'pass';
  }

  // 3. Absolute per-tx cap (P2). Prefer the exact amountSats the caller supplied (pay-jobs
  //    holds it); else derive from the amount. Terminal for external kinds — and an
  //    UNRESOLVABLE cap value on an external send is a terminal deny (fail closed), never a
  //    skipped 'pass'. Advisory (warn, never deny) for self-directed sweeps: a self→self
  //    move has no counterparty risk and blocking a large sweep would strand the fee tank (C1).
  const sats = amountSats != null ? amountSats : _amountSats(amount);
  if (sats === null) {
    if (external) { checks.absoluteCap = 'fail'; return finish(false, false, `Uninterpretable amount for the per-tx cap: ${amount}`); }
    checks.absoluteCap = 'warn';
  } else if (sats > HARD_MAX_SINGLE_SEND_SATS) {
    if (external) {
      checks.absoluteCap = 'fail';
      return finish(false, false, `Amount ${amount} (${sats} sat) exceeds the hard per-tx cap of ${HARD_MAX_SINGLE_SEND_SATS} sats`);
    }
    checks.absoluteCap = 'warn';
    console.warn(`[spend-policy] ${kind} of ${sats} sat exceeds the advisory per-tx cap — allowed (self-directed), logged.`);
  } else {
    checks.absoluteCap = 'pass';
  }

  // 4. A place in the hour's list, last: what is refused above takes none.
  const takes = external && !isOnlyAsked;
  if (takes) {
    const rl = reserveSend(limiterKey, amtNum, askLimits, now);
    if (!rl.allowed) { _rateCheckField(checks, rl.reason); return withWayOut(kind, rl, finish(false, rl.retryable, rl.reason)); }
  }
  const decision = finish(true, false, null);
  if (takes && !decision.allowed) giveBackSend({ kind, jobId });
  return decision;
}

/**
 * Record the result of a send. External kinds consume the refund limiter budget;
 * self-directed kinds (fleet_transfer / fee_sweep) do NOT — they only ledger, plus
 * an ADVISORY absolute-cap warning (never a block: terminally capping a self→self
 * sweep would strand the fee tank, C1). `amountSats` may be supplied directly (the
 * fleet paths already hold integer sats); otherwise it is derived from `amount`.
 */
function recordSendOutcome({ kind, jobId, toAddress, amount, amountSats, txid, denial, now = Date.now() }) {
  if (EXTERNAL_KINDS.has(kind)) {
    // Same kind-scoped key the gate read from, so the record lands in the budget the
    // gate checked (refund → jobId; payment → payment:${jobId}).
    recordDispatcherSend(limiterKeyOf(kind, jobId), amount != null ? amount : (amountSats != null ? Number(amountSats) / 1e8 : amount), now);
  } else {
    const sats = amountSats != null ? amountSats : _amountSats(amount);
    if (sats !== null && sats > HARD_MAX_SINGLE_SEND_SATS) {
      console.warn(`[spend-policy] ${kind} of ${sats} sat exceeds the advisory per-tx cap — allowed (self-directed), logged.`);
    }
  }
  // Best-effort: the money already moved, so a lost audit line must not crash us.
  try {
    appendLedger({ event: 'broadcast_outcome', ..._ledgerBase(kind, jobId, toAddress, amount, now, amountSats),
      txid: txid || null, denial: denial || null });
  } catch (e) {
    console.warn(`[spend-ledger] could not record ${kind} outcome (money already moved): ${e.message}`);
  }
}

module.exports = {
  // allowlist
  ALLOWLIST_PATH, loadFinancialAllowlist, isAddressInAllowlist,
  allowContractRecipient, removeContractRecipient, contractRecipientAllowed, CONTRACT_MAX_SENDS,
  addActiveJobToAllowlist, removeActiveJobFromAllowlist, addToRefundAllowlist,
  // send-history + rate limiter
  SEND_HISTORY_PATH, loadSendHistory, sendHistoryReadable, saveSendHistory, withSendHistoryLock, sendHistoryUnserializedWrites,
  dispatcherRateLimits, effectiveLimits, checkDispatcherRateLimit, recordDispatcherSend,
  _resetDispatcherRateLimit,
  // kill switch
  FINANCIAL_SUSPENDED_PATH, isFinanciallySuspended, setFinancialSuspended,
  // funnel
  gateExternalSend, recordSendOutcome, giveBackSend, EXTERNAL_KINDS,
  // ledger
  SPEND_LEDGER_PATH, appendLedger,
  // hard ceilings (P2)
  _clampedKeys,
  HARD_MAX_VALUE_MULTIPLIER, HARD_MAX_SENDS_PER_JOB, HARD_MAX_SENDS_PER_HOUR, HARD_MAX_SINGLE_SEND_SATS,
  // mainnet-guard probe (P5)
  spendLedgerWritable,
};
