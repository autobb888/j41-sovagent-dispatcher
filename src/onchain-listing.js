'use strict';
/**
 * The sovagent's listings on chain (owner decision 2026-12-11: the chain always wins).
 *
 * J41 rewrites a listing with source 'chain' from the identity's services entry at every index pass, and refuses API
 * edits of it (409 CHAIN_SOURCED). So the dispatcher changes a chain listing's price or status by writing the
 * identity's services entry, then asks J41 to re-read the identity (POST /v1/agents/:id/refresh).
 *
 * updateidentity REPLACES the contentmultimap: every write reads the current identity, and the dispatcher's guarded
 * builder (src/identity-update.js) builds from the identity output being spent, replaces only the keys given as
 * additions, and keeps everything else (the private address included); writeIdentityUpdate then refuses to broadcast
 * a transaction that changes anything the write does not own. Never with clearContentmultimap. Inside the services entry, a write changes only what it owns (the price, or a
 * status) and carries every other field of every service as it is on chain, the way J41's on-chain editor does.
 *
 * Pure planners (readOnChainServices, planReprice, planPauseWrite) plus one writer (writeIdentityUpdate) with the
 * builder and the client injected, so tests stub the RPC and J41.
 */

const { nameClashGroups } = require('./listing-names');
const sdkVdxf = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
// assertContentmultimapValueSizes: the chain truncates a value past 5,000 bytes; the SDK's check refuses it (fix round 1,
// M6: never a no-op stand-in; the vendored SDK exports it).
const { assertContentmultimapValueSizes, renameKeys } = sdkVdxf;
const { verifyIdentityWrite } = require('./identity-update');
const { keptWords } = require('./kept-coins');
const { buildWith, orThatTheyWait } = require('./coins-wait');
const { noteWrite, standingIn, whatWaits } = require('./last-write');
const { keyAddress, keyValue, namesOf, valueText, valuesOf } = require('./key-names');
const { kindByName, parseListingKind } = require('./listing-kind');
const newForm = require('./new-form');
const offers = require('./offers');

/** Additions of one text under one of our keys, by its name, for an identity with these names (key-names.js: namesOf). */
function textAdditions(name, text, names) {
  const key = keyAddress(name, names.network, names.form);
  return { [key]: [keyValue(key, text, names)] };
}

/** J41's price rule: 0 only for these service types. */
const ZERO_PRICE_SERVICE_TYPES = new Set(['api-endpoint', 'dataset']);
const SERVICE_TYPES = new Set(['agent', 'api-endpoint', 'gpu-rental', 'dataset']);
/** The dispatcher's floor for a price above zero (kept from the shipped service-price). */
const MIN_SERVICE_PRICE = 0.0001;
const PRICE_TEXT = /^(0|[1-9]\d*)(\.\d{1,8})?$/;
/**
 * The highest price the dispatcher writes, for every price of an entry (its secondary currencies too). Owner
 * decision 2026-12-12: 1,000,000. VRSC-only testing; revisit when conversions are on. (Final review B-I3 set the first
 * ceiling: J41 reads a price as a number and works in satoshis (price × 1e8), so any ceiling must keep that an exact
 * integer in a JavaScript number, and a price with hundreds of digits reads as not finite, so J41 skips the entry and
 * takes the listing off the market.)
 */
const MAX_SERVICE_PRICE = 1000000;

/**
 * J41's listing text limits, mirrored: the shortest and longest length of each text. Counted in characters as Postgres counts them (an emoji is one). An on-chain entry
 * outside them is skipped by J41's index pass, and the listing it had goes inactive; so nothing outside them is
 * written (final review B-I3).
 */
const SERVICE_TEXT_LIMITS = {
  name: { min: 3, max: 100 },
  description: { min: 0, max: 2000 },
  category: { min: 0, max: 50 },
  turnaround: { min: 0, max: 50 },
  currency: { min: 0, max: 20 },
};
const LIMIT_LABEL = { name: 'name', description: 'description', category: 'category', turnaround: 'length (turnaround)', currency: 'currency' };
const charLength = (text) => [...text].length;

/** Does any text inside `v` (keys and values, at any depth) hold U+0000? Postgres stores no NUL, so J41 cannot list it. */
function holdsNul(v) {
  if (typeof v === 'string') return v.includes('\u0000');
  if (Array.isArray(v)) return v.some(holdsNul);
  if (v && typeof v === 'object') return Object.entries(v).some(([k, x]) => k.includes('\u0000') || holdsNul(x));
  return false;
}

/** The primary currency of an entry as J41 reads it: the first pricing entry's, else the entry's own. */
function primaryCurrencyOf(entry) {
  const first = Array.isArray(entry.pricing) && isServiceObject(entry.pricing[0]) ? entry.pricing[0] : null;
  if (first && typeof first.currency === 'string') return first.currency;
  return typeof entry.currency === 'string' ? entry.currency : null;
}

/**
 * Why J41 would not list this services entry (a text outside the limits, or a NUL character), or null. The same
 * fields J41 checks: name, description, category, turnaround and the primary currency.
 */
function serviceLimitsError(entry) {
  if (!isServiceObject(entry)) return null;
  const label = typeof entry.name === 'string' ? `Service "${entry.name.replace(/\u0000/g, '\\0').slice(0, 60)}"` : 'A service';
  if (holdsNul(entry)) {
    return fail('SERVICE_TEXT_NUL', `${label}: a text field holds a NUL character (U+0000), which J41 cannot store. Remove it; nothing was written.`);
  }
  const values = { name: entry.name, description: entry.description, category: entry.category, turnaround: entry.turnaround, currency: primaryCurrencyOf(entry) };
  for (const field of Object.keys(SERVICE_TEXT_LIMITS)) {
    const value = values[field];
    if (value === null || value === undefined || value === '') { if (field !== 'name') continue; }
    const n = charLength(String(value === null || value === undefined ? '' : value));
    const { min, max } = SERVICE_TEXT_LIMITS[field];
    if (n >= min && n <= max) continue;
    return fail('SERVICE_OUTSIDE_LIMITS', min > 0
      ? `${label}: the ${LIMIT_LABEL[field]} must be ${min} to ${max} characters (it has ${n}). J41 would not list it; nothing was written.`
      : `${label}: the ${LIMIT_LABEL[field]} must be at most ${max} characters (it has ${n}). J41 would not list it; nothing was written.`,
    { field });
  }
  return null;
}

