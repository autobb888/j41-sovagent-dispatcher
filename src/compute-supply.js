'use strict';
// Compute-supply controller (S5-S7, hardened after adversarial money-path review).
// Owns lease lifecycle and publishes lease upstreams into the SAME agentConfigs Map the
// proxy reads per-request (proxy-handler.js, cli.js). No money moves for `local`; `vast`
// spends under a hard ceiling.
//
// Money-safety invariants:
//   - A lease is recorded + persisted the instant acquire() returns, BEFORE waitReady,
//     so a crash or a waitReady failure can never leak an untracked (billing) instance.
//   - Providers are always reconstructed WITH their real config (api_key) from
//     cfg.compute.providers, so a release DELETE is authenticated.
//   - release() failures keep the lease as 'release-pending'; the reconcile loop retries.
//   - Boot recovery rehydrates still-active rentals instead of wiping the ledger.
//   - reconcileTick is non-reentrant; the spend ceiling reserves headroom synchronously.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createProvider } = require('./providers');
const { persistLeases, readLeaseFile, loadActiveJobs, LEASES_PATH, LEASES_PREV_PATH } = require('./config');
const { slotServicesFromAgentConfig } = require('./rental-setup');
const { createEachAlone, endAfterHold, endDelivered, endHeard, endMoved, givesTime, staysUntil } = require('./rental-end');

const PAYMENT_HOLD_KINDS = Object.freeze(['hire', 'rework']);

function looksLikeGpuRentalSlot(cfg) {
  return !!(cfg && (cfg.rental === true || cfg.serviceType === 'gpu-rental'));
}

