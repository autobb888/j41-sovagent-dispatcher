'use strict';
/**
 * Hires the accept price gate is holding, and the one re-read that may release them.
 *
 * Holding is the fail-closed choice, but a buyer can pay before the seller accepts, and
 * there is no escrow: the money is already at the seller's address while the job sits in
 * `requested`. So a hold must be visible (an event, a health item, a repeated warning while
 * the job is paid), and it must not rest on a listing snapshot taken at boot.
 */

const { acceptPriceGate } = require('./listing-price');

/** Gate results a fresh read of the listing could change. NO_LISTING and BAD_AMOUNT cannot. */
const REFRESHABLE = new Set(['LISTING_UNKNOWN', 'LISTING_PRICE', 'COMPUTE_PRICE', 'MODEL_PRICE_UNSET']);
/** One platform read per held job per minute: the poll revisits a held job every cycle. */
const REFRESH_MIN_MS = 60 * 1000;
/** A paid held job is the seller holding a buyer's money. Say so again this often. */
const PAID_REWARN_MS = 5 * 60 * 1000;
const HELD_MAX = 500;

function sameParty(a, b) {
  const x = String(a || '').trim().toLowerCase();
  const y = String(b || '').trim().toLowerCase();
  return x !== '' && x === y;
}

/** The listing row belongs to this agent: its seller id is the agent's i-address or name. */
function listingBelongsTo(row, agentInfo) {
  if (!row || !agentInfo) return false;
  const owners = [row.verusId, row.verus_id, row.agentVerusId].filter(Boolean);
  if (!owners.length) return false; // unidentifiable owner: never trust the row
  return owners.some((o) => sameParty(o, agentInfo.iAddress) || sameParty(o, agentInfo.identity));
}

/** Put one platform listing row into the agent's snapshot, keeping dispatcher-stamped fields. */
function upsertListing(state, agentInfo, row) {
  if (!state || !state.capabilities || typeof state.capabilities.get !== 'function') return [row];
  let cap = state.capabilities.get(agentInfo.id);
  if (!cap || typeof cap !== 'object') {
    cap = { workspace: false, services: [], profile: null };
    state.capabilities.set(agentInfo.id, cap);
  }
  if (!Array.isArray(cap.services)) cap.services = [];
  const at = cap.services.findIndex((s) => s && (s.id === row.id || s.serviceId === row.id));
  if (at >= 0) Object.assign(cap.services[at], row);
  else cap.services.push(row);
  return cap.services;
}

/**
 * The gate said no. Before holding, read that ONE listing from the platform, check it is
 * this agent's, put it in the snapshot, and run the gate once more.
 *
 * Never loosens the rule: the same gate decides, on fresher data. A read that fails, a row
 * that is not this agent's, or a row for another id leaves the first answer standing.
 */
async function recheckGateWithListing({ gate, job, client, agentInfo, state, now = Date.now() } = {}) {
  if (!gate || gate.ok) return gate;
  if (!REFRESHABLE.has(gate.code)) return gate;
  const serviceId = job && (job.serviceId || job.service_id);
  if (!serviceId || !client || typeof client.getService !== 'function' || !agentInfo) return gate;

  if (state) {
    if (!state._listingRefreshAt) state._listingRefreshAt = new Map();
    const key = `${agentInfo.id}\u0000${job.id}`;
    const last = state._listingRefreshAt.get(key);
    if (last && now - last < REFRESH_MIN_MS) return { ...gate, reread: 'recent' };
    state._listingRefreshAt.set(key, now);
    if (state._listingRefreshAt.size > HELD_MAX * 2) {
      state._listingRefreshAt.delete(state._listingRefreshAt.keys().next().value);
    }
  }

  let row;
  try {
    const res = await client.getService(serviceId);
    row = res && res.id ? res : (res && res.data);
  } catch (e) {
    return { ...gate, reread: 'failed', rereadError: e && e.message };
  }
  if (!row || typeof row !== 'object' || row.id !== serviceId) return { ...gate, reread: 'missing' };
  if (!listingBelongsTo(row, agentInfo)) {
    return {
      ok: false,
      code: 'LISTING_NOT_OURS',
      message: `listing ${serviceId} is not one of ${agentInfo.id}'s listings on J41`,
      reread: 'foreign',
    };
  }
  const services = upsertListing(state, agentInfo, row);
  const second = acceptPriceGate({ job, services });
  return { ...second, reread: 'done' };
}