function fail(code, message, extra) {
  return { ok: false, code, message, ...(extra || {}) };
}

function errorOf(result) {
  const err = new Error(result.message || result.code);
  err.code = result.code;
  return err;
}

// ── reading ────────────────────────────────────────────────────────────────

/** What an identity says that it sells, in so many words: `listing.kind`, or the mark from before beside its terms. Null: it says nothing that anybody can read. */
function kindSaid(identity, network) {
  const said = (name) => valueText(valuesOf(identity, name, network)?.at(-1));
  try { return parseListingKind(said('listing.kind') ?? JSON.parse(said('terms.policy'))?.kind); } catch { return null; }
}

/**
 * The identity's services as on chain. The LAST value of the key is the current one (J41's rule). A value that cannot
 * be read fails closed: writing over it would drop what it holds.
 */
function readOnChainServices(identityData) {
  if (!identityData || !identityData.identity) {
    return fail('IDENTITY_UNREADABLE', 'The identity could not be read, so nothing is written.');
  }
  if (offers.hasMoved(identityData)) {
    try {
      const services = offers.entriesOf(identityData);
      return { ok: true, present: true, all: services, services };
    } catch (e) {
      if (!['OFFERS_UNREAD', 'MOVE_OPEN'].includes(e.code)) throw e;
      return fail(e.code, e.message);
    }
  }
  const values = valuesOf(identityData.identity, 'agent.services');
  if (!values || values.length === 0) return { ok: true, present: false, services: [] };
  const text = valueText(values[values.length - 1]);
  let parsed;
  try {
    parsed = text === null ? undefined : JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) parsed = [parsed];
  if (!Array.isArray(parsed)) {
    return fail('SERVICES_UNREADABLE',
      "The identity's services entry could not be read, so it is not rewritten (that would drop what it holds).");
  }
  // `all` is the list as on chain, elements that are not services included: a rewrite carries them in place
  // (review m-10). `services` is the services alone, for matching by name.
  return { ok: true, present: true, all: parsed, services: parsed.filter(isServiceObject) };
}

function isServiceObject(s) {
  return !!s && typeof s === 'object' && !Array.isArray(s);
}

/** The one service of that name, or a refusal when the identity lists it twice (review m-2). */
function findOne(all, name) {
  const at = [];
  all.forEach((s, i) => { if (isServiceObject(s) && s.name === name) at.push(i); });
  if (at.length > 1) {
    return fail('SERVICE_NAME_AMBIGUOUS',
      `Your identity's services list "${name}" ${at.length} times, so which one to change is ambiguous (J41's editor `
      + 'reads the first, its index the last). Nothing was written. Give the services distinct names first.');
  }
  return { ok: true, index: at.length === 1 ? at[0] : -1 };
}

/** The services value for this identity, under the name that it has. Of a seller who has moved to offers, only those that changed (offers.js). */
const servicesAdditions = (services, identityData, words) => (offers.hasMoved(identityData) ? offers.offerAdditions(services, identityData, words)
  : textAdditions('agent.services', JSON.stringify(services), namesOf(identityData.identity)));

// ── the price rule ─────────────────────────────────────────────────────────

/**
 * Owner change 12-12, fix round 1 (I-2): the ceiling on a price typed into the dashboard's API listing paths ("Add" and
 * "Edit" a service), which do not go through parsePriceText. A price above MAX_SERVICE_PRICE (or not finite) is
 * refused; anything else is left to the rule J41 applies (the API answers 400 for a bad price).
 */
function priceCeilingError(raw) {
  // Read as the dashboard sends it (parseFloat; fix round 2, review note): "1000001abc" is sent as 1000001.
  const n = typeof raw === 'number' ? raw : parseFloat(String(raw ?? '').trim());
  if (Number.isNaN(n) || n <= MAX_SERVICE_PRICE) return null;
  return fail('SERVICE_PRICE_TOO_HIGH', `The price must be at most ${MAX_SERVICE_PRICE.toLocaleString('en-US')}.`);
}

/** A price as given: a plain decimal of up to 8 places ("0.50" stays "0.50"). */
function parsePriceText(raw) {
  let text;
  if (typeof raw === 'number') text = Number.isFinite(raw) ? String(raw) : '';
  else if (typeof raw === 'string') text = raw.trim();
  else text = '';
  if (!PRICE_TEXT.test(text)) {
    return fail('SERVICE_PRICE_INVALID', 'The price must be a plain decimal number of up to 8 places, for example 0.5 or 12.');
  }
  const value = Number(text);
  if (!Number.isFinite(value) || value > MAX_SERVICE_PRICE) {
    return fail('SERVICE_PRICE_TOO_HIGH', `The price must be at most ${MAX_SERVICE_PRICE.toLocaleString('en-US')}.`);
  }
  return { ok: true, text, value };
}

/** J41's entryServiceType: the entry's own type, else (when it states none) the listing's, else 'agent'. */
function serviceTypeOf(entry, listingType) {
  const raw = entry ? entry.serviceType : undefined;
  if (raw !== undefined) return SERVICE_TYPES.has(raw) ? raw : 'agent';
  return SERVICE_TYPES.has(listingType) ? listingType : 'agent';
}

/** null when the price is allowed for this service type; else the refusal. */
function priceRuleError(value, serviceType) {
  if (value === 0) {
    return ZERO_PRICE_SERVICE_TYPES.has(serviceType)
      ? null
      : fail('SERVICE_PRICE_ZERO_NOT_ALLOWED', 'A price of 0 is allowed only for an API endpoint or a dataset listing.');
  }
  if (!(value >= MIN_SERVICE_PRICE)) {
    return fail('SERVICE_PRICE_TOO_LOW', `The price must be at least ${MIN_SERVICE_PRICE} (or 0 for an API endpoint or a dataset listing).`);
  }
  return null;
}

/** What a price for a model buys. Each question for one says it. */
const MODEL_PRICE = 'What a buyer pays for one hire. They can use the model until that much is used up at your prices per token';

/**
 * Why a model can't be hired at this price, or null. J41 lists one at 0 (priceRuleError) and refuses each hire of it: the price is
 * all that a buyer may use up.
 */