// cli.js only puts api-endpoint agents in the live Map. Cat-1 rental flags live in
// agent-config.json; read them when the Map entry is missing so idle Vast does not attach.
function loadOnDiskAgentConfig(agentId) {
  if (!agentId) return {};
  try {
    const configPath = path.join(os.homedir(), '.j41', 'dispatcher', 'agents', agentId, 'agent-config.json');
    const parsed = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function resolveVastAgentSlotConfig(agentConfigs, agentId) {
  const fromMap = (agentConfigs && typeof agentConfigs.get === 'function' && agentConfigs.get(agentId)) || {};
  if (looksLikeGpuRentalSlot(fromMap)) return fromMap;
  const fromDisk = loadOnDiskAgentConfig(agentId);
  return {
    ...fromMap,
    rental: fromDisk.rental !== undefined ? fromDisk.rental : fromMap.rental,
    serviceType: fromDisk.serviceType !== undefined ? fromDisk.serviceType : fromMap.serviceType,
  };
}

// Fix round 3 (M3): restoreLeaseAccess's result code for a provider with no access control
// (nothing to restore). A provider's own error text is never matched.
const NO_ACCESS_CONTROL = 'NO_ACCESS_CONTROL';

// Task 4c: freezeLease's result code for a provider that cannot freeze a rental at all.
// Follow-ups round 2 (F1): how long a cut-off authorized_keys write is given to land or die
// before the last restore (the provider's call bound plus a margin; 15 s when it has none).
const LATE_WRITE_SETTLE_MS = 15_000;
function lateWriteSettleMs(provider) {
  const n = provider && typeof provider.lateWriteSettleMs === 'function' ? Number(provider.lateWriteSettleMs()) : NaN;
  return Number.isFinite(n) && n > 0 ? n : LATE_WRITE_SETTLE_MS;
}

const NO_FREEZE_CONTROL = 'NO_FREEZE_CONTROL';
// Fix round 1 (ruling C): consecutive failed freezes on one lease before the operator is alerted.
const FREEZE_ALERT_AFTER = 3;

// Fix round 3 (M2): a lease without the renter's saved authorized_keys copy (released leases,
// and anything served outside this process, e.g. the control API's /v1/leases).
function withoutSavedKeys(lease) {
  if (!lease || typeof lease !== 'object' || !('savedAuthorizedKeys' in lease)) return lease;
  const { savedAuthorizedKeys, ...rest } = lease;
  void savedAuthorizedKeys;
  return rest;
}

// Round 5 (R3b): how long one question about the time of an expired rental may take. How long such a rental is kept: rental-end.js.
const EXPIRY_VERIFY_TIMEOUT_MS = 30_000;
// Final review (ledger 169/173): the expired leases of one pass (a boot, a reconcile tick, the
// cleanup) are asked one after another. Each ask had its own 30 s bound, so a hung platform held
// one pass for N x 30 s (twice at boot). Now one deadline covers the whole pass: an ask gets what
// is left of it, and a lease reached once it has run out is not asked at all on that pass: it
// waits for the next one, which asks it first. No lease is released without having been asked about.
const EXPIRY_PASS_BUDGET_MS = 30_000;

// So long after the first time a rented computer has to be said to be gone once more before it is given up.
const GONE_AGAIN_MS = 60_000;

/** A fresh per-pass deadline for expiryVerdict. */
function expiryPassBudget(budgetMs = EXPIRY_PASS_BUDGET_MS, now = Date.now) {
  return { deadlineAt: now() + budgetMs };
}

// Hire-duration Task 2, carried N3: a pass that runs out of time records, on its budget, the first
// lease it could not ask (budget.firstSkipped = { leaseId, jobId }); the next pass of that kind
// starts there (rotateFrom), so the leases late in the list are asked too, in turn.
/** `ids` in the same cyclic order, starting at `startId` (unchanged when it is not there). */
function rotateFrom(ids, startId) {
  const list = Array.isArray(ids) ? ids : [];
  const i = startId == null ? -1 : list.indexOf(startId);
  return i > 0 ? [...list.slice(i), ...list.slice(0, i)] : list;
}
// Set once by the CLI at start-up (setRentalLeaseHooks): every controller it creates then asks the platform through them.
//  - lookAtEnd(lease) → { status, paid: [{ extensionId, ms }], isMoreOpen }: what it says of the hire and of more time (rental-end.js). Throws when it cannot be reached.
//  - isMoreAgreed(lease): is there more time that isn't settled, as far as is known here?
//  - onExpiredLeaseKept(lease)
let rentalLeaseHooks = {};
function setRentalLeaseHooks(hooks) { rentalLeaseHooks = hooks && typeof hooks === 'object' ? hooks : {}; }

function createSupplyController({ cfg, agentConfigs, now = Date.now, lookAtEnd = null, isMoreAgreed = null, onExpiredLeaseKept = null, expiryVerifyTimeoutMs = EXPIRY_VERIFY_TIMEOUT_MS, expiryPassBudgetMs = EXPIRY_PASS_BUDGET_MS }) {
  const hook = (name, own) => (typeof own === 'function' ? own : (typeof rentalLeaseHooks[name] === 'function' ? rentalLeaseHooks[name] : null));
  const leases = new Map();        // leaseId -> lease
  const bound = new Map();         // leaseId -> { provider, agentId, jobId }
  const savedUpstream = new Map();  // agentId -> { endpointUrl, allowPrivate } captured before a lease published
  let reserved = 0;                // in-flight USD/hour reserved by acquires not yet in `leases`
  let reconcileInFlight = false;
  const unfreezing = new Map();    // leaseId -> unfreezes in flight (Task 4c)
  const compute = (cfg && cfg.compute) || {};
  const provCfgs = compute.providers || {};

  const sweepErrorLogged = new Set();
  // Round 4 (I-1a): set when the boot found leases.json UNREADABLE (corrupt, or a read error).
  // The leases it held are not known to this process, so until the operator repairs or removes
  // the file and restarts:
  //  - nothing is released at boot and no jail is swept (a live, paid rental's jail would look
  //    like a jail no lease knows);
  //  - the file is never written. Chosen over "set it aside and start a new file": a new valid
  //    file that does not name the running rentals would let the NEXT boot sweep their jails,
  //    and the unreadable file is the only record of them (and of any Vast box still billing);
  //  - nothing new is acquired (the spend ceiling cannot be known, and a lease that cannot be
  //    written is refused anyway).
  // It is said at error level at boot and on every reconcile.
  let leaseFileUnreadable = null;
  // Round 5 (R2): how many rentals were loaded from the last-good copy (leases.json.prev) at a
  // boot that found leases.json unreadable. They are used for REVERSIBLE actions only: they are
  // adopted (edge re-attached), held, frozen and unfrozen. Nothing is released, expired or
  // swept on their word, nothing new starts, and no file is written.
  let fromLastGoodCopy = 0;
  function sayLeaseFileUnreadable() {
    const prev = fromLastGoodCopy
      ? ` ${fromLastGoodCopy} rental(s) from the last-good copy (${LEASES_PREV_PATH}) are kept reachable and are still held and paused for an unpaid payment, in memory only; none is released or expired on that copy's word.`
      : '';
    console.error(`[Compute] ${LEASES_PATH} cannot be read (${leaseFileUnreadable}). The rentals it recorded are unknown, so nothing is released or swept, no new rental or paid box is started, and the file is left as it is.${prev} Repair it (it is JSON) and restart the dispatcher. Remove it ONLY if no rental is running: with no lease file the next start treats every rental jail of this install as leftover and removes it.`);
  }
  // Hire-duration fix round 2 (N1): the boot pass could not read its other input (active-jobs.json,
  // the jobs in flight at the crash), or it failed part-way. Either way the lease map in memory
  // is not the one on disk (empty, or partial), so a write would erase rentals from leases.json
  // AND, through it, from the last-good copy. Until the restart: nothing is written, released,
  // swept or acquired, and no reconcile runs. Crash recovery stops on the same active-jobs.json
  // and the boot exits 1.
  let bootPassRefused = null;
  function sayBootPassRefused() {
    console.error(`[Compute] ${bootPassRefused}. The rentals in ${LEASES_PATH} were not all loaded, so nothing is written (the lease file and its last-good copy are left as they are), released, swept or acquired until the dispatcher restarts with this fixed. Only reversible steps run: a rental past its expiry with no paid time shown is paused, and a payment hold's pause is kept in line.`);
  }
  function writesRefused() { return leaseFileUnreadable || bootPassRefused; }
  // Fix round 3 (R2-1): true while the boot pass runs. The pass writes the lease file once, at
  // its end, with the whole map (persistLeases(keep)). A write in between (a paid extension the
  // pass finds through expiryVerdict → extendLease) wrote the map built SO FAR: a later lease
  // that threw, or a kill during a later lease's question, left leases.json and its last-good
  // copy holding only the leases before it. During the pass persist() writes nothing and nothing
  // is reported unsaved (the final write carries it).
  let bootPassRunning = false;
  // R2-3: the leases the pass reached (kept, released or thrown on), so a refusal does not load
  // one it released back from the file for the reversible step.
  const bootPassSeen = new Set();
  // Round 5 (R3a): paid extensions and hold changes whose write failed. They exist only in this
  // process's memory until a later write goes through (every write carries the whole lease map).
  const unsaved = new Map(); // leaseId -> Set of what
  function sayUnsaved() {
    if (!unsaved.size) return;
    const what = [...unsaved.entries()].map(([id, set]) => `${id}: ${[...set].join(', ')}`).join('; ');
    console.error(`[Compute] NOT ON DISK (${what}). The lease file could not be written, so this exists only in the running dispatcher's memory. Do NOT restart the dispatcher until the lease file can be written again: a restart would act on the old lease data (a paid extension would be lost and the box released at its old expiry; a payment hold would be forgotten).`);
  }
  function noteUnsaved(leaseId, what) {
    if (writesRefused()) return; // said by the unreadable-file line, every tick
    if (bootPassRunning) return; // R2-1: the pass's final write carries it
    if (!unsaved.has(leaseId)) unsaved.set(leaseId, new Set());
    unsaved.get(leaseId).add(what);
    sayUnsaved();
  }
  // true when the lease file was written (I-1b).
  function persist() {
    if (writesRefused()) return false;
    if (bootPassRunning) return false; // R2-1: the pass writes once, at its end
    let ok = false;
    try { ok = persistLeases(leases) === true; } catch { ok = false; }
    if (ok) unsaved.clear();
    return ok;
  }

  // Point an agent's proxy upstream at a ready lease. A job-bound (rental) lease is NEVER
  // published — a rented bare-metal box is not an inference upstream (H6b). The agent's
  // pre-lease upstream is saved once so unpublish can RESTORE it (H6), not null it.
  function publishUpstream(agentId, lease) {
    if (!agentId || (lease && lease.jobId)) return;
    const cur = agentConfigs.get(agentId) || {};
    if (!savedUpstream.has(agentId)) savedUpstream.set(agentId, { endpointUrl: cur.endpointUrl ?? null, allowPrivate: cur.allowPrivate });
    agentConfigs.set(agentId, { ...cur, endpointUrl: lease.baseUrl, allowPrivate: !!lease.private });
  }

  function unpublishUpstream(agentId) {
    if (!agentId) return;
    const cur = agentConfigs.get(agentId);
    if (!cur) return;
    const saved = savedUpstream.get(agentId);
    agentConfigs.set(agentId, { ...cur, endpointUrl: saved ? saved.endpointUrl : null, allowPrivate: saved ? saved.allowPrivate : cur.allowPrivate });
  }

  function committedUsdPerHour() {
    let sum = 0;
    for (const l of leases.values()) if (l.state !== 'released') sum += Number(l.usdPerHour) || 0;
    return sum;
  }

  // Reconstruct a provider for a lease WITH its real config (api_key), so a DELETE is
  // authenticated. Prefer the live bound provider; else the config table by providerName.
  function reconstructProvider(lease) {
    const b = bound.get(lease.id);
    if (b && b.provider) return b.provider;
    const pcfg = lease.providerName && provCfgs[lease.providerName];
    if (pcfg) return createProvider(lease.provider, { id: lease.id, ...pcfg });
    return createProvider(lease.provider, { id: lease.id, base_url: lease.baseUrl }); // best-effort fallback
  }

  // Record (or update) a lease + its binding and persist immediately (C4).
  function recordLease(lease, provider, agentId, extra = {}) {
    return recordLeaseChecked(lease, provider, agentId, extra).lease;
  }
  // Round 4 (I-1b): the same, and whether the lease file was written. A rental start asks for
  // its `ready` write: a lease that is `pending` (or absent) on disk is released by the next
  // boot, so no credential may leave before the file says `ready`.
  function recordLeaseChecked(lease, provider, agentId, extra = {}) {
    const l = { ...lease, boundAgentId: agentId ?? lease.boundAgentId ?? null, ...extra };
    leases.set(l.id, l);
    bound.set(l.id, { provider, agentId: l.boundAgentId, jobId: l.jobId });
    const saved = persist();
    return { lease: l, saved };
  }

  // Round 3 (P1): a rental's jail was just created: its container id goes to the lease file at
  // once, so a crash during the rest of the start leaves a lease that names its jail (the next
  // boot removes it). Before, the id lived in memory until the start finished.
  function noteLeaseContainer(leaseId, containerId) {
    const cur = leases.get(leaseId);
    if (!cur || !containerId) return null;
    const next = { ...cur, meta: { ...(cur.meta || {}), containerId } };
    leases.set(leaseId, next);
    persist();
    return next;
  }

  // Round 3 (M2): the backstop for a jail no lease names (a create that timed out and finished
  // later; a crash before the id was written). Each configured home-gpu provider removes its
  // own labelled jails that are not a live lease's. A provider whose rental is being started
  // right now is left for the next tick: its new jail may not be on its lease yet.
  async function sweepOrphanJails() {
    const out = { removed: [], failed: [] };
    // Round 4 (I-1a): with an unreadable lease file every jail is "a jail no lease knows" (and with
    // the boot pass refused (N1), the rentals were never loaded).
    if (writesRefused()) return out;
    for (const [name, pcfg] of Object.entries(provCfgs)) {
      if (!pcfg || pcfg.type !== 'home-gpu') continue;
      let provider;
      try { provider = createProvider('home-gpu', { id: name, ...pcfg }); } catch { continue; }
      if (typeof provider.sweepOrphanJails !== 'function') continue;
      // Both are asked again for every listed jail, AFTER the list came back: a start that began
      // while the list was in flight is seen.
      const starting = () => [...leases.values()].some((l) => l && l.providerName === name && l.state === 'pending');
      const live = (id) => [...leases.values()].some((l) => l && l.meta && l.meta.containerId === id);
      if (starting()) continue;
      try {
        const r = await provider.sweepOrphanJails({ isLive: (id) => starting() || live(id) });
        for (const id of r.removed) { out.removed.push(id); console.warn(`[Compute] removed a rental jail no lease knows (${name}: ${String(id).slice(0, 12)})`); }
        for (const f of r.failed) { out.failed.push(f); console.error(`[Compute] a rental jail no lease knows could NOT be removed (${name}: ${String(f.id).slice(0, 12)}: ${f.reason})`); }
      } catch (e) {
        // Round 4 (I-2): no install id, no sweep. Said at error level every time: it needs the operator.
        if (e && e.code === 'HOME_GPU_NO_INSTALL_ID') { console.error(`[Compute] leftover rental jails of "${name}" are NOT looked for: ${e.message}`); continue; }
        if (!sweepErrorLogged.has(name)) { sweepErrorLogged.add(name); console.warn(`[Compute] could not look for leftover rental jails of "${name}" (${(e && e.message) || e})`); }
      }
    }
    return out;
  }

  // Try to release; on success mark 'released', on failure keep 'release-pending' (C2).
  // Fix round 3 (M2): the renter's saved authorized_keys copy (only ever for a lift) is dropped
  // with the rental, either way.
  async function tryRelease(lease, provider) {
    if (bootPassRefused) {
      console.error(`[Compute] ${lease.id} is NOT released: ${bootPassRefused}.`);
      return false;
    }
    // Round 5 (R2): with leases.json unreadable every lease this process knows comes from the
    // last-good copy, and a release cannot be undone. Nothing is released on its word.
    if (leaseFileUnreadable) {
      console.error(`[Compute] ${lease.id} is NOT released: ${LEASES_PATH} cannot be read, and a rental known only from the last-good copy is never removed. Repair the lease file and restart the dispatcher.`);
      return false;
    }
    try {
      await provider.release(lease);
      const cur = leases.get(lease.id) || lease;
      leases.set(lease.id, { ...withoutSavedKeys(cur), state: 'released' });
      persist();
      return true;
    } catch (e) {
      const cur = leases.get(lease.id) || lease;
      leases.set(lease.id, { ...withoutSavedKeys(cur), state: 'release-pending', lastReleaseError: e.message });
      persist();
      return false;
    }
  }

  // Public: buy more wall-clock on a live rental lease (Cat-1 mid-session extension).
  //
  // Fails CLOSED on a lease that is gone, released, or already past its expiry: the
  // reconcile loop releases on expiry, so "extend an expired lease" would hand the buyer
  // a box that is already being torn down. The caller must refuse the extension BEFORE
  // taking payment (see decideRentalExtension) — this is the last line, not the gate.
  //
  // Idempotent by extensionId. The webhook and the poll fallback both deliver a paid
  // extension, and leases are persisted, so without this an at-least-once delivery (or a
  // restart mid-sweep) would grant the same paid hour twice.
  // Round 5 (R3b): allowExpired is ONLY for re-applying an extension the platform shows as paid
  // to a lease that is past its local expiry but not released yet (the write of that extension
  // was lost, or its payment was confirmed after the end). Everything else still fails closed on an expired lease.
  function extendLease(leaseId, extraMs, extensionId, now = Date.now(), { allowExpired = false, isHold = false } = {}) {
    const cur = leases.get(leaseId);
    if (!cur) return null;
    if (cur.state === 'released' || cur.state === 'release-pending') return null;
    const applied = Array.isArray(cur.appliedExtensions) ? cur.appliedExtensions : [];
    if (extensionId && applied.includes(extensionId)) return cur;
    const expiresAt = Number(cur.expiresAt);
    if (!Number.isFinite(expiresAt)) return null;
    if (expiresAt <= now && !allowExpired) return null;
    const ms = Number(extraMs);
    if (!Number.isFinite(ms) || ms <= 0) return null;
    // Extend from the CURRENT expiry, not from now: the buyer bought contiguous time and
    // must not silently lose the remainder of the hour they already paid for.
    const next = {
      ...(isHold ? endAfterHold : endMoved)(cur, ms),
      appliedExtensions: extensionId ? [...applied, extensionId] : applied,
      extensionMs: extensionId ? { ...(cur.extensionMs || {}), [extensionId]: ms } : (cur.extensionMs || {}),
    };
    leases.set(leaseId, next);
    if (!persist()) noteUnsaved(leaseId, extensionId ? `paid extension ${extensionId}` : 'extra time'); // R3a
    return next;
  }

  // Round 5 (R3b): a job lease is past its LOCAL expiry. Before it is released, the platform is
  // asked which extensions were paid; any this lease does not carry is applied (its write was
  // lost: a failed disk write, then a restart). Every path that takes a rental back at its end asks
  // here, and until when it stays is decided in one place (staysUntil in rental-end.js). Answers:
  //  - 'keep'    the lease now runs past now: a paid renter keeps the box;
  //  - 'wait'    it stays for now, and every pass asks again;
  //  - 'release' it goes, and the platform was asked right before.
  const waitsSaid = new Map(); // leaseId -> for what it waits, as the log says already. Nothing is decided by it
  let expiryResumeAt = null; // N3: the lease the last pass ran out of time for; the next tick starts there
  function sayWait(lease, what, why) {
    if (waitsSaid.get(lease.id) !== what) console.warn(`[Compute] ${lease.id} (job ${lease.jobId}) is past its expiry, ${why}`);
    waitsSaid.set(lease.id, what);
  }
  async function expiryVerdict(lease, { budget = null } = {}) {
    const ask = hook('lookAtEnd', lookAtEnd);
    if (!ask || !lease || !lease.jobId) return 'release';
    // The pass's deadline (expiryPassBudget): this ask gets what is left of it, at most its own bound.
    const left = budget && Number.isFinite(Number(budget.deadlineAt)) ? Number(budget.deadlineAt) - now() : Infinity;
    const timeoutMs = Math.max(0, Math.min(expiryVerifyTimeoutMs, left));
    if (!(timeoutMs > 0)) {
      // N3: this lease was not asked about, so nothing is decided; the next pass starts at it.
      if (!budget.firstSkipped) budget.firstSkipped = { leaseId: lease.id, jobId: lease.jobId };
      sayWait(lease, 'its turn', 'but this pass ran out of time to ask the platform about paid time — not released; asked first on the next pass');
      return 'wait';
    }
    let is;
    let trouble = null;
    let heardEnd = null;
    let timer = null;
    try {
      is = await Promise.race([
        Promise.resolve().then(() => ask(lease)),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer within ${Math.round(timeoutMs / 100) / 10} s`)), timeoutMs); if (timer.unref) timer.unref(); }),
      ]);
      if (!Array.isArray(is?.paid)) throw new Error('no list of paid extensions');
      noteHire(lease.id, is);
      heardEnd = Number(leases.get(lease.id)?.expiresAt);
    } catch (e) {
      trouble = (e && e.message) || String(e);
      is = { status: leases.get(lease.id)?.hireStatus ?? null, paid: [], isMoreOpen: knowsOfMore(lease) };
    } finally {
      if (timer) clearTimeout(timer);
    }
    for (const x of is.paid) {
      if (!x || !x.extensionId || !(Number(x.ms) > 0)) continue;
      extendLease(lease.id, Number(x.ms), String(x.extensionId), now(), { allowExpired: true });
    }
    const cur = leases.get(lease.id);
    const endsAt = Number(cur?.expiresAt);
    if (cur && cur.state !== 'released' && endsAt > now()) {
      waitsSaid.delete(lease.id);
      const why = endsAt === heardEnd ? 'counts its time a little longer' : 'shows paid time this dispatcher had not recorded';
      console.warn(`[Compute] ${lease.id} (job ${lease.jobId}) was past its local expiry, but the platform ${why} — kept, now until ${new Date(endsAt).toISOString()}`);
      return 'keep';
    }
    const until = staysUntil({ endsAt, status: is.status, isMoreOpen: is.isMoreOpen, isAnswered: trouble === null });
    if (cur && cur.state !== 'released' && now() < until) {
      const atMost = `not released yet; asked again on every tick, and kept until ${new Date(until).toISOString()} at most`;
      if (trouble === null) sayWait(lease, 'a payment', `and more time was agreed to or paid that isn't settled — ${atMost}`);
      else sayWait(lease, 'an answer', `but the platform could not be asked whether more time was paid for (${trouble}) — ${atMost}`);
      return 'wait';
    }
    waitsSaid.delete(lease.id);
    if (trouble !== null) console.error(`[Compute] ${lease.id} (job ${lease.jobId}) is past its expiry and the platform could not be asked about paid extensions (${trouble}) — releasing it on the local expiry`);
    return 'release';
  }
  /** More time of which this dispatcher knows by itself. A hire that can't be opened any more has agreed to nothing. */
  function knowsOfMore(lease) {
    try { return Boolean(hook('isMoreAgreed', isMoreAgreed)?.(lease)); } catch { return false; }
  }
  /** As the platform called its hire last: that counts while it can't be asked (expiryVerdict), also after a restart. And when its time ends there, as long as it goes on. */
  function noteHire(leaseId, { status, endsAt }) {
    const cur = leases.get(leaseId);
    if (!cur || !status || cur.state === 'released') return;
    const next = { ...(givesTime(status) ? endHeard(cur, endsAt) : cur), hireStatus: status };
    if (next.hireStatus === cur.hireStatus && next.expiresAt === cur.expiresAt && next.endsThere === cur.endsThere) return;
    leases.set(leaseId, next);
    if (!persist() && next.expiresAt !== cur.expiresAt) noteUnsaved(leaseId, 'the end of its time');
  }
  /** The delivery of this rental was taken at `at`: its time counts from then. The same again changes nothing. */
  function noteDelivered(leaseId, at) {
    const cur = leases.get(leaseId);
    const next = cur && endDelivered(cur, at);
    if (next === cur) return;
    leases.set(leaseId, next);
    if (!persist()) noteUnsaved(leaseId, 'the end of its time');
  }

  // Payment integrity 3.6: persist a payment hold on the lease so a restart mid-hold still
  // credits the held span and does not re-issue access. at=null clears it.
  // `flags` records what the hold actually did (paymentHoldEdge, paymentHoldAccessRevoked) so
  // the lift undoes exactly that, also after a restart. Clearing (at=null) clears them too.
  function setLeasePaymentHold(leaseId, at, flags = {}) {
    const cur = leases.get(leaseId);
    if (!cur) return null;
    // WS5 fix round 4 (#1b): paymentHoldKind ('hire' | 'rework') is WHY it is held, and
    // paymentHoldExt the rework invoice a rework hold is for; both survive a restart with it.
    // Fix round 1 (I1): accessRestorePending marks a lift that cleared the hold but has not
    // restored the renter's access yet. A clear keeps it only when asked (the lift, until its
    // restore succeeds); a new hold keeps it (follow-up 4). A restart re-grants access only for
    // a lease that carries it, and the poll retries it (retryOwedRestore).
    const next = at == null
      ? { ...cur, paymentHoldAt: null, paymentHoldEdge: false, paymentHoldAccessRevoked: false, paymentHoldKind: null, paymentHoldExt: null, accessRestorePending: !!flags.accessRestorePending }
      : {
        ...cur,
        paymentHoldAt: Number(at),
        paymentHoldEdge: !!flags.paymentHoldEdge,
        paymentHoldAccessRevoked: !!flags.paymentHoldAccessRevoked,
        paymentHoldKind: PAYMENT_HOLD_KINDS.includes(flags.paymentHoldKind) ? flags.paymentHoldKind : null,
        paymentHoldExt: flags.paymentHoldKind === 'rework' && flags.paymentHoldExt ? String(flags.paymentHoldExt) : null,
        // Follow-up 4: a new hold keeps a restore still owed from an earlier lift, so this hold's
        // lift restores even if this hold revoked nothing itself (an edge hold, a failed suspend).
        accessRestorePending: !!cur.accessRestorePending,
      };
    leases.set(leaseId, next);
    if (!persist()) noteUnsaved(leaseId, at == null ? 'payment hold lifted' : 'payment hold'); // R3a
    return next;
  }

  // Payment integrity 3.6: revoke / restore a buyer's direct access on the box, for rentals
  // that are not reached through the edge. Only providers that implement it can.
  // Follow-up 5: suspend saves the renter's authorized_keys on the lease (persisted, so it
  // survives a restart) for the lift to put back. A non-empty read replaces the saved copy (the
  // box had access, so it is current); an empty one (re-suspending an emptied file at restart)
  // keeps it. Restore uses the store's copy and drops it once the restore succeeded.
  async function suspendLeaseAccess(lease) {
    const provider = reconstructProvider(lease);
    if (!provider || typeof provider.suspendAccess !== 'function') return { ok: false, reason: 'provider cannot revoke access' };
    const out = await provider.suspendAccess(lease);
    const saved = out && typeof out.savedAuthorizedKeys === 'string' && out.savedAuthorizedKeys.trim() ? out.savedAuthorizedKeys : null;
    const cur = leases.get(lease.id);
    if (saved != null && cur) {
      leases.set(lease.id, { ...cur, savedAuthorizedKeys: saved });
      persist();
    }
    // Task 4c item 8: the provider tried to empty the keys and the write failed or timed out.
    // It may still have landed, so the caller records the revoke as done (its lift restores).
    // Follow-ups round 2 (F1): that is recorded on the lease (persisted). A cut-off write can
    // land after the lift's restore, so the lift owes one more restore once it has had time to
    // land (lateWriteSettleAt, set by that restore); a new unsettled write starts that over.
    if (out && out.emptied === false) {
      const l = leases.get(lease.id);
      if (l) {
        const { lateWriteSettleAt, ...rest } = l;
        void lateWriteSettleAt;
        leases.set(lease.id, { ...rest, emptyWriteUnsettled: true });
        persist();
      }
    }
    if (out && out.emptied === false) return { ok: false, attempted: true, reason: `authorized_keys not emptied (${out.reason || 'write failed'})` };
    return { ok: true };
  }

  // Task 4c: a payment hold FREEZES the rental (home-gpu: docker pause). The frozen fact is
  // written to the lease BEFORE the provider is called, so a crash in between leaves a lease
  // that says "frozen" over a running box (adopt pauses a held lease again) and never a paused
  // box nobody knows about. A failed freeze is recorded as owed (freezeOwed) for the retry.
  async function freezeLease(lease) {
    const provider = reconstructProvider(lease);
    if (!provider || typeof provider.freeze !== 'function') return { ok: false, code: NO_FREEZE_CONTROL, reason: 'provider cannot freeze a rental' };
    const cur = leases.get(lease.id);
    if (!cur) return { ok: false, reason: 'no such lease' };
    // A rental that is over is being torn down, not frozen.
    if (cur.state === 'released' || cur.state === 'release-pending') return { ok: false, reason: `lease is ${cur.state}` };
    leases.set(lease.id, { ...cur, frozen: true });
    persist();
    let reason = null;
    try { await provider.freeze(cur); } catch (e) { reason = (e && e.message) || String(e); }
    const after = leases.get(lease.id);
    let failures = 0;
    if (after && after.state !== 'released') {
      // Fix round 1 (ruling C): consecutive failed freezes are counted on the lease; from the
      // third on it carries freezeAlert (shown by the leases command and /v1/leases).
      failures = reason == null ? 0 : (Number(after.freezeFailures) || 0) + 1;
      leases.set(lease.id, { ...after, freezeOwed: reason != null, freezeFailures: failures, freezeAlert: failures >= FREEZE_ALERT_AFTER });
      persist();
    }
    return reason == null ? { ok: true } : { ok: false, reason, failures, alert: failures >= FREEZE_ALERT_AFTER };
  }

  // Task 4c: undo freezeLease. ok only when the box is known not to be paused (unpaused now,
  // was never paused, or is gone); the frozen fact is cleared only then. A provider that cannot
  // freeze has nothing to unfreeze.
  async function unfreezeLease(lease) {
    const provider = reconstructProvider(lease);
    if (!provider || typeof provider.unfreeze !== 'function') return { ok: true, nothingToUnfreeze: true };
    // In flight: the reconcile loop must not read "held and running" as a freeze gone missing.
    unfreezing.set(lease.id, (unfreezing.get(lease.id) || 0) + 1);
    try { await provider.unfreeze(leases.get(lease.id) || lease); } catch (e) { return { ok: false, reason: (e && e.message) || String(e) }; } finally {
      const n = (unfreezing.get(lease.id) || 1) - 1;
      if (n > 0) unfreezing.set(lease.id, n); else unfreezing.delete(lease.id);
    }
    const after = leases.get(lease.id);
    if (after && (after.frozen || after.freezeOwed)) {
      leases.set(lease.id, { ...after, frozen: false, freezeOwed: false, freezeFailures: 0, freezeAlert: false });
      persist();
    }
    return { ok: true };
  }
  async function restoreLeaseAccess(lease) {
    const provider = reconstructProvider(lease);
    // Fix round 3 (M3): callers match the code, never the reason text.
    if (!provider || typeof provider.restoreAccess !== 'function') return { ok: false, code: NO_ACCESS_CONTROL, reason: 'provider cannot restore access' };
    const cur = leases.get(lease.id) || lease;
    // Follow-ups round 2 (F1): the hold's key-empty write was cut off and may still land.
    //  - the first restore after it puts the keys back as always, then records when the cut-off
    //    write has had its time (lateWriteSettleAt) and keeps the saved copy: one more is owed;
    //  - a restore after that only repairs an emptied file (a file with keys is left alone, so
    //    keys the renter added since are kept); once the time has passed it is the last one.
    const settling = !!(cur.emptyWriteUnsettled && cur.lateWriteSettleAt);
    await provider.restoreAccess(cur, { onlyIfEmpty: settling });
    const after = leases.get(lease.id);
    if (after && after.emptyWriteUnsettled) {
      const at = Date.now();
      if (!after.lateWriteSettleAt) {
        const settleAt = at + lateWriteSettleMs(provider);
        leases.set(lease.id, { ...after, lateWriteSettleAt: settleAt });
        persist();
        return { ok: true, settleAt };
      }
      if (settling && at < Number(after.lateWriteSettleAt)) return { ok: true, settleAt: Number(after.lateWriteSettleAt) };
      if (settling) {
        const { emptyWriteUnsettled, lateWriteSettleAt, ...rest } = after;
        void emptyWriteUnsettled; void lateWriteSettleAt;
        leases.set(lease.id, rest);
        persist();
      }
    }
    const now = leases.get(lease.id);
    // Fix round 3 (M1): a hold that started while the restore was in flight saved the restored
    // file for its own lift; that copy stays.
    if (now && now.savedAuthorizedKeys != null && !now.paymentHoldAt) {
      const { savedAuthorizedKeys, ...rest } = now;
      void savedAuthorizedKeys;
      leases.set(lease.id, rest);
      persist();
    }
    return { ok: true };
  }

  // F1: a hold lifted while its revoke was still in flight, and the revoke's key-empty write was
  // cut off: the lift's restore already ran, so the time the write is given counts from now.
  function armLateWriteSettle(leaseId) {
    const cur = leases.get(leaseId);
    if (!cur) return null;
    const settleAt = Date.now() + lateWriteSettleMs(reconstructProvider(cur));
    leases.set(leaseId, { ...cur, emptyWriteUnsettled: true, lateWriteSettleAt: settleAt });
    persist();
    return settleAt;
  }

  // Payment integrity 3.6: undo a paid extension whose payment the backend reversed. Takes
  // the time back off the expiry and forgets the id, so a re-applied extension extends again.
  function revertLeaseExtension(leaseId, extensionId) {
    const cur = leases.get(leaseId);
    if (!cur || !extensionId) return null;
    const applied = Array.isArray(cur.appliedExtensions) ? cur.appliedExtensions : [];
    if (!applied.includes(extensionId)) return null;
    const ms = Number((cur.extensionMs || {})[extensionId]) || 0;
    const extensionMs = { ...(cur.extensionMs || {}) };
    delete extensionMs[extensionId];
    const next = {
      ...cur,
      expiresAt: Number(cur.expiresAt) - ms,
      appliedExtensions: applied.filter((id) => id !== extensionId),
      extensionMs,
    };
    leases.set(leaseId, next);
    persist();
    return next;
  }

  // Public: release a specific lease now (used by rental M4 cleanup).
  async function releaseLease(lease) {
    const provider = reconstructProvider(lease);
    const ok = await tryRelease(lease, provider);
    unpublishUpstream((bound.get(lease.id) || {}).agentId || lease.boundAgentId || null);
    return ok;
  }

  // Gate a PAID acquire against the ceiling, reserving headroom synchronously so
  // concurrent acquires can't jointly exceed it (H3). Records the pending lease the
  // instant acquire returns (C4). max<=0 blocks all paid provisioning.
  async function acquireUnderCeiling(provider, candidate, opts = {}) {
    // Round 4 (I-1a): with the lease file unreadable the committed spend is unknown and the new
    // lease could not be written: nothing is acquired.
    if (writesRefused()) {
      const why = leaseFileUnreadable ? `${LEASES_PATH} cannot be read (${leaseFileUnreadable})` : bootPassRefused;
      const err = new Error(`LEASE_FILE_UNREADABLE: ${why}; nothing is acquired until it is repaired and the dispatcher restarted`);
      err.code = 'LEASE_FILE_UNREADABLE';
      throw err;
    }
    const max = opts.maxUsdPerHour != null ? Number(opts.maxUsdPerHour) : Number(compute.max_usd_per_hour) || 0;
    const add = Number(candidate.usdPerHour) || 0;
    if (committedUsdPerHour() + reserved + add > max) {
      throw new Error(`CEILING_EXCEEDED committed=${committedUsdPerHour()} reserved=${reserved} add=${add} max=${max}`);
    }
    reserved += add;
    try {
      const lease = await provider.acquire(candidate, {
        jobId: opts.jobId,
        interruptible: opts.interruptible,
        renterKey: opts.renterKey,
      });
      return recordLease(lease, provider, opts.agentId || null, { providerName: opts.providerName, jobId: opts.jobId });
    } finally {
      reserved -= add;
    }
  }

  async function attachLocalLeases() {
    for (const [name, pcfg] of Object.entries(provCfgs)) {
      if (pcfg.type !== 'local') continue;
      const provider = createProvider('local', { id: `local:${name}`, ...pcfg });
      const cands = await provider.discover({});
      // local is owned hardware (no ceiling); record before waitReady (C4).
      let lease = recordLease(await provider.acquire(cands[0], {}), provider, pcfg.agent_id, { providerName: name });
      lease = recordLease(await provider.waitReady(lease, { timeoutMs: 60000 }), provider, pcfg.agent_id, { providerName: name });
      if (lease.state === 'ready') publishUpstream(pcfg.agent_id, lease); else unpublishUpstream(pcfg.agent_id);
    }
    persist();
  }

  async function attachVastLeases() {
    const max = Number(compute.max_usd_per_hour) || 0;
    for (const [name, pcfg] of Object.entries(provCfgs)) {
      if (pcfg.type !== 'vast') continue;
      const agentCfg = resolveVastAgentSlotConfig(agentConfigs, pcfg.agent_id);
      const slot = slotServicesFromAgentConfig(agentCfg);
      if (slot.some((s) => s.serviceType === 'gpu-rental')) {
        console.log(`  Compute: vast "${name}" idle (gpu-rental slot — acquire on job, not at boot)`);
        continue;
      }
      if (max <= 0) { console.log(`  Compute: vast "${name}" provisioning off (set compute.max_usd_per_hour > 0)`); continue; }
      const provider = createProvider('vast', { id: `vast:${name}`, ...pcfg });
      try {
        const cands = await provider.discover({});
        if (!cands.length) { console.log(`  Compute: vast "${name}" — no offers matched the spec`); continue; }
        // acquireUnderCeiling records the pending lease before waitReady (C4).
        const pending = await acquireUnderCeiling(provider, cands[0], { agentId: pcfg.agent_id, providerName: name });
        const lease = recordLease(await provider.waitReady(pending, { timeoutMs: 300000 }), provider, pcfg.agent_id, { providerName: name });
        if (lease.state === 'ready') publishUpstream(pcfg.agent_id, lease); else unpublishUpstream(pcfg.agent_id);
      } catch (e) {
        console.error(`  Compute: vast "${name}" attach failed: ${e.message}`);
      }
    }
    persist();
  }

  // Task 4c: the reconcile loop's check that a rental's freeze agrees with its lease. A pause or
  // unpause that timed out can still land later; this corrects it within one tick: a held lease
  // whose box runs is frozen, and a lease that is not held whose box is paused is unfrozen (a
  // paid renter is never left paused). Only for providers whose probe reports `paused`.
  async function healFreeze(lease, health) {
    if (!lease || !lease.jobId || !health || typeof health.paused !== 'boolean') return;
    if (lease.paymentHoldAt && !health.paused) {
      // A lift unpausing it right now is not a missing freeze (the hold is cleared the moment
      // its unpause returns).
      if (unfreezing.has(lease.id)) return;
      const r = await freezeLease(lease);
      const after = leases.get(lease.id);
      if (after && !after.paymentHoldAt && after.state !== 'released') {
        // lifted while the pause was in flight: a paid renter is never left paused
        await unfreezeLease(after);
        return;
      }
      if (r.ok) console.warn(`[Compute] ${lease.id} is on a payment hold but was running — paused`);
      else console.error(`[Compute] ${lease.id} is on a payment hold but is running, and could NOT be paused (${r.reason})`);
    } else if (!lease.paymentHoldAt && health.paused) {
      const r = await unfreezeLease(lease);
      // Fix round 1 (M1): held meanwhile. That hold's own pause landed before this unpause, and
      // its session kill was refused on the paused box: end the sessions (when the hold revoked
      // direct access) and freeze it again.
      const held = leases.get(lease.id);
      if (held && held.paymentHoldAt && held.state !== 'released') {
        const provider = reconstructProvider(held);
        if (held.paymentHoldAccessRevoked && provider && typeof provider.endSessions === 'function') {
          try { await provider.endSessions(held); } catch { /* the freeze below still runs */ }
        }
        const f = await freezeLease(held);
        if (!f.ok) console.error(`[Compute] ${lease.id} was held while it was being unpaused, and could NOT be paused again (${f.reason})`);
        return;
      }
      if (r.ok) console.warn(`[Compute] ${lease.id} is not on a payment hold but was paused — unpaused`);
      else console.error(`[Compute] ${lease.id} is not on a payment hold but is paused, and could NOT be unpaused (${r.reason})`);
    }
  }

  // Fix round 3 (R2-3, owner ruling): a controller whose boot pass was refused does nothing
  // irreversible (no release, no write, no sweep), but an unpaid renter does not keep the box past
  // its expiry because compute is stopped. Each tick, for every rental it knows (see
  // loadForReversibleUse):
  //  - past its expiry: the platform is asked about paid time (expiryVerdict; a paid extension
  //    moves the end in memory). Shown paid: as below. A definite "nothing paid" ('release': the
  //    answer showed none, or the grace for an unanswered ask ran out): the box is PAUSED, which is
  //    undone by an unpause (a later answer showing paid time, or the restart's own boot pass). The
  //    renter's keys are not revoked: their restore copy could not be saved, and a restart would
  //    lose it;
  //  - final review B-I5 (ruling R3-1): no answer yet ('wait': inside the normal grace, or this
  //    pass ran out of time to ask) leaves it as it is, as the normal tick does: a platform blip
  //    never pauses a paid renter, and once the grace runs out expiryVerdict says 'release'. Only a
  //    payment hold's own pause still applies (healFreeze on a held lease only pauses);
  //  - otherwise the unreadable-file mode's reversible step: a held box that runs is paused, a
  //    box that is not held and is paused is unpaused (healFreeze).
  // B-I5: the walk starts at the lease the last pass ran out of time for (rotateFrom, firstSkipped),
  // like the normal tick, so a lease late in a long list is asked too, in turn.
  const noFreezeSaid = new Set(); // B-M5 (R3-4): expired rentals already said to be unpausable
  async function refusedReversibleTick() {
    const expiryBudget = expiryPassBudget(expiryPassBudgetMs, now);
    for (const id of rotateFrom([...leases.keys()], expiryResumeAt)) {
      const lease = leases.get(id);
      if (!lease || !lease.jobId || lease.state === 'released' || lease.state === 'release-pending' || lease.state === 'pending') continue;
      try {
        const health = await reconstructProvider(lease).probe(lease);
        if (!health || !health.healthy) continue;
        let cur = leases.get(id);
        if (cur && Number.isFinite(Number(cur.expiresAt)) && Number(cur.expiresAt) <= now()) {
          const verdict = await expiryVerdict(cur, { budget: expiryBudget });
          cur = leases.get(id);
          if (!cur) continue;
          if (verdict === 'wait') { // R3-1: no answer yet, inside the grace
            if (cur.paymentHoldAt) await healFreeze(cur, health);
            continue;
          }
          if (verdict !== 'keep' || !(Number(cur.expiresAt) > now())) {
            if (health.paused === true || cur.frozen) continue; // already paused: left paused
            const r = await freezeLease(cur);
            if (r.ok) console.warn(`[Compute] ${id} (job ${cur.jobId}) is past its expiry with no paid time shown, and compute is stopped (nothing is released): PAUSED. It is unpaused if paid time is shown; the restart's boot pass decides the rest.`);
            else if (r.code !== NO_FREEZE_CONTROL || !noFreezeSaid.has(id)) {
              // B-M5 (R3-4): a provider that cannot pause (Vast) is said once per lease, not every tick
              if (r.code === NO_FREEZE_CONTROL) noFreezeSaid.add(id);
              console.error(`[Compute] ${id} (job ${cur.jobId}) is past its expiry with no paid time shown, and could NOT be paused (${r.reason}); compute is stopped, so it is not released either.${r.code === NO_FREEZE_CONTROL ? ' Said once for this rental.' : ''}`);
            }
            continue;
          }
        }
        if (cur) await healFreeze(cur, health);
      } catch { /* the next tick tries again */ }
    }
    expiryResumeAt = expiryBudget.firstSkipped ? expiryBudget.firstSkipped.leaseId : null; // B-I5 (N3)
  }

  const goneSince = new Map(); // leaseId -> when its provider said first, without another answer since, that the computer is gone
  const eachAlone = createEachAlone((id, why) => console.error(`[Compute] ${id} (job ${leases.get(id)?.jobId}) could not be looked at (${why}). The others are; this one is tried again on every tick.`));
  async function reconcileTick() {
    if (reconcileInFlight) return; // H4 — never let two ticks race
    reconcileInFlight = true;
    try {
      if (bootPassRefused) { // N1: nothing irreversible until the restart
        sayBootPassRefused();
        await refusedReversibleTick();
        return;
      }
      if (leaseFileUnreadable) {
        sayLeaseFileUnreadable(); // I-1a: every tick, until it is repaired
        // Round 5 (R2): rentals known from the last-good copy get the reversible part of the
        // tick only: a held one that runs is paused, one that is not held and is paused is
        // unpaused. No expiry, no release, no replacement, no write, no sweep.
        for (const id of [...leases.keys()]) {
          const lease = leases.get(id);
          if (!lease || !lease.jobId || lease.state === 'released') continue;
          try {
            const health = await reconstructProvider(lease).probe(lease);
            const cur = leases.get(id);
            if (health && health.healthy && cur) await healFreeze(cur, health);
          } catch { /* the next tick tries again */ }
        }
        return;
      }
      const expiryBudget = expiryPassBudget(expiryPassBudgetMs, now); // one deadline for this tick's asks
      // N3: start at the lease the previous pass ran out of time for (rotateFrom).
      for (const id of rotateFrom([...leases.keys()], expiryResumeAt)) await eachAlone(id, async () => {
        // Fix round 1 (M6): the lease as it is when its turn comes. Earlier iterations await; an
        // extension or a hold written meanwhile must be what expiry is decided on.
        let lease = leases.get(id);
        if (!lease || lease.state === 'released') return;
        const provider = reconstructProvider(lease);
        const agentId = (bound.get(id) || {}).agentId ?? lease.boundAgentId ?? null;

        // Expiry OR a prior failed release → (re)try release now.
        if (lease.state === 'release-pending' || (lease.expiresAt && now() > lease.expiresAt)) {
          // Round 5 (R3b): an expired job lease is released only once the platform has been
          // asked about paid extensions this dispatcher may have lost (expiryVerdict).
          if (lease.state !== 'release-pending' && lease.jobId) {
            const verdict = await expiryVerdict(lease, { budget: expiryBudget });
            if (verdict === 'wait') return;
            if (verdict === 'keep') {
              // it was expired, so it may never have been adopted after a restart
              const kept = hook('onExpiredLeaseKept', onExpiredLeaseKept);
              if (kept) { try { await kept(leases.get(id)); } catch (e) { console.error(`[Compute] ${id} was kept but could not be re-adopted (${(e && e.message) || e})`); } }
              return;
            }
            lease = leases.get(id); // as it is after the question
            if (!lease || lease.state === 'released') return;
          }
          await tryRelease(lease, provider);
          unpublishUpstream(agentId);
          return;
        }

        // Follow-ups round 2 (F2) / round 3 (M6): a rental still being started (pending, or no
        // expiry yet) belongs to its start. It is not probed at all: a jail that is created but
        // not running yet reads "unhealthy" and was released under its own start, and the
        // freezer self-test pauses the fresh jail on purpose. Its start makes it ready or
        // releases it; a start cut short by a crash is released at the next boot.
        if (lease.jobId && (lease.state === 'pending' || !lease.expiresAt)) return;

        const health = await provider.probe(lease);
        if (health.healthy) {
          goneSince.delete(id);
          // Task 4c: the lease as it is NOW — a hold (or a freeze mark) written while the probe
          // was in flight must not be overwritten by the copy read before it.
          const cur = leases.get(id);
          if (!cur || cur.state === 'released' || cur.state === 'release-pending') return;
          const next = { ...cur, state: 'ready' };
          leases.set(id, next);
          publishUpstream(agentId, next);
          await healFreeze(next, health);
          return;
        }

        // docker inspect blips (daemon restart, socket timeout), or a provider that did not say
        // how the machine is, are not a dead box. Releasing here deleted a paid one.
        if (health.uncertain) {
          goneSince.delete(id);
          console.warn(`[Compute] probe uncertain for ${id} (${health.reason || 'inspect failed'}) — keeping the ${lease.jobId ? 'paid rental' : 'machine'}`);
          return;
        }

        // Unhealthy. A job-bound rental is NEVER replaced — the buyer holds credentials
        // for THIS box; release it and let the job path handle the refund (H2). One answer is
        // not enough for that: it is given up when the next one, a minute later, says the same.
        if (lease.jobId) {
          const since = goneSince.get(id) ?? now();
          goneSince.set(id, since);
          if (now() - since < GONE_AGAIN_MS) {
            console.warn(`[Compute] the computer of ${id} (job ${lease.jobId}) is said to be gone (${health.reason || 'no reason given'}). It is asked about again, and given up if that stays so for a minute`);
            return;
          }
          goneSince.delete(id);
          await tryRelease(lease, provider);
          unpublishUpstream(agentId);
          return;
        }

        // Elastic non-job lease: replace-on-death. Release the dead box FIRST so its cost
        // frees ceiling headroom before the replacement acquire (H3).
        const caps = (provider && provider.capabilities) || {};
        if (caps.isElastic && caps.canProvision) {
          const released = await tryRelease(lease, provider);
          if (released) { leases.delete(id); bound.delete(id); }
          try {
            const cands = await provider.discover({});
            if (cands.length) {
              const pending = await acquireUnderCeiling(provider, cands[0], { agentId, providerName: lease.providerName });
              const fresh = recordLease(await provider.waitReady(pending, { timeoutMs: 300000 }), provider, agentId, { providerName: lease.providerName });
              if (fresh.state === 'ready') publishUpstream(agentId, fresh); else unpublishUpstream(agentId);
              return;
            }
          } catch { /* fall through to degrade */ }
        }
        leases.set(id, { ...lease, state: 'degraded' });
        unpublishUpstream(agentId);
      });
      expiryResumeAt = expiryBudget.firstSkipped ? expiryBudget.firstSkipped.leaseId : null; // N3
      persist();
      sayUnsaved(); // R3a: every tick while a paid extension or a hold change is not on disk
      // Round 3 (M2): then the jails no lease names.
      try { await sweepOrphanJails(); } catch { /* best-effort; the next tick tries again */ }
    } finally {
      reconcileInFlight = false;
    }
  }

  // Boot crash-recovery. Reconstruct providers WITH config so DELETEs are authenticated
  // (C1). Release terminal-job + non-job leases; a release failure keeps the lease as
  // release-pending. A still-active rental is REHYDRATED (kept in the map + file), not
  // wiped, so reconcile can expire/release it later (C3).
  async function releaseOrphansOnBoot(isJobActive, opts = {}) {
    bootPassRunning = true;
    try {
      return await releaseOrphansOnBootPass(isJobActive, opts);
    } catch (e) {
      // N1: the map in memory is empty or partial; nothing may be written from it.
      // (an unreadable active-jobs.json says so, naming the file, in its own message; a lease
      // that threw is named in it, R2-2)
      bootPassRefused = `The compute boot pass stopped: ${(e && e.message) || e}`;
      sayBootPassRefused();
      loadForReversibleUse();
      throw e;
    } finally {
      bootPassRunning = false;
    }
  }

  // R2-3: after a refusal, the rentals of a readable lease file that the pass did not reach are
  // known for the reversible tick only (as the last-good copy's are in the unreadable-file mode):
  // delivered rentals, whose provider can be built. A lease the pass reached is not loaded back.
  function loadForReversibleUse() {
    let file;
    try { file = readLeaseFile(); } catch { return; }
    if (!file || file.unreadable) return;
    for (const [id, l] of Object.entries(file.leases || {})) {
      if (bootPassSeen.has(id) || leases.has(id)) continue;
      if (!l || !l.jobId || (l.state !== 'ready' && l.state !== 'degraded')) continue;
      let provider;
      try { provider = reconstructProvider(l); } catch { continue; }
      leases.set(id, l);
      bound.set(id, { provider, agentId: l.boundAgentId || null, jobId: l.jobId });
    }
  }

  async function releaseOrphansOnBootPass(isJobActive, { expiryBudget: bootBudget = null } = {}) {
    const activeSet = typeof isJobActive === 'function' ? null : new Set(Object.keys(loadActiveJobs()));
    const active = isJobActive || ((jobId) => activeSet.has(jobId));
    // Round 4 (I-1a): a MISSING file is a fresh install (no leases). An UNREADABLE one is not
    // "no leases": nothing is released, nothing is swept and the file is not replaced.
    const file = readLeaseFile();
    if (file.unreadable) {
      leaseFileUnreadable = file.error || 'unreadable';
      // Round 5 (R2): the last-good copy, for reversible actions only (see fromLastGoodCopy).
      // Only delivered rentals are taken from it: a lease that was pending or being released
      // has nothing to adopt, and nothing is released here.
      // (a copy that is missing or unreadable itself reads as no leases)
      for (const [id, lease] of Object.entries(readLeaseFile(LEASES_PREV_PATH).leases)) {
        if (!lease || !lease.jobId || (lease.state !== 'ready' && lease.state !== 'degraded')) continue;
        leases.set(id, lease);
        bound.set(id, { provider: reconstructProvider(lease), agentId: lease.boundAgentId || null, jobId: lease.jobId });
        fromLastGoodCopy++;
      }
      sayLeaseFileUnreadable();
      return;
    }
    const persisted = file.leases;
    const keep = new Map();
    // One deadline for the boot's asks; the caller passes the same one to every controller of a boot.
    const expiryBudget = bootBudget || expiryPassBudget(expiryPassBudgetMs, now);
    // First those that nobody has to be asked about: a start that is refused because of one of them has let none go yet. Then those that are over, the longest over first: a program that
    // is started again and again comes to each of them, also where one question takes all the time there is.
    const startedAt = now();
    const overAt = ([, lease]) => (Number(lease?.expiresAt) <= startedAt ? Number(lease.expiresAt) : 0);
    for (const [id, lease] of Object.entries(persisted).sort((a, b) => overAt(a) - overAt(b))) {
      bootPassSeen.add(id);
      try {
        await bootPassLease(id, lease, keep, active, expiryBudget);
      } catch (e) {
        // R2-2: the refusal names the lease that stopped the pass
        if (e && typeof e === 'object') {
          if (!e.bootPassLeaseId) { e.bootPassLeaseId = id; e.message = `${e.message} (lease ${id})`; }
          throw e;
        }
        throw new Error(`${e} (lease ${id})`);
      }
    }
    // N3: the first reconcile tick starts at the lease this boot ran out of time for.
    const skipped = expiryBudget.firstSkipped && expiryBudget.firstSkipped.leaseId;
    expiryResumeAt = skipped && leases.has(skipped) ? skipped : null;
    // Final review B-M4 (R3-3): the pass's one write. noteUnsaved is off during the pass (its
    // writes are carried by this one), so a failure here is said here: what the pass decided (a
    // paid extension found, a release-pending mark) exists only in memory until a later write lands
    // (every reconcile tick tries, and says NOT ON DISK until one does).
    let wrote = false;
    try { wrote = persistLeases(keep) === true; } catch { wrote = false; }
    if (!wrote) {
      unsaved.set('boot pass', new Set([`the lease map it decided (${keep.size} rental(s) kept)`]));
      sayUnsaved();
    }
    // Round 3 (M2): then the jails no lease names at all.
    try { await sweepOrphanJails(); } catch { /* best-effort */ }
  }

  // One lease of the boot pass (kept, asked about paid time, or released).
  async function bootPassLease(id, lease, keep, active, expiryBudget) {
    {
      if (!lease || !lease.state || lease.state === 'released') return;
      // A delivered rental is wiped from active-jobs.json by crash recovery
      // before poll-mode boots the controller. active-jobs is therefore the
      // wrong signal. An unexpired job lease is still paid time — keep the
      // jail and let adoptLiveRentals re-attach. Expired, or no expiry, still
      // releases (the old orphan path).
      const expiresAt = Number(lease.expiresAt);
      const paidStill = !!(lease.jobId && Number.isFinite(expiresAt) && expiresAt > now());
      // Round 3 (P1): a lease still `pending` was being started when the process died. No
      // credential ever left for it, so it is never a live rental, whatever the job list says:
      // release it (its jail id is on the lease since the create).
      const starting = lease.state === 'pending';
      if (lease.jobId && !starting && (active(lease.jobId) || paidStill)) {
        leases.set(id, lease);
        bound.set(id, { provider: reconstructProvider(lease), agentId: lease.boundAgentId || null, jobId: lease.jobId });
        keep.set(id, lease);
        return;
      }
      // Round 5 (R3b): a delivered rental past its LOCAL expiry. The extension that paid for
      // more may never have reached this file (its write failed, then the restart). The
      // platform is asked first: paid beyond now → kept (and adopted like any live rental);
      // not reachable → kept for now, the reconcile asks again and gives up after the grace.
      if (lease.jobId && lease.state === 'ready' && Number.isFinite(expiresAt)) {
        leases.set(id, lease);
        bound.set(id, { provider: reconstructProvider(lease), agentId: lease.boundAgentId || null, jobId: lease.jobId });
        const verdict = await expiryVerdict(lease, { budget: expiryBudget });
        if (verdict !== 'release') { keep.set(id, leases.get(id)); return; }
        leases.delete(id);
        bound.delete(id);
      }
      const provider = reconstructProvider(lease);
      try {
        await provider.release(lease);
      } catch {
        const pend = { ...withoutSavedKeys(lease), state: 'release-pending' };
        leases.set(id, pend);
        bound.set(id, { provider, agentId: lease.boundAgentId || null, jobId: lease.jobId });
        keep.set(id, pend);
      }
    }
  }

  /** The key by which this computer answers now, for its buyer (providers/ssh-keys.js). Throws where it can't be told. */
  const hostKeyOf = (lease) => reconstructProvider(lease).hostKeyOf(leases.get(lease.id) ?? lease);

  function getLeases() { return [...leases.values()]; }
  // Round 4 (I-1a): why the lease file could not be read at boot, or null.
  function leaseFileProblem() { return leaseFileUnreadable; }
  // N1: why the boot pass refused (its inputs unreadable, or it failed part-way), or null.
  function bootInputProblem() { return bootPassRefused; }

  // Test/compat seams.
  function _injectBoundLease(lease, provider, agentId) {
    const l = { ...lease, boundAgentId: agentId };
    leases.set(l.id, l);
    bound.set(l.id, { provider, agentId, jobId: l.jobId });
  }
  function bindJobLease(lease, provider, agentId, jobId) {
    return recordLease({ ...lease, jobId }, provider, agentId, {});
  }

  return {
    attachLocalLeases, attachVastLeases, reconcileTick, releaseOrphansOnBoot, sweepOrphanJails, noteLeaseContainer, getLeases, leaseFileProblem, bootInputProblem,
    publishUpstream, unpublishUpstream, committedUsdPerHour, acquireUnderCeiling, recordLease, recordLeaseChecked,
    hostKeyOf, releaseLease, extendLease, revertLeaseExtension, setLeasePaymentHold, suspendLeaseAccess, restoreLeaseAccess, armLateWriteSettle, freezeLease, unfreezeLease, bindJobLease, _injectBoundLease,
    expiryVerdict, noteDelivered, noteHire, // item 24b: the cleanup's local-expiry teardown asks through it too
  };
}

// Singleton handle for the control API. Set by maybeStartComputeSupply.
let current = null;
function getCurrentController() { return current; }

async function maybeStartComputeSupply({ cfg, agentConfigs, expiryBudget = null }) {
  if (!cfg || !cfg.compute || cfg.compute.enabled !== true) { current = null; return null; }
  const ctrl = createSupplyController({ cfg, agentConfigs });
  try { await ctrl.releaseOrphansOnBoot(undefined, { expiryBudget }); } catch { /* said by the controller (N1 below) */ }
  // Hire-duration fix round 2 (N1): a boot pass that could not read its inputs, or failed part-way,
  // stops the start here: no card lock reclaimed (no lock is known to be stale), nothing attached,
  // and the controller refuses every write. (An empty lease map persisted by the attach steps used
  // to wipe leases.json and its last-good copy before the boot exited 1.) The reconcile loop still
  // runs, and each tick only says the refusal, as for an unreadable lease file: a daemon that
  // stays up (crash recovery could read active-jobs.json) keeps saying why compute is stopped.
  const refused = !!ctrl.bootInputProblem();
  if (!refused) {
    try {
      const { reclaimStaleHomeGpuLocks } = require('./providers/home-gpu');
      // Round 4 (I-1a): with an unreadable lease file no card lock is known to be stale.
      if (!ctrl.leaseFileProblem()) reclaimStaleHomeGpuLocks(ctrl.getLeases());
    } catch { /* lock reclaim is best-effort */ }
    await ctrl.attachLocalLeases();
    await ctrl.attachVastLeases();
  }
  const ms = Number(cfg.compute.reconcile_ms) || 60000;
  const timer = setInterval(() => { ctrl.reconcileTick().catch(() => {}); }, ms);
  if (timer.unref) timer.unref();
  ctrl._timer = timer;
  current = ctrl;
  return ctrl;
}

module.exports = { createSupplyController, maybeStartComputeSupply, getCurrentController, setRentalLeaseHooks, EXPIRY_PASS_BUDGET_MS, expiryPassBudget, rotateFrom, withoutSavedKeys, NO_ACCESS_CONTROL, NO_FREEZE_CONTROL, FREEZE_ALERT_AFTER };
