'use strict';

const { validServicePrice } = require('@junction41/sovagent-sdk/dist/onboarding/service-pricing.js');
const { formatVrsc } = require('./wallet');
const { sameCurrency, satsOf } = require('./dataset-price');
const { untrusted } = require('./untrusted.js');

/** The coin of the chain: what a listing or a hire without a currency is in. */
const COIN = 'VRSC';
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** A price that stands in a list: a plain decimal. Nothing there is 0, as nobody filled it in; anything else is no price: null. */
function readPrice(raw) {
  if (raw === undefined || raw === null) return 0;
  if (typeof raw === 'string' ? !/^[0-9]+(\.[0-9]+)?$/.test(raw) : typeof raw !== 'number') return null;
  const price = Number(raw);
  return Number.isFinite(price) && price >= 0 ? price : null;
}

/** Every price that a listing names, [{ currency, price }]. No list: its single price. 0 in the list never hides the single price. */
function statedPrices(listing) {
  const own = { currency: listing.currency || COIN, price: readPrice(listing.price) };
  const list = (Array.isArray(listing.acceptedCurrencies) ? listing.acceptedCurrencies : [])
    .filter((e) => isObject(e) && typeof e.currency === 'string' && e.currency)
    .map((e) => ({ currency: e.currency, price: readPrice(e.price) }));
  if (!list.length) return [own];
  return list.map((e) => (e.price === 0 && sameCurrency(e.currency, own.currency) ? { ...e, price: own.price } : e));
}

/**
 * What a listing (a row of Junction41's) asks in one currency: { ok: true, price }, or why it has no price there. `price` and
 * `currency` of a row are only the first entry of its list, and an amount in one currency says nothing about a price in another:
 * whoever holds an amount against a listing asks here. Junction41 has the same rule, and
 * both are tested with the same test/fixtures/listing-price-vectors.json.
 *
 *   not-named  the listing doesn't name this currency
 *   unclear    it names it with several different prices, or with something that is no price. The same price twice is one price
 *   unset      0 in this currency, and a price in another: nobody filled it in. 0 is an answer only where all is 0
 */
function listingPriceIn(listing, currency) {
  const stated = statedPrices(listing);
  const here = stated.filter((e) => sameCurrency(e.currency, currency || COIN));
  if (!here.length) return { ok: false, why: 'not-named' };
  const { price } = here[0];
  if (price === null || here.some((e) => e.price !== price)) return { ok: false, why: 'unclear' };
  if (price === 0 && (stated.some((e) => e.price !== 0) || readPrice(listing.price) !== 0)) return { ok: false, why: 'unset' };
  return { ok: true, price };
}

/** The same for a listing as its identity has it on the chain, where the list is `pricing`, with a `price` or an `amount`. */
function chainPriceIn(entry, currency) {
  // What is no price at Junction41 is none here. 0 is left as it is: whether a listing can stand at it, its type decides.
  const priceOf = ({ price, amount }) => { const raw = price !== undefined ? price : amount; return raw === undefined ? raw : validServicePrice(raw, 'dataset') ?? 'none'; };
  const list = Array.isArray(entry.pricing) ? entry.pricing.filter((e) => isObject(e) && typeof e.currency === 'string' && e.currency).map((e) => ({ currency: e.currency, price: priceOf(e) })) : [];
  return listingPriceIn({ ...(list[0] || { currency: entry.currency, price: priceOf(entry) }), acceptedCurrencies: list }, currency);
}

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
  assertPaysListing, acceptPriceGate, serviceAmountCeiling, listingMarkup, listingPriceIn, chainPriceIn, agreedPriceOf, noPriceText,
};