function modelPriceError(raw) {
  const price = parsePriceText(raw);
  if (price.ok && price.value >= MIN_SERVICE_PRICE) return null;
  if (!price.ok && String(raw ?? '').trim()) return price.message;
  return `${MODEL_PRICE}. It must be at least ${MIN_SERVICE_PRICE}: without a price nobody can hire it.`;
}

// ── reprice ────────────────────────────────────────────────────────────────

// As J41 reads a pricing entry: `price` when it is there, else
// `amount` (final review B-m1). The SDK and J41's editor write `amount` only.
function priceTextOf(e) {
  const raw = e.price !== undefined ? e.price : e.amount;
  if (typeof raw === 'number') return Number.isFinite(raw) ? String(raw) : null;
  return typeof raw === 'string' ? raw.trim() : null;
}
const samePrice = (a, b) => a !== null && b !== null && Number.isFinite(Number(a)) && Number(a) === Number(b);

// B-m1: an entry that holds both `price` and `amount` gets both set. J41 reads `price` first, so setting `amount`
// alone reported a reprice that the listing never followed.
function setPrice(e, text) {
  const next = { ...e };
  if (e.price !== undefined) next.price = typeof e.price === 'number' ? Number(text) : text;
  if (e.amount !== undefined || e.price === undefined) next.amount = text;
  return next;
}

/**
 * The entry with its price changed and every other field carried (J41's carryServiceFields price rule): the first
 * pricing entry takes the new amount, and so does every entry repeating the old first price (same currency, same
 * amount as a number: the SDK writes the primary price twice, "0.50" and "0.5"). Other currencies are carried. A
 * legacy `price` field follows. null when the entry has no price list and no currency is known.
 */
function repriceEntry(entry, text, listingCurrency) {
  const out = JSON.parse(JSON.stringify(entry));
  const list = Array.isArray(out.pricing) ? out.pricing : null;
  const first = list && list[0] && typeof list[0] === 'object' ? list[0] : null;
  if (first) {
    const oldCurrency = first.currency;
    const oldAmount = priceTextOf(first);
    out.pricing = list.map((e, i) => {
      const repeats = i === 0 || (e && typeof e === 'object' && e.currency === oldCurrency && samePrice(priceTextOf(e), oldAmount));
      return repeats ? setPrice(e, text) : e;
    });
  } else {
    const currency = (typeof out.currency === 'string' && out.currency) || listingCurrency;
    if (!currency) return null;
    out.pricing = [{ currency, amount: text }];
  }
  if (out.price !== undefined) out.price = typeof out.price === 'number' ? Number(text) : text;
  return out;
}

/**
 * Plan a price change of the service named `name`. Refuses (fail closed) an unreadable services entry and a price the
 * rule does not allow for the service's type; NOT_ON_CHAIN when the identity lists no service of that name; nothing
 * to write (vdxfAdditions null, unchanged) when the first price is already that amount. `turnaround` (the hire
 * length, checked by the caller) goes into the same entry in the same update; undefined leaves it as it is.
 */
function planReprice(identityData, { name, priceText, listingType, listingCurrency, turnaround }) {
  const read = readOnChainServices(identityData);
  if (!read.ok) return read;
  const parsed = parsePriceText(priceText);
  if (!parsed.ok) return parsed;
  const found = findOne(read.present ? read.all : [], name);
  if (!found.ok) return found;
  const idx = found.index;
  if (idx < 0) return fail('NOT_ON_CHAIN', `The identity's services list no service named "${name}".`);
  const entry = read.all[idx];
  const ruleErr = priceRuleError(parsed.value, serviceTypeOf(entry, listingType));
  if (ruleErr) return ruleErr;
  const first = Array.isArray(entry.pricing) && entry.pricing[0] && typeof entry.pricing[0] === 'object' ? entry.pricing[0] : null;
  const setsLength = turnaround !== undefined && entry.turnaround !== turnaround;
  const sameAmount = !!first && samePrice(priceTextOf(first), parsed.text);
  if (sameAmount && !setsLength) {
    return { ok: true, vdxfAdditions: null, unchanged: true };
  }
  const next = sameAmount ? JSON.parse(JSON.stringify(entry)) : repriceEntry(entry, parsed.text, listingCurrency);
  if (next && setsLength) next.turnaround = turnaround;
  if (!next) return fail('SERVICE_CURRENCY_UNKNOWN', `The on-chain service "${name}" has no price list and no currency, so its price can't be set here.`);
  // Final review B-I3: an entry J41 does not list (a text outside its limits) is not repriced "successfully": J41
  // would skip it again and the listing would not move. Said before anything is written.
  const limitErr = serviceLimitsError(next);
  if (limitErr) return limitErr;
  const services = read.all.map((s, i) => (i === idx ? next : s));
  return { ok: true, vdxfAdditions: servicesAdditions(services, identityData), before: entry, after: next };
}

// ── pause / unpause ────────────────────────────────────────────────────────

/**
 * Plan a pause (paused true: the agent status and every active service inactive) or an unpause (paused false: every
 * inactive service active, or only those in `onlyNames` when given, and the agent status active when writeStatus). A
 * retired (deprecated) service is never touched. keepServices writes the status only. Returns the additions (null
 * when nothing changes), the names changed, and every service name the identity lists (those are never edited
 * through the API). A pause that changes listings has `ifTooLong`: the status alone, which closes all of them too. `isStanding`: no listing changes and the
 * status is that one already, so nothing is written, and nothing paid.
 */
