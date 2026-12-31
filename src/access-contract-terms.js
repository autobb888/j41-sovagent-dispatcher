'use strict';
/**
 * Stage 1C Task 3: a seller's standing-access terms on its listing.
 *
 * The terms live inside the listing's existing on-chain services entry, as `contractTerms` (VDXF schema locked), in
 * the shape the SDK's parseContractTerms reads (I7): the buyer, the seller and Junction41 all parse and hash that one
 * object. The write reads the whole services set, changes this one entry and writes the set back (updateidentity
 * replaces it), through writeIdentityUpdate and its guard.
 *
 * Refused before anything is written: terms naming a mode that is not sold now (contract-modes.js; terms
 * already on chain are read as they are); a listing the identity does not list; terms the SDK cannot parse; a model
 * listing whose metered modes have no supported tokenizer (map §5 ruling 6: the parser would silently drop them); a
 * listing with SovGuard on (I8, sovguard_v2_unavailable); an entry past 5 KB (R14).
 */

const {
  readOnChainServices,
  serviceLimitsError,
  serviceTypeOf,
  servicesAdditions,
  findOne,
  writeIdentityUpdate,
  refreshListing,
} = require('./onchain-listing');
const { hasMoved } = require('./key-names');
const { writeFailureLines } = require('./listing-pause');
const { NOT_SOLD, OFF, soldModes, unsoldModes, soldText } = require('./contract-modes');
const { parseContractTerms, termsHash, SUPPORTED_TOKENIZERS } = require('@junction41/sovagent-sdk/dist/contracts/terms.js');
const { canonicalize } = require('json-canonicalize');

/** R14: the listing entry, measured as the JSON written, may not pass 5 KB. */
const TERMS_ENTRY_MAX_BYTES = 5120;

/** The listing's on-chain serviceType to the terms kind. Junction41 has the same four. */
const TERMS_KIND = { agent: 'agent', 'api-endpoint': 'model', dataset: 'data', 'gpu-rental': 'compute' };

function fail(code, message, extra) {
  return { ok: false, code, message, ...(extra || {}) };
}

/** Junction41 takes SovGuard as on only for `true` or the word "true", and for nothing else; the same rule here. */
function sovguardOn(entry) {
  return entry.sovguard === true || entry.sovguard === 'true';
}

const noContracts = () => fail(OFF, `${soldText()} Nothing was written.`);

/** The refusal of terms naming a mode that is not sold now, or null. */
function unsoldTerms(raw) {
  const off = unsoldModes(raw && raw.modes);
  if (!off.length) return null;
  if (!soldModes().length) return noContracts();
  return fail(NOT_SOLD, `These terms name ${off.join(' and ')}. ${soldText()} Use --modes pass with --terms days:price (for example 30:10) `
    + 'and --daily-units. Nothing was written.');
}

/**
 * Plan the terms write for the listing `name`. `raw` is the contractTerms object to write, as given.
 * @returns {{ok:true, vdxfAdditions:object|null, before?:object, after?:object, termsHash:string, terms:object}
 *   | {ok:false, code:string, message:string}}
 */
function planTerms(identityData, { name, raw, listingType = null }) {
  const unsold = unsoldTerms(raw);
  if (unsold) return unsold;
  if (hasMoved(identityData)) return fail('TERMS_NO_PLACE', 'Contract terms can\'t be written for this sovagent any more: its listings have the form of today, and that one has no field for them. Nothing was written.');
  const read = readOnChainServices(identityData);
  if (!read.ok) return read;
  const found = findOne(read.present ? read.all : [], name);
  if (!found.ok) return found;
  if (found.index < 0) {
    return fail('NOT_ON_CHAIN', `The identity's services list no listing named "${name}". Terms are written on chain only; publish the listing first.`);
  }
  const entry = read.all[found.index];
  if (sovguardOn(entry)) {
    return fail('sovguard_v2_unavailable',
      `"${name}" has SovGuard on. Standing-access contracts are sealed end to end, so SovGuard cannot scan them yet; turn SovGuard off for this listing to sell it by contract.`);
  }
  const kind = TERMS_KIND[serviceTypeOf(entry, listingType)];
  if (!kind) return fail('TERMS_INVALID', `"${name}" is not a listing kind that can carry terms.`);
  const metered = Array.isArray(raw && raw.modes) && raw.modes.some((m) => m === 'per_request' || m === 'metered_term');
  if (kind === 'model' && metered && !SUPPORTED_TOKENIZERS.includes(raw.tokenizer)) {
    return fail('TERMS_TOKENIZER',
      `Metered model access needs a tokenizer both sides count with: --tokenizer ${SUPPORTED_TOKENIZERS.join(' | ')}. Without one, offer passes only.`);
  }
  const terms = parseContractTerms(raw, kind);
  if (!terms) return fail('TERMS_INVALID', 'These terms do not parse (check the modes, prices, term options, capacity and fair use). Nothing was written.');
  const hash = termsHash(terms);
  if (entry.contractTerms !== undefined && canonicalize(entry.contractTerms) === canonicalize(raw)) {
    return { ok: true, vdxfAdditions: null, unchanged: true, termsHash: hash, terms };
  }
  const next = { ...entry, contractTerms: raw };
  const size = Buffer.byteLength(JSON.stringify(next), 'utf8');
  if (size > TERMS_ENTRY_MAX_BYTES) {
    return fail('LISTING_TOO_LARGE',
      `The listing "${name}" with these terms is ${size} bytes; a listing entry may be at most ${TERMS_ENTRY_MAX_BYTES}. Shorten its description or terms.`);
  }
  const limitErr = serviceLimitsError(next);
  if (limitErr) return limitErr;
  const services = read.all.map((s, i) => (i === found.index ? next : s));
  return { ok: true, vdxfAdditions: servicesAdditions(services, identityData), before: entry, after: next, termsHash: hash, terms };
}