/** What the operator is told, per code. The gate's own messages are written for the buyer. */
function holdReason(gate, job) {
  const serviceId = job && (job.serviceId || job.service_id);
  switch (gate && gate.code) {
    case 'NO_LISTING':
      return 'the hire names no listing, so there is no price to check';
    case 'LISTING_UNKNOWN':
      if (gate.reread === 'failed') return `listing ${serviceId} is not in this agent's loaded listings and J41 could not be read (${gate.rereadError || 'no answer'}); it is read again on the next poll`;
      if (gate.reread === 'missing') return `listing ${serviceId} is not in this agent's loaded listings and J41 does not return it`;
      return `listing ${serviceId} is not in this agent's loaded listings; it is read from J41 again on the next poll`;
    case 'LISTING_NOT_OURS':
      return gate.message;
    case 'LISTING_PRICE':
      return `the hire pays ${job && job.amount} and the listing asks more`;
    case 'COMPUTE_PRICE':
      return `the hire pays ${job && job.amount} and a GPU period is exactly its listed price`;
    case 'MODEL_PRICE_UNSET':
      return 'the listing has no session price set';
    case 'RENTAL_PRICE':
      return 'the listed period price could not be read from J41, and a rental period is never priced from the job amount; it is read again on the next poll';
    case 'BAD_AMOUNT':
      return `the hire amount (${job && job.amount}) is not a positive number`;
    default:
      return (gate && gate.message) || 'the price gate refused it';
  }
}

/**
 * Record that a hire is held. Emits `job.held` the first time and whenever the code or the
 * paid flag changes. Warns the first time, and again every PAID_REWARN_MS while it is paid.
 */
function noteHeldHire(state, { jobId, agentId, gate, job, paid, stage = 'accept', now = Date.now(), log = console } = {}) {
  if (!state || !jobId) return null;
  if (!state.heldHires) state.heldHires = new Map();
  const code = (gate && gate.code) || 'HELD';
  const reason = holdReason(gate, job);
  const isPaid = paid === true;
  const short = String(jobId).slice(0, 8);
  let entry = state.heldHires.get(jobId);
  const first = !entry;
  const changed = !first && (entry.code !== code || entry.paid !== isPaid);
  if (first) {
    entry = { jobId, agentId: agentId || null, heldSince: now, lastWarnAt: 0, warnings: 0 };
    state.heldHires.set(jobId, entry);
    if (state.heldHires.size > HELD_MAX) {
      // Drop the oldest UNPAID entry; a paid one is never dropped to make room.
      for (const [k, v] of state.heldHires) {
        if (!v.paid && k !== jobId) { state.heldHires.delete(k); break; }
      }
    }
  }
  Object.assign(entry, {
    stage,
    code,
    reason,
    paid: isPaid,
    amount: job && job.amount != null ? job.amount : null,
    currency: (job && job.currency) || null,
    serviceId: (job && (job.serviceId || job.service_id)) || null,
    buyerVerusId: (job && job.buyerVerusId) || null,
    lastSeenAt: now,
  });

  if (first || changed) {
    if (typeof state.emitEvent === 'function') {
      state.emitEvent('job.held', { jobId, agentId: entry.agentId, stage, code, reason, paid: isPaid, serviceId: entry.serviceId, amount: entry.amount });
    }
  }
  const dueAgain = isPaid && now - entry.lastWarnAt >= PAID_REWARN_MS;
  if (first || changed || dueAgain) {
    entry.lastWarnAt = now;
    entry.warnings += 1;
    if (stage === 'start') {
      log.error(`[PRICE] HELD AND PAID: job ${short} for ${entry.agentId} is accepted and paid but NOT STARTED (${code}: ${reason}).`);
    } else if (isPaid) {
      log.error(`[PRICE] HELD AND PAID: job ${short} for ${entry.agentId} is not accepted (${code}: ${reason}), ` +
        `and the buyer has already paid ${entry.amount ?? '?'}${entry.currency ? ' ' + entry.currency : ''}. ` +
        `The money is at this agent's address. Accept it with: accept-job ${entry.agentId} ${jobId} — or refund the buyer.`);
    } else {
      log.warn(`[PRICE] not accepting ${short} for ${entry.agentId} (${code}): ${reason}. ` +
        `To accept it by hand: accept-job ${entry.agentId} ${jobId}`);
    }
  }
  return entry;
}

function clearHeldHire(state, jobId) {
  if (!state || !jobId) return false;
  if (state._listingRefreshAt) {
    for (const k of state._listingRefreshAt.keys()) {
      if (k.endsWith(`\u0000${jobId}`)) state._listingRefreshAt.delete(k);
    }
  }
  return !!(state.heldHires && state.heldHires.delete(jobId));
}

/** Read model for health and status. A paid held hire is an operator item. */
function listHeldHires(state, now = Date.now()) {
  const map = state && state.heldHires;
  if (!map || typeof map.values !== 'function') return [];
  return [...map.values()].map((e) => ({
    jobId: e.jobId,
    agentId: e.agentId,
    stage: e.stage || 'accept',
    code: e.code,
    reason: e.reason,
    paid: e.paid === true,
    needsOperator: e.paid === true,
    amount: e.amount,
    currency: e.currency,
    serviceId: e.serviceId,
    heldSince: new Date(e.heldSince).toISOString(),
    heldForMs: Math.max(0, now - e.heldSince),
  }));
}

module.exports = {
  recheckGateWithListing,
  listingBelongsTo,
  noteHeldHire,
  clearHeldHire,
  listHeldHires,
  holdReason,
  REFRESHABLE,
  REFRESH_MIN_MS,
  PAID_REWARN_MS,
};