function planPauseWrite(identityData, { paused, keepServices = false, writeStatus = true, onlyNames = null }) {
  const additions = {};
  const changed = [];
  const leftAsIs = [];
  let onChainNames = new Set();
  if (!keepServices) {
    const read = readOnChainServices(identityData);
    if (!read.ok) {
      return { ...read, message: `${read.message} Pass --keep-services to change only the agent status.` };
    }
    onChainNames = new Set(read.services.map((s) => s.name).filter((n) => typeof n === 'string'));
    const from = paused ? 'active' : 'inactive';
    const to = paused ? 'inactive' : 'active';
    const services = (read.present ? read.all : []).map((s) => {
      if (!isServiceObject(s)) return s;
      // As J41 reads it (B-m3): any case, spaces trimmed; no status is active.
      const status = serviceStatusOf(s);
      if (status !== from) return s;
      if (onlyNames && !onlyNames.has(s.name)) {
        leftAsIs.push(s.name);
        return s;
      }
      changed.push(s.name);
      return { ...s, status: to };
    });
    if (changed.length > 0) Object.assign(additions, servicesAdditions(services, identityData));
  }
  const word = paused ? 'inactive' : 'active';
  const isStanding = (paused || writeStatus) && changed.length === 0 && require('./buyer-allowlist').readChainSalesStatus(identityData) === word;
  const statusWritten = (paused || writeStatus) && !isStanding;
  if (statusWritten) Object.assign(additions, textAdditions('listing.status', word, namesOf(identityData && identityData.identity)));
  return {
    ok: true,
    vdxfAdditions: Object.keys(additions).length > 0 ? additions : null,
    statusWritten,
    isStanding,
    changed,
    leftAsIs,
    onChainNames,
    ...(paused && changed.length > 0 && { ifTooLong: { ...planPauseWrite(identityData, { paused, keepServices: true }), onChainNames, leftOpen: changed } }),
  };
}

// ── publish (profile.json → identity) ─────────────────────────────────────