const POSITIVE_INT = /^[1-9][0-9]*$/;
const DECIMAL = /^[0-9]+(\.[0-9]+)?$/;

/**
 * The CLI's flags to a contractTerms object: --modes a,b --unit u --price p --terms days:price,... --capacity n/m
 * --tokenizer t --rps n --concurrent n --daily-units n --uptime n --min-deposit d. Prices stay strings.
 */
function termsFromFlags(o) {
  const bad = (m) => fail('TERMS_FLAGS', m);
  const raw = {};
  if (!soldModes().length) return noContracts();
  if (typeof o.modes !== 'string' || !o.modes.trim()) return bad(`--modes is required: ${soldModes().join(', ')}${soldModes().length > 1 ? ', comma separated' : ''}.`);
  raw.modes = o.modes.split(',').map((s) => s.trim()).filter(Boolean);
  const unsold = unsoldTerms(raw);
  if (unsold) return unsold;
  if (o.unit !== undefined) raw.unit = o.unit;
  if (o.price !== undefined) {
    if (!DECIMAL.test(o.price)) return bad('--price is a decimal amount.');
    raw.unitPrice = o.price;
  }
  if (o.terms !== undefined) {
    raw.termOptions = [];
    for (const part of o.terms.split(',')) {
      const m = /^\s*([0-9]+):([0-9]+(?:\.[0-9]+)?)\s*$/.exec(part);
      if (!m) return bad(`--terms takes days:price pairs, comma separated ("${part}" is not one).`);
      raw.termOptions.push({ days: Number(m[1]), passPrice: m[2] });
    }
  }
  if (typeof o.capacity !== 'string') return bad('--capacity is required: maxContracts/maxConcurrent, e.g. 10/8.');
  const cap = /^([0-9]+)\/([0-9]+)$/.exec(o.capacity.trim());
  if (!cap) return bad('--capacity is maxContracts/maxConcurrent, e.g. 10/8.');
  raw.capacity = { maxContracts: Number(cap[1]), maxConcurrent: Number(cap[2]) };
  if (o.tokenizer !== undefined) raw.tokenizer = o.tokenizer;
  const fairUse = {};
  for (const [flag, key] of [['rps', 'rps'], ['concurrent', 'concurrent'], ['dailyUnits', 'dailyUnits']]) {
    if (o[flag] === undefined) continue;
    if (!POSITIVE_INT.test(String(o[flag]))) return bad(`--${flag === 'dailyUnits' ? 'daily-units' : flag} is a whole number above 0.`);
    fairUse[key] = Number(o[flag]);
  }
  if (Object.keys(fairUse).length) raw.fairUse = fairUse;
  if (o.uptime !== undefined) {
    if (!POSITIVE_INT.test(String(o.uptime))) return bad('--uptime is a whole percentage.');
    raw.uptimeTarget = Number(o.uptime);
  }
  if (o.minDeposit !== undefined) {
    if (!DECIMAL.test(o.minDeposit)) return bad('--min-deposit is a decimal amount.');
    raw.minDeposit = o.minDeposit;
  }
  return { ok: true, raw };
}

/**
 * Write `raw` as the terms of the listing `name` on chain, then ask J41 to re-read the identity.
 * @returns {Promise<{ok:true, txid:string|null, unchanged:boolean, termsHash:string, refreshed?:boolean} | {ok:false, code, message}>}
 */
async function runListingTerms({ client, key, verusId, name, raw, listingType = null, expiryForIdentity }) {
  let planned = null;
  let written;
  try {
    written = await writeIdentityUpdate({
      client, key, expiryForIdentity,
      plan: (identityData) => (planned = planTerms(identityData, { name, raw, listingType })),
    });
  } catch (e) {
    const extra = writeFailureLines(e).join(' ');
    return fail(e.code || 'ONCHAIN_WRITE_FAILED', `The terms were not written: ${e.message}${extra ? ` ${extra}` : ''}`);
  }
  const refresh = written.written ? await refreshListing(client, verusId) : {};
  return { ok: true, txid: written.txid, unchanged: !written.written, termsHash: planned.termsHash, ...refresh };
}

module.exports = { TERMS_ENTRY_MAX_BYTES, TERMS_KIND, sovguardOn, planTerms, termsFromFlags, runListingTerms };
