'use strict';

const { formatVrsc } = require('./wallet');
const { satsOf } = require('./dataset-price');

/**
 * Same cap the API uses on hire and on each extension.
 * ceiling = +(adjustedPrice * 10).toFixed(4), adjustedPrice = price * (1 + markup/100).
 * A missing markup is null so the caller still posts and the API 400 is the authority.
 */
function serviceAmountCeiling(servicePrice, markupPct) {
  const price = Number(servicePrice);
  if (!(price > 0) || !Number.isFinite(price)) return null;
  if (markupPct == null || markupPct === '') return null;
  const markup = Number(markupPct);
  if (!Number.isFinite(markup)) return null;
  const adjustedPrice = price * (1 + markup / 100);
  const ceiling = +(adjustedPrice * 10).toFixed(4);
  return { ceiling, adjustedPrice };
}

function listingMarkup(service) {
  if (!service || typeof service !== 'object') return null;
  for (const key of ['markupPct', 'markup_pct', 'sellerMarkupPct', 'markup']) {
    if (service[key] != null && service[key] !== '') return service[key];
  }
  return null;
}

/**
 * A GPU period is one listed price for the whole window. Paying a different
 * amount would either underpay that window or make every later extension use
 * the wrong rate. A labour listing is a floor: a larger task can pay more.
 * Dataset hires are priced from the question, not from this flat listing.
 * A model session is a floor at the listed price. Price 0 is not a session.
 */
function assertPaysListing({ serviceType, amount, listedPrice } = {}) {
  const type = serviceType || '';
  if (type === 'dataset' || type === 'data') return { ok: true };
  const listed = satsOf(listedPrice);
  if (type === 'api-endpoint' || type === 'model') {
    if (!listed.ok || listed.sats <= 0) {
      return { ok: false, code: 'MODEL_PRICE_UNSET', message: 'The seller has not set a session price.' };
    }
    const paidModel = satsOf(amount);
    if (!paidModel.ok || paidModel.sats <= 0) {
      return { ok: false, code: 'BAD_AMOUNT', message: (paidModel && paidModel.error) || '--amount must be a positive number' };
    }
    const shownModel = formatVrsc(listed.sats);
    if (paidModel.sats < listed.sats) {
      return {
        ok: false,
        code: 'LISTING_PRICE',
        message: `This session is ${shownModel}. Pass --amount of at least that. A larger window can pay more, up to the 10x ceiling.`,
      };
    }
    return { ok: true };
  }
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
 * winner's listing, so every real hire names one. Fails closed: no listing named, or the
 * named listing not in `services`, is refused. The caller re-reads that one listing from J41
 * before holding, and a held hire stays visible until it ends (held-hires.js); `accept-job`
 * accepts by hand.
 * The amount is compared against job.minAcceptableAmount (the floor the backend enforced,
 * signed data-sharing discount included) when present, else the listed price. A GPU period
 * is accepted between that floor and its listed price (exactly the listed price when there
 * is no floor).
 */
/** The backend accepts a hire up to 1 sat under its floor (float slack); so does the gate. */
const FLOOR_SLACK_SATS = 1;

function acceptPriceGate({ job, services } = {}) {
  const serviceId = job && (job.serviceId || job.service_id);
  if (!serviceId) {
    return { ok: false, code: 'NO_LISTING', message: 'the hire names no listing, so there is no price to check. Accept it by hand with accept-job.' };
  }
  const list = Array.isArray(services) ? services : [];
  const svc = list.find((s) => s && (s.id === serviceId || s.serviceId === serviceId));
  if (!svc) {
    return { ok: false, code: 'LISTING_UNKNOWN', message: `listing ${serviceId} is not among this agent's loaded listings` };
  }
  // The listing names the kind. When its row carries none, the job's own kind decides, so a
  // model hire is still held to the model rule (a session price must be set and paid).
  const jobType = job.serviceType || job.service_type || (job.kind === 'model' ? 'api-endpoint' : null);
  const serviceType = svc.serviceType || svc.service_type || jobType || 'agent';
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

module.exports = { assertPaysListing, acceptPriceGate, serviceAmountCeiling, listingMarkup };