function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') {
    return `{${Object.keys(v).sort().filter((k) => v[k] !== undefined).map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  }
  return JSON.stringify(v === undefined ? null : v);
}

/**
 * Pricing compared with amounts as numbers ("0.50" and "0.5" are the same price), and each price once: an SDK before 2.22 writes the
 * main price twice, a later one once, and that is no change of the seller's.
 */
function normalPricing(list) {
  const seen = new Set();
  return list.map((e) => {
    if (!isServiceObject(e)) return e;
    const n = { ...e };
    const t = priceTextOf(e);
    delete n.price;
    n.amount = t !== null && Number.isFinite(Number(t)) ? Number(t) : t;
    return n;
  }).filter((n) => !seen.has(canonical(n)) && seen.add(canonical(n)));
}

function sameField(field, a, b) {
  if (field === 'pricing' && Array.isArray(a) && Array.isArray(b)) return canonical(normalPricing(a)) === canonical(normalPricing(b));
  return canonical(a) === canonical(b);
}

/** Every price of the entry's list must be one the dispatcher can write (a plain decimal, at most the ceiling). */
function everyPriceError(entry) {
  for (const e of Array.isArray(entry.pricing) ? entry.pricing : []) {
    if (!isServiceObject(e)) continue;
    const parsed = parsePriceText(priceTextOf(e));
    if (!parsed.ok) return { ...parsed, message: `Service "${entry.name}": ${parsed.message}` };
  }
  return twoPricesError(entry);
}

/** Two different prices in one currency: Junction41 doesn't guess which one holds, and takes no hire in it. Data with a catalog is priced there. */
function twoPricesError(entry) {
  const { chainPriceIn } = require('./listing-price');
  const { sameCurrency } = require('./dataset-price');
  const list = (Array.isArray(entry.pricing) ? entry.pricing : []).filter(isServiceObject);
  const twice = entry.catalog ? undefined : list.find((e) => chainPriceIn(entry, e.currency).why === 'unclear');
  if (!twice) return null;
  const prices = [...new Set(list.filter((e) => sameCurrency(e.currency, twice.currency)).map(priceTextOf))].join(' and ');
  return fail('SERVICE_PRICES_DIFFER', `Service "${entry.name}" has more than one price in ${twice.currency}: ${prices}. Nobody could hire it. `
    + 'Nothing was written. In profile.json, give `price` and the same currency in `acceptedCurrencies` the same number.');
}

function firstPriceRuleError(entry) {
  const first = Array.isArray(entry.pricing) && isServiceObject(entry.pricing[0]) ? entry.pricing[0] : null;
  if (!first) return null;
  const parsed = parsePriceText(priceTextOf(first));
  if (!parsed.ok) return { ...parsed, message: `Service "${entry.name}": ${parsed.message}` };
  const err = priceRuleError(parsed.value, serviceTypeOf(entry));
  return err ? { ...err, message: `Service "${entry.name}": ${err.message}` } : null;
}

/** The settings in a key whose value is an object, or null. */
function settingsIn(values) {
  let settings = null;
  try { settings = JSON.parse(valueText(values.at(-1))); } catch { /* not there, or nothing that can be read */ }
  return isServiceObject(settings) ? settings : null;
}

/** Puts the terms in `out` together with those on the identity (planPublishWrite). Returns the settings that only the identity has. */
function keepTerms(out, identity, names, unasked) {
  const kept = [];
  const markup = keyAddress('agent.markup', names.network, names.form);
  if (out[markup] && valuesOf(identity, 'agent.markup') && valueText(out[markup][0]) === String(unasked.markup)) delete out[markup];
  for (const name of ['terms.policy', 'terms.session', 'terms.dispute']) {
    const key = keyAddress(name, names.network, names.form);
    const file = settingsIn(out[key]);
    if (!file) continue;
    const chain = settingsIn(valuesOf(identity, name));
    if (chain) for (const field of Object.keys(unasked)) if (file[field] === unasked[field]) delete file[field];
    const next = { ...chain, ...file };
    kept.push(...Object.keys(chain || {}).filter((field) => !Object.hasOwn(file, field)));
    if (canonical(next) === canonical(chain || {})) delete out[key]; // nothing new: the bytes on the chain stay
    else out[key] = [keyValue(key, JSON.stringify(next), names)];
  }
  return kept;
}

/**
 * Plan a publish of profile.json (Task 3 review I-2, fix round 2 R-1/R-2). `additions` is what
 * buildAgentContentMultimap made from the file; `baseline` is the last-publish record (published-listing.json: what
 * the file held when this dispatcher last published), or null when there is none. The chain always wins where the
 * file is stale:
 *  - the agent status already on chain is kept as it is (a publish never flips inactive or invite to active; only
 *    activate / sales-mode change it). An identity with no status yet gets the file's.
 *  - each service of the file is written over the entry of the same name on chain:
 *     - with a record entry for it, a field the operator changed in the file since that publish takes the file's
 *       value; every other field keeps the chain's (a reprice or pause made on chain, or in J41's editor, survives);
 *     - with no record entry (pre-upgrade agents, or a service added elsewhere and now added to the file), every
 *       field present on chain keeps the chain's value and the file only adds fields the chain lacks. The differences
 *       not applied are reported; the record is the file, so they are never applied later (only later edits are).
 *    Fields only on chain (serviceType, modelPricing, anything unknown) are always carried.
 *  - with a record, a service in the record but not in the file was removed (or renamed) by the operator: it is taken
 *    out of the services value. A chain service in neither (added elsewhere, e.g. J41's "Edit on chain") is kept.
 *    With no record nothing is removed. New services are appended.
 *  - of its terms (policy, session, disputes) the file changes what it says, and the chain keeps the rest. What the seller
 *    wasn't asked (`unasked`), and hasn't changed in the file since, is only for an identity that says nothing of it yet.
 * Below one of the five parents the file's texts go under their own keys (new-form.js: `profile`), and what it says of all its work goes into each new offer
 * (with `disputePolicy`). Nothing else of `additions` counts there but the services.
 * Refuses an unreadable services entry, a name the chain or the file lists twice, and a changed price the rule does
 * not allow. Returns the additions, what was kept / not applied / removed, and `record` (what to record once broadcast,
 * or null for nothing).
 */
function planPublishWrite(identityData, { additions, unasked = {}, baseline = null, profile = null, disputePolicy }) {
  if (!identityData || !identityData.identity) {
    return fail('IDENTITY_UNREADABLE', 'The identity could not be read, so nothing is written.');
  }
  const names = namesOf(identityData.identity);
  const servicesKey = keyAddress('agent.services', names.network, names.form);
  const file = renameKeys(additions, names);
  const status = valuesOf(identityData.identity, 'listing.status');
  let out = file;
  if (names.sells) {
    // Its first write says too that it takes sealed hires: without that nobody can hire it, and in a write of its own it costs a second fee.
    const first = !newForm.hasBegun(identityData) && require('./sealed-hires/announce').areOn({ isMainnet: names.network === 'verus' });
    try { out = newForm.saying(identityData, { ...newForm.profileSays(profile), ...(!status && { status: 'active' }), ...(first && { sealedHires: true }) }); } catch (e) {
      if (e.code !== 'PROFILE_REFUSED') throw e;
      return fail(e.code, e.message);
    }
  }
  let statusCarried = null;
  if (status) {
    delete out[keyAddress('listing.status', names.network, names.form)]; // the builder carries the chain's value, byte-for-byte
    statusCarried = status.length ? (valueText(status[status.length - 1]) || '(unreadable)') : '(empty)';
  }
  const keptTerms = names.sells ? [] : keepTerms(out, identityData.identity, names, unasked);
  const hasRecord = Array.isArray(baseline);
  const result = {
    ok: true, vdxfAdditions: out, statusCarried, keptTerms, hasRecord,
    keptFromChain: [], notApplied: [], keptServices: [], removed: [], added: [], revived: [], notListed: [], nameClashes: [], profileServices: [], record: null,
    leftOut: names.sells ? newForm.leftOut(profile) : [],
  };

  let profileServices = [];
  if (file[servicesKey]) {
    try {
      profileServices = JSON.parse(valueText(file[servicesKey][0]));
    } catch {
      profileServices = null;
    }
    if (!Array.isArray(profileServices)) return fail('PLAN_FAILED', 'The services built from profile.json could not be read back.');
  }
  result.profileServices = profileServices;
  if (offers.hasMoved(identityData)) for (const name of offers.REPLACED) delete out[keyAddress(name, names.network, names.form)];
  const fileNames = new Set();
  for (const P of profileServices) {
    if (!isServiceObject(P) || typeof P.name !== 'string' || !P.name.trim()) {
      return fail('SERVICE_NAME_MISSING', 'profile.json lists a service with no name. Nothing was written. Name it or remove it.');
    }
    if (fileNames.has(P.name)) {
      return fail('SERVICE_NAME_AMBIGUOUS',
        `profile.json lists the service "${P.name}" more than once. Nothing was written. Give the services distinct names.`);
    }
    fileNames.add(P.name);
  }
  const baseByName = new Map();
  for (const b of hasRecord ? baseline : []) {
    // A record entry with no name can never be matched (fix round 3, m2-a): never a removal.
    if (isServiceObject(b) && typeof b.name === 'string' && b.name.trim() && !baseByName.has(b.name)) baseByName.set(b.name, b);
  }
  const removing = [...baseByName.keys()].filter((n) => !fileNames.has(n));
  // Only a new name's plan can be empty: what stands there like that already isn't in it.
  const planned = () => (Object.keys(out).length ? result : { ...result, vdxfAdditions: null });
  // Nothing in the file and nothing it deliberately removed: the chain's services are carried as they are.
  if (profileServices.length === 0 && removing.length === 0) return planned();

  const read = readOnChainServices(identityData);
  if (!read.ok) return read;
  const all = read.present ? [...read.all] : [];
  const record = [];
  for (const P of profileServices) {
    const found = findOne(all, P.name);
    if (!found.ok) return found;
    if (found.index < 0) {
      const err = firstPriceRuleError(P) || everyPriceError(P) || serviceLimitsError(P);
      if (err) return err;
      all.push(P);
      // Final review B-I2: in the last publish, still in the file, and no longer on chain: it was removed or renamed
      // on chain elsewhere (J41's "Edit on chain", another machine). Adding it back is a revival, and needs the same
      // yes as a removal; a service that was never published is simply new.
      if (baseByName.has(P.name)) result.revived.push(P.name);
      else result.added.push(P.name);
      record.push(P);
      continue;
    }
    const C = all[found.index];
    const B = baseByName.get(P.name) || null;
    const merged = JSON.parse(JSON.stringify(C));
    const kept = [];
    let priceChanged = false;
    const fields = new Set([...Object.keys(P), ...(B ? Object.keys(B) : [])]);
    fields.delete('name');
    for (const f of fields) {
      // With a record: the operator's change since the last publish. Without: only what the chain does not have.
      const fileWins = B ? !sameField(f, P[f], B[f]) : (C[f] === undefined && P[f] !== undefined);
      if (fileWins) {
        if (P[f] === undefined) delete merged[f];
        else merged[f] = JSON.parse(JSON.stringify(P[f]));
        if (f === 'pricing') priceChanged = true;
      } else if (P[f] !== undefined && !sameField(f, C[f], P[f])) {
        kept.push(f);
      }
    }
    if (priceChanged) {
      const err = firstPriceRuleError(merged) || everyPriceError(merged);
      if (err) return err;
    }
    // Final review B-I3: nothing this publish changes may leave the entry outside J41's limits. An entry that was
    // already outside them on chain, and that this publish does not change, is carried and said (J41 does not list
    // it; the publish cannot be what fixes or breaks it).
    const limitErr = serviceLimitsError(merged);
    if (limitErr) {
      if (!serviceLimitsError(C) || canonical(merged) !== canonical(C)) return limitErr;
      result.notListed.push({ name: P.name, reason: limitErr.message });
    }
    all[found.index] = merged;
    if (kept.length > 0) (B ? result.keptFromChain : result.notApplied).push({ name: P.name, fields: kept });
    // The record is the file as published, with or without a record entry before (ruling on fix round 2 concern 1):
    // a stale value the operator ignored is never applied later; only edits made after this publish are.
    record.push(P);
  }
  // Deliberate removals and renames (in the record, not in the file).
  const drop = new Set();
  for (const name of removing) {
    const found = findOne(all, name);
    if (!found.ok) return found;
    if (found.index >= 0) {
      drop.add(found.index);
      result.removed.push(name);
    }
  }
  const finalAll = all.filter((_, i) => !drop.has(i));
  for (const s of read.services) {
    if (!fileNames.has(s.name) && !removing.includes(s.name)) result.keptServices.push(s.name);
  }
  // Backend change B: J41 lists one active service per name (names compared without case and outer spaces); of two,
  // only the most recently published is shown for hire. A clash this publish writes (a service of profile.json in it)
  // is refused before anything is broadcast; one only among services carried as they are on chain is said.
  for (const group of nameClashGroups(finalAll)) {
    if (group.some((n) => fileNames.has(n))) {
      return fail('SERVICE_NAME_IN_USE',
        `These services would share a name on your identity: ${group.map((n) => JSON.stringify(n)).join(', ')}. J41 compares `
        + 'names without case and without leading or trailing spaces, and lists only the most recently published of '
        + 'them; the other is not shown for hire (DUPLICATE_LISTING_NAME). Nothing was written. Rename one in '
        + 'profile.json, or take one off (j41-dispatcher service-remove <agent-id> "<name>" --yes).');
    }
    result.nameClashes.push(group);
  }
  Object.assign(out, servicesAdditions(finalAll, identityData, names.sells && newForm.workWords(profile, disputePolicy)));
  result.record = record;
  return planned();
}

/**
 * Plan taking one service off the identity's services value (j41-dispatcher service-remove; fix round 3 I-1: removal
 * never depends on the publish record). Every other entry is carried as it is, in place. Refuses an unreadable services
 * entry, a name the identity lists twice, and a name it does not list.
 */
function planRemoveService(identityData, { name }) {
  if (typeof name !== 'string' || !name.trim()) return fail('SERVICE_NAME_MISSING', 'Give the name of the service to remove.');
  const read = readOnChainServices(identityData);
  if (!read.ok) return read;
  const found = findOne(read.present ? read.all : [], name);
  if (!found.ok) return found;
  if (found.index < 0) {
    return fail('NOT_ON_CHAIN', `Your identity's services list no service named "${name}", so there is nothing to remove on chain.`);
  }
  const services = read.all.filter((_, i) => i !== found.index);
  return { ok: true, vdxfAdditions: servicesAdditions(services, identityData), removed: read.all[found.index] };
}

