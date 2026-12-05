'use strict';

const { formatVrsc } = require('./wallet');
const { satsOf } = require('./dataset-price');

/**
 * A GPU period is one listed price for the whole window. Paying a different
 * amount would either underpay that window or make every later extension use
 * the wrong rate. A labour listing is a floor: a larger task can pay more.
 * Dataset hires are priced from the question, not from this flat listing.
 */
function assertPaysListing({ serviceType, amount, listedPrice } = {}) {
  const type = serviceType || '';
  if (type === 'dataset' || type === 'data') return { ok: true };
  const listed = satsOf(listedPrice);
  if (!listed.ok || listed.sats <= 0) return { ok: true };
  const paid = satsOf(amount);
  if (!paid.ok || paid.sats <= 0) {
    return { ok: false, code: 'BAD_AMOUNT', message: (paid && paid.error) || '--amount must be a positive number' };
  }
  const shown = formatVrsc(listed.sats);
  if (type === 'gpu-rental' || type === 'compute') {
    if (paid.sats !== listed.sats) {
      return {
        ok: false,
        code: 'COMPUTE_PRICE',
        message: `This GPU period is listed at ${shown}. Pass --amount ${shown}. One payment holds the machine for that period; unused minutes are not refunded. Another period is an extension at the same price.`,
      };
    }
    return { ok: true };
  }
  if (paid.sats < listed.sats) {
    return {
      ok: false,
      code: 'LISTING_PRICE',
      message: `This listing is ${shown}. Pass --amount of at least that. A larger task can pay more; the seller accepts or refuses.`,
    };
  }
  return { ok: true };
}

/**
 * May the dispatcher AUTO-accept this hire? (payment-gaming review D2, 2026-12-04;
 * payment-integrity Task 1.3, 2026-12-05)
 *
 * One gate for every auto-accept path: poll, webhook job.requested and webhook
 * bounty.awarded. The backend refuses a hire with no listing and a bounty job carries the
 * winner's listing, so every real hire names one.
 * - NO_LISTING: a permanent skip (skip: true), logged once per job.
 * - LISTING_UNKNOWN: hold; the caller counts misses and refreshes the service list.
 * - The amount is compared against job.minAcceptableAmount (the floor the backend enforced,
 *   signed data-sharing discount included) when present, else the listed price. A GPU
 *   period is accepted between that floor and its listed price (exactly the listed price
 *   when there is no floor).
 */
/** The backend accepts a hire up to 1 sat under its floor (float slack); so does the gate. */
const FLOOR_SLACK_SATS = 1;

function acceptPriceGate({ job, services } = {}) {
  const serviceId = job && (job.serviceId || job.service_id);
  if (!serviceId) {
    return { ok: false, code: 'NO_LISTING', skip: true, message: 'the hire names no listing, so there is no price to check; skipping it' };
  }
  const list = Array.isArray(services) ? services : [];
  const svc = list.find((s) => s && (s.id === serviceId || s.serviceId === serviceId));
  if (!svc) {
    return { ok: false, code: 'LISTING_UNKNOWN', message: `listing ${serviceId} is not loaded yet, holding until it is` };
  }
  const serviceType = svc.serviceType || svc.service_type;
  const floor = job.minAcceptableAmount;
  const hasFloor = floor !== null && floor !== undefined && Number.isFinite(Number(floor)) && Number(floor) > 0;
  const isGpu = serviceType === 'gpu-rental' || serviceType === 'compute';
  // Wave 2 (owner ruling): a GPU period discounted by the buyer's signed data-sharing terms is
  // accepted at or above the backend floor, and never above the listed price (more would buy
  // the wrong rate). The lease still runs the full listed period: the discount is a price cut.
  // Fix round 2: a GPU floor that is present but unreadable is refused, never skipped.
  if (isGpu && floor !== null && floor !== undefined && floor !== '' && !hasFloor) {
    return { ok: false, code: 'COMPUTE_PRICE', message: `This GPU period's floor (${floor}) cannot be read; the hire is not accepted.` };
  }
  if (isGpu && hasFloor) {
    const paid = satsOf(job.amount);
    const lo = satsOf(Number(floor));
    const hi = satsOf(svc.price);
    if (!paid.ok || paid.sats <= 0) {
      return { ok: false, code: 'BAD_AMOUNT', message: (paid && paid.error) || '--amount must be a positive number' };
    }
    // Fix round: the floor is enforced whenever it parses, even if the listed price is
    // unreadable or 0, with the backend's 1 sat of float slack (budget-limits.ts hireAmountError).
    if (lo.ok && paid.sats < lo.sats - FLOOR_SLACK_SATS) {
      return { ok: false, code: 'COMPUTE_PRICE', message: `This GPU period's floor is ${formatVrsc(lo.sats)}. The hire paid ${formatVrsc(paid.sats)}.` };
    }
    if (hi.ok && hi.sats > 0 && paid.sats > hi.sats) {
      return {
        ok: false,
        code: 'COMPUTE_PRICE',
        message: `This GPU period is listed at ${formatVrsc(hi.sats)}. The hire paid ${formatVrsc(paid.sats)}, more than the period price.`,
      };
    }
    return { ok: true };
  }
  const useFloor = hasFloor && !isGpu;
  if (useFloor) {
    const paid = satsOf(job.amount);
    const lo = satsOf(Number(floor));
    if (paid.ok && lo.ok && paid.sats > 0 && paid.sats >= lo.sats - FLOOR_SLACK_SATS) return { ok: true };
  }
  return assertPaysListing({
    serviceType,
    amount: job.amount,
    listedPrice: useFloor ? Number(floor) : svc.price,
  });
}

const LISTING_MISS_REFRESH = 10;

/**
 * Record a refused gate for one job. Logs once per job; NO_LISTING marks the job seen so
 * it is never re-checked. LISTING_UNKNOWN counts misses in memory (next to _inviteHeld; a
 * restart resets it, which is harmless) and returns refresh: true on every 10th miss so the
 * caller reloads the service list once.
 */
function priceGateHold(state, jobId, gate) {
  if (!state._inviteHeld) state._inviteHeld = new Set();
  const key = `price:${jobId}`;
  if (!state._inviteHeld.has(key)) {
    state._inviteHeld.add(key);
    console.warn(`[PRICE] not accepting ${String(jobId).slice(0, 8)}: ${gate.message}`);
  }
  if (gate.skip) {
    if (state.seen && typeof state.seen.set === 'function') state.seen.set(jobId, Date.now());
    return { refresh: false };
  }
  if (gate.code === 'LISTING_UNKNOWN') {
    if (!state._listingMisses) state._listingMisses = new Map();
    const n = (state._listingMisses.get(jobId) || 0) + 1;
    if (n >= LISTING_MISS_REFRESH) {
      state._listingMisses.set(jobId, 0);
      return { refresh: true };
    }
    state._listingMisses.set(jobId, n);
  }
  return { refresh: false };
}

module.exports = { assertPaysListing, acceptPriceGate, priceGateHold, LISTING_MISS_REFRESH };
