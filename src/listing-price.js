'use strict';

const { chainPriceIn, listingPriceIn, sameCurrency } = require('@junction41/sovagent-sdk/dist/hires/price.js');
const { formatVrsc } = require('./wallet');
const { satsOf } = require('./dataset-price');
const { junction41Number } = require('./junction41-rules');
const { untrusted } = require('./untrusted.js');

/** The coin of the chain: what a listing or a hire without a currency is in. */
const COIN = 'VRSC';

/**
 * What a listing asks in one currency: { ok: true, price }, or why it has no price there. The rule is the SDK's, and the same at Junction41, the
 * website and here: test/fixtures/listing-price-vectors.json. `listingPriceIn` is for a row of Junction41's, whose `price` and `currency` are only the
 * first entry of its list, and `chainPriceIn` for a listing as its identity has it on the chain. An amount in one currency says nothing about a price
 * in another: whoever holds an amount against a listing asks here.
 *
 *   not-named  the listing doesn't name this currency
 *   unclear    it names it with several different prices, or with something that is no price. The same price twice is one price
 *   unset      0 in this currency, and a price in another: nobody filled it in. 0 is an answer only where all is 0
 */
const WHY_NONE = {
  'not-named': 'names no price in',
  unclear: 'has more than one price, or one that can\'t be read, in',
  unset: 'has a price in another currency and none in',
};
/** Why there is no price to go by, in words. */
const noPriceText = (why, currency) => `the listing ${WHY_NONE[why]} ${untrusted(currency || COIN, 40)}`;

/**
 * Does Junction41 say that the numbers it shows for this job (`pricing`, and the floor) are in the job's currency? One that is older
 * than `pricing.currency` shows the listing's first price, whatever currency that is in.
 */
const isPricedInJobCurrency = (job) => sameCurrency(job?.pricing?.currency, job?.currency || COIN);

/**
 * What a hire of a listing with this price costs at least. The calls of a model are paid as they are used, so one that names no price is hired for the least that Junction41 takes. Null
 * for everything else without a price: that can't be hired.
 */
function leastOf(serviceType, price, currency) {
  if (Number(price) > 0) return price;
  return serviceType === 'api-endpoint' && sameCurrency(currency, COIN) ? junction41Number('hire-least') : null;
}

/** The price that a job was agreed at, or null where Junction41 doesn't say one in the job's currency. */
function agreedPriceOf(job) {
  const price = isPricedInJobCurrency(job) ? Number(job.pricing.servicePrice) : NaN;
  return Number.isFinite(price) && price > 0 ? price : null;
}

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

/** The seller's percent for more time: an offer says it itself, and one that names none asks for none. */
function listingMarkup(service) {
  if (!service || typeof service !== 'object') return null;
  if (service.says) return service.says.extensionPercent ?? 0;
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
        message: `This session is ${shownModel}. Pass --amount of at least that. More can be paid in advance.`,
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
 * Every price here is the one in the job's currency (listingPriceIn). A listing without a clear
 * one is held (LISTING_CURRENCY), and a floor counts only where it is known to be in that
 * currency: Junction41 says so, or the listing's first price, which an older one goes by, is.
 */
/** The backend accepts a hire up to 1 sat under its floor (float slack); so does the gate. */
const FLOOR_SLACK_SATS = 1;

function acceptPriceGate({ job, services } = {}) {
  const serviceId = job && (job.serviceId || job.service_id);
  if (!serviceId) {
    return { ok: false, code: 'NO_LISTING', message: 'the hire names no listing, so there is no price to check' };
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
  if (serviceType === 'dataset' || serviceType === 'data') return { ok: true }; // priced by its question
  const listed = listingPriceIn(svc, job.currency);
  if (!listed.ok) return { ok: false, code: 'LISTING_CURRENCY', message: noPriceText(listed.why, job.currency) };
  const floor = isPricedInJobCurrency(job) || sameCurrency(svc.currency || COIN, job.currency || COIN) ? job.minAcceptableAmount : null;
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
    const hi = satsOf(listed.price);
    if (!paid.ok || paid.sats <= 0) {
      return { ok: false, code: 'BAD_AMOUNT', message: (paid && paid.error) || '--amount must be a positive number' };
    }
    // Fix round: the floor is enforced whenever it parses, even if the listed price is
    // unreadable or 0, with 1 satoshi of room for rounding, as Junction41 has it.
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
    listedPrice: useFloor ? Number(floor) : listed.price,
  });
}

module.exports = {
  assertPaysListing, acceptPriceGate, serviceAmountCeiling, listingMarkup, leastOf, listingPriceIn, sameCurrency, chainPriceIn, agreedPriceOf, noPriceText,
};