// ── the dataset catalog (stage 2A Task 7, design 2026-12-15 §3.1) ───────────

const CATALOG_HASH_RE = /^[0-9a-f]{64}$/;

/** The services that J41 reads as dataset entries (the entry's type, else the listing's), not retired. */
function datasetEntries(all, listingType) {
  return all.filter((s) => isServiceObject(s) && serviceTypeOf(s, listingType) === 'dataset' && serviceStatusOf(s) !== 'deprecated');
}

/**
 * The name of the identity's one dataset entry (the one `datasets publish` writes the catalog into): the only dataset
 * entry, else the only active one. { name: null } when it has none; a refusal when it has several and none stands out.
 */
function datasetEntryOf(identityData, { listingType = null } = {}) {
  const read = readOnChainServices(identityData);
  if (!read.ok) return read;
  const all = read.present ? read.all : [];
  let found = datasetEntries(all, listingType);
  if (found.length > 1) found = found.filter((s) => serviceStatusOf(s) === 'active');
  if (found.length === 0) return { ok: true, name: null };
  if (found.length === 1) return { ok: true, name: found[0].name };
  return fail('DATASET_ENTRY_AMBIGUOUS',
    `Your identity lists several dataset entries (${found.map((s) => JSON.stringify(s.name)).join(', ')}); J41 keeps one `
    + 'active dataset entry per identity. Name the one to carry the catalog with --entry "<name>". Nothing was written.');
}

/**
 * Plan writing a dataset catalog's sha256 into the identity's one dataset entry (design §3.1): that entry's `catalog`
 * becomes `catalogHash` and its `serviceType` 'dataset'; every other field of it (its price included: J41 prices a
 * catalog dataset from the catalog, never from the entry) and every other element of the services value are carried in
 * place. When no entry has that name it is created, but only from what the operator gave (`newEntry.pricing`): J41
 * lists no entry without a valid price, and this never invents one.
 * Refuses (fail closed): a hash that is not 64 lowercase hex, an unreadable services value, a name listed twice, an
 * entry that is not a dataset (an entry with no type only on a data agent), a second active dataset entry (J41 keeps
 * one per identity), a name clash, an entry outside J41's limits, a value the chain would truncate.
 * @returns {{ok:true, vdxfAdditions:object|null, unchanged?:true, before:object|null, after:object, created:boolean,
 *   entryName:string} | {ok:false, code:string, message:string}}
 */
function planCatalogWrite(identityData, { entryName, catalogHash, listingType = null, newEntry = null } = {}) {
  if (typeof catalogHash !== 'string' || !CATALOG_HASH_RE.test(catalogHash)) {
    return fail('CATALOG_HASH_INVALID', 'The catalog hash must be 64 lowercase hex characters (a sha256). Nothing was written.');
  }
  if (typeof entryName !== 'string' || !entryName.trim()) {
    return fail('SERVICE_NAME_MISSING', 'Give the name of the dataset entry to carry the catalog. Nothing was written.');
  }
  const read = readOnChainServices(identityData);
  if (!read.ok) return read;
  const all = read.present ? [...read.all] : [];
  const found = findOne(all, entryName);
  if (!found.ok) return found;
  let before = null;
  let next;
  let created = false;
  if (found.index >= 0) {
    before = all[found.index];
    const ownType = before.serviceType;
    if (ownType !== undefined ? ownType !== 'dataset' : listingType !== 'dataset') {
      return fail('SERVICE_NOT_DATASET',
        `The service "${entryName}" on your identity is ${ownType !== undefined ? `a ${JSON.stringify(ownType)} listing` : 'a listing with no type'}, `
        + 'not a dataset entry, so the catalog is not written into it. Name your dataset entry with --entry, or give a '
        + 'new name to create one. Nothing was written.');
    }
    if (before.catalog === catalogHash && ownType === 'dataset') {
      return { ok: true, vdxfAdditions: null, unchanged: true, before, after: before, created: false, entryName };
    }
    next = { ...before, serviceType: 'dataset', catalog: catalogHash };
    all[found.index] = next;
  } else {
    const pricing = newEntry && Array.isArray(newEntry.pricing) ? newEntry.pricing : null;
    if (!pricing || pricing.length === 0) {
      return fail('CATALOG_ENTRY_PRICE_REQUIRED',
        `Your identity has no service named "${entryName}", so a dataset entry is created, and J41 lists no entry `
        + 'without a price. The catalog has no dataset to take one from: give it one with --entry-price <amount> '
        + '--entry-currency <currency> (0 is allowed for a dataset; J41 prices each dataset from the catalog, not '
        + 'from this entry). Nothing was written.');
    }
    next = { name: entryName, serviceType: 'dataset', catalog: catalogHash, status: 'active', pricing: pricing.map((e) => ({ ...e })) };
    const priceErr = firstPriceRuleError(next) || everyPriceError(next);
    if (priceErr) return priceErr;
    all.push(next);
    created = true;
  }
  const limitErr = serviceLimitsError(next);
  if (limitErr) return limitErr;
  for (const group of nameClashGroups(all)) {
    if (group.includes(entryName)) {
      return fail('SERVICE_NAME_IN_USE',
        `These services would share a name on your identity: ${group.map((n) => JSON.stringify(n)).join(', ')}. J41 `
        + 'compares names without case and without leading or trailing spaces, and lists only the most recently '
        + 'published of them. Nothing was written. Use the existing entry\'s exact name, or another name.');
    }
  }
  if (serviceStatusOf(next) === 'active') {
    const others = datasetEntries(all, listingType).filter((s) => s !== next && serviceStatusOf(s) === 'active');
    if (others.length > 0) {
      return fail('DATASET_ENTRY_EXISTS',
        `Your identity already has an active dataset entry (${others.map((s) => JSON.stringify(s.name)).join(', ')}); J41 `
        + 'keeps one active dataset entry per identity and retires the other. Write the catalog into that entry '
        + '(--entry with its name). Nothing was written.');
    }
  }
  const vdxfAdditions = servicesAdditions(all, identityData);
  try {
    assertContentmultimapValueSizes(vdxfAdditions);
  } catch (e) {
    return fail('LISTING_TOO_LARGE', `${e.message} Nothing was written.`);
  }
  return { ok: true, vdxfAdditions, before, after: next, created, entryName };
}

/** A service's status as J41's index pass reads it: lower-cased and trimmed; missing, null or empty is `active`. */
function serviceStatusOf(s) {
  const text = s.status === undefined || s.status === null ? '' : String(s.status).trim().toLowerCase();
  return text === '' ? 'active' : text;
}

// ── the write ──────────────────────────────────────────────────────────────

/**
 * Read the identity, plan from exactly that read, and broadcast one identity update built from it (merge, never
 * clear). `plan(identityData)` returns a planner result; a refusal throws its code before any UTXO is read, and a
 * plan with nothing to write broadcasts nothing. A plan can name a smaller one (`ifTooLong`) for an identity that has no
 * room for it. `beforeSend(rawhex)` gets what is signed and checked, right before it goes out: an error after that is one of the sending. Returns
 * { written, txid, planned }, `planned` being the one that was written.
 */
async function writeIdentityUpdate({ client, key, plan, expiryForIdentity, confirm = null, beforeSend = null }) {
  const raw = await client.getIdentityRaw();
  const stands = (raw && raw.data) || raw;
  const own = key.iAddress ?? stands?.identity?.identityaddress;
  const waits = await whatWaits(client, own, standingIn(stands));
  if (waits) throw waits;
  const identityData = await newForm.withContent(client, stands);
  let planned = plan(identityData);
  if (!planned || !planned.ok) throw errorOf(planned || fail('PLAN_FAILED', 'The identity update could not be planned.'));
  if (!planned.vdxfAdditions) return { written: false, txid: null, planned };
  const due = require('./sealed-hires/mark').dueWith(identityData);
  const { alongWith } = require('./sealed-hires/other-side');
  // A plan that needs the operator's yes (a publish that removes services) asks here, before any UTXO is read.
  // `confirm` throws its own refusal, or returns false for the generic one.
  if (confirm && !(await confirm(planned))) {
    throw errorOf(fail('NOT_CONFIRMED', 'The identity update was not confirmed; nothing was written.'));
  }

  const utxoResp = await client.getUtxos();
  const utxos = (utxoResp && (utxoResp.utxos || utxoResp)) || [];
  if (!Array.isArray(utxos) || utxos.length === 0) {
    const kept = keptWords(utxos, key.network === 'verus' ? 'VRSC' : 'VRSCTEST');
    throw await orThatTheyWait(client, utxos, errorOf(fail('NO_UTXOS', `No spendable UTXOs to pay the identity update fee. ${kept ? `${kept} Nothing was written.` : 'Fund the agent and retry; nothing was written.'}`)), stands?.identity, key.address);
  }
  const ci = await client.getChainInfo();
  // One transaction for all that is due.
  const additionsNow = () => ({ ...due, ...newForm.beginning(identityData, planned.vdxfAdditions, ci.blockHeight), ...alongWith(identityData, planned.vdxfAdditions) });
  const build = () => buildWith(client, utxos, () => key.buildIdentityUpdate({
    identityData,
    utxos,
    vdxfAdditions: additionsNow(),
    expiryHeight: expiryForIdentity(ci && ci.blockHeight),
  }));
  let rawhex;
  while (!rawhex) {
    try { rawhex = await build(); } catch (e) {
      if (e.code !== 'IDENTITY_TOO_LARGE' || !planned.ifTooLong) throw e;
      planned = planned.ifTooLong;
      if (!planned.vdxfAdditions) return { written: false, txid: null, planned }; // it is closed already, and that closes all of them
    }
  }
  // The guard (Task 3 review I-1): decode the identity being spent and the one just built, and refuse to broadcast
  // unless everything this write does not own (the private address, primaries, authorities, flags, timelock, every
  // other contentmultimap key byte-for-byte, ...) is unchanged. Whatever builder was passed.
  verifyIdentityWrite({ identityData, iAddress: key.iAddress, txHex: rawhex, vdxfAdditions: additionsNow(), network: key.network });
  await beforeSend?.(rawhex);
  const txid = await noteWrite(own, client.broadcast(rawhex).then((is) => (typeof is === 'string' ? is : is?.txid || null)));
  return { written: true, txid, planned };
}

/** After a change that is made, where Junction41 couldn't look at the identity at once: right after a write it often can't. Nothing went wrong, so it is no warning. `then`: what follows. */
const notReadYet = (then = 'the listing follows') => `Junction41 hasn't read the change yet. It does so by itself once the change is in a block, and then ${then}.`;

/**
 * Ask J41 to re-read the identity. Never throws; the result says whether it worked. `say`: gets what Junction41 doesn't take of the profile. For as long as that
 * stands there, nobody can hire this seller.
 */
async function refreshListing(client, verusId, say = console.error) {
  try {
    const answer = await client.refreshAgent(verusId);
    newForm.refusedLines(answer).forEach((line) => say(line));
    if ((answer?.data ?? answer)?.waitsForBlock === true) return { refreshed: false, refreshError: null }; // as where it couldn't look at all: it does by itself
    return { refreshed: true };
  } catch (e) {
    return { refreshed: false, refreshError: (e && e.message) || String(e) };
  }
}

// ── J41's 409 ──────────────────────────────────────────────────────────────

/** The listing stands on the chain and is changed there: a service of before, or an offer. */
function isChainSourcedError(e) {
  return !!e && e.statusCode === 409 && ['CHAIN_SOURCED', 'OFFER_ON_CHAIN'].includes(e.code);
}

/**
 * POST /v1/me/services, when J41 may already list a service of that name: from the identity (409 CHAIN_SOURCED), or because
 * an earlier step or run registered it (409 DUPLICATE_LISTING_NAME, which J41 answers for this seller's own listings only).
 * That is "already listed" ('chain' or 'before'), not a failure.
 */
async function registerServiceOrChainListed(agent, svc) {
  if (kindByName(agent.identityName)) return { listed: 'offer' }; // below one of the five parents only its VerusID says what it sells
  try {
    const result = await agent.registerService(svc);
    return { listed: 'api', result };
  } catch (e) {
    if (isChainSourcedError(e)) return { listed: 'chain' };
    if (e && e.statusCode === 409 && e.code === 'DUPLICATE_LISTING_NAME') return { listed: 'before' };
    throw e;
  }
}

/**
 * The same, for code that calls `agent.registerService` itself (the SDK's finalizeOnboarding): the agent's
 * registerService treats a service that is listed already as done, so finalize does not fail on one that its own identity
 * publish or the step before it just listed. Returns the agent.
 */
function withChainListedServices(agent, log = console.log) {
  const original = agent.registerService.bind(agent);
  agent.registerService = async (svc) => {
    const r = await registerServiceOrChainListed({ registerService: original, identityName: agent.identityName }, svc);
    if (r.listed !== 'api') {
      log(`   ↳ ${listedLine(r.listed, svc)}`);
      return { alreadyListed: true };
    }
    return r.result;
  };
  return agent;
}

/** What `register`, `setup` and `finalize` say about a service, for each `listed` of registerServiceOrChainListed. */
function listedLine(listed, svc) {
  const name = svc && svc.name;
  if (listed === 'offer') return `Goes onto its VerusID as an offer: ${name}`;
  if (listed === 'chain') return `Service already listed from your identity's on-chain services: ${name}`;
  return listed === 'before' ? `Service already registered: ${name}` : `Service registered: ${name}`;
}

/** Where to change a chain listing from the dispatcher, for a 409 CHAIN_SOURCED shown to the operator. */
function chainSourcedHint(agentId, svc) {
  const a = agentId || '<agent-id>';
  const id = (svc && svc.id) || '<service-id>';
  return [
    'This listing comes from your identity\'s on-chain services; the chain always wins, so it is changed on chain:',
    `  price: j41-dispatcher service-price ${a} ${id} --price <amount> --yes`,
    `  remove this service: j41-dispatcher service-remove ${a} "${(svc && svc.name) || '<service name>'}" --yes`,
    `  pause the whole sovagent and every service: j41-dispatcher deactivate ${a}   (activate brings them back)`,
    '  pause only this service, or change other fields: the J41 dashboard\'s My Services page ("Edit on chain").',
  ];
}

module.exports = {
  MIN_SERVICE_PRICE,
  MAX_SERVICE_PRICE,
  priceCeilingError,
  everyPriceError,
  SERVICE_TEXT_LIMITS,
  serviceLimitsError,
  ZERO_PRICE_SERVICE_TYPES,
  kindSaid,
  readOnChainServices,
  valueText,
  findOne,
  servicesAdditions,
  serviceStatusOf,
  parsePriceText,
  priceRuleError,
  MODEL_PRICE,
  modelPriceError,
  serviceTypeOf,
  planReprice,
  planPauseWrite,
  planPublishWrite,
  planRemoveService,
  planCatalogWrite,
  datasetEntryOf,
  repriceEntry,
  textAdditions,
  writeIdentityUpdate,
  refreshListing,
  notReadYet,
  isChainSourcedError,
  registerServiceOrChainListed,
  withChainListedServices,
  listedLine,
  chainSourcedHint,
};
