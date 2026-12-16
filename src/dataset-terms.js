'use strict';

const crypto = require('crypto');
const { canonicalize } = require('json-canonicalize');

const TERM_KEYS = ['color', 'kind', 'taste', 'q'];
// The platform sets this on every datasetTerms object before hashing.
const DATASET_TERMS_VERSION = 1;

function normalizeDatasetTerms(input = {}) {
  const out = {};
  for (const key of TERM_KEYS) {
    const raw = input[key];
    out[key] = raw == null ? '' : String(raw).trim();
  }
  return out;
}

function postedDatasetTerms(input) {
  const terms = normalizeDatasetTerms(input);
  const out = {};
  for (const key of TERM_KEYS) {
    if (terms[key] !== '') out[key] = terms[key];
  }
  return out;
}

function datasetTermsCanonical(input) {
  // v is not sent on POST. The server adds it, and the signed hash includes it.
  return canonicalize({ ...postedDatasetTerms(input), v: DATASET_TERMS_VERSION });
}

function datasetTermsHash(input) {
  return crypto.createHash('sha256').update(datasetTermsCanonical(input)).digest('hex');
}

function datasetDeliveryHash(job) {
  const terms = job && job.datasetTerms;
  if (terms && terms.hash) return String(terms.hash);
  return datasetTermsHash(terms || {});
}

// ── v2 terms (stage 2A Task 8, design 2026-12-15 §3.4) ─────────────────────────────────────────────────────────
// A catalog dataset's terms: {"v":2,"dataset":id,"where":[{field,op,value}],"q":text}, q omitted when empty. The buyer
// posts these terms as they are (v included); the hash is sha256 of their JCS text, built here only (the rules that
// accept them are dataset-filter.js checkV2Terms, which calls this builder). Pinned by the backend's goldens
// (test/fixtures/dataset-terms-goldens-before-sales.json). The v1 bytes above do not change.
const DATASET_TERMS_V2 = 2;

/**
 * The canonical v2 terms, their JCS text and its sha256. Takes the parts as given (check them first with
 * checkV2Terms): each condition is copied as {field, op, value}; q is left out when it is '' or absent.
 * @param {{dataset:string, where:Array<{field:string, op:string, value:*}>, q?:string}} input
 * @returns {{terms:object, canonical:string, hash:string}}
 */
function datasetTermsV2(input = {}) {
  const where = (Array.isArray(input.where) ? input.where : [])
    .map((c) => ({ field: c.field, op: c.op, value: Array.isArray(c.value) ? [...c.value] : c.value }));
  const terms = { v: DATASET_TERMS_V2, dataset: input.dataset, where };
  if (typeof input.q === 'string' && input.q !== '') terms.q = input.q;
  const canonical = canonicalize(terms);
  return { terms, canonical, hash: crypto.createHash('sha256').update(canonical, 'utf8').digest('hex') };
}

/**
 * What a dataset hire posts as datasetTerms and the hash its signed line carries in DataFilter: v2 terms ({v:2, …})
 * as built by datasetTermsV2; anything else is the legacy filter (posted without v, hashed with the server's v:1).
 */
function hireTerms(input = {}) {
  if (input && input.v === DATASET_TERMS_V2) {
    const built = datasetTermsV2(input);
    return { version: 2, posted: built.terms, canonical: built.canonical, hash: built.hash };
  }
  return {
    version: 1,
    posted: postedDatasetTerms(input),
    canonical: datasetTermsCanonical(input),
    hash: datasetTermsHash(input),
  };
}

/**
 * Junction41's descriptionLeaksTerms for v2 terms: the public description must not carry the canonical text, the
 * hash, a `field=value` pair of the filter, or be one of its values.
 */
function descriptionLeaksV2Terms(description, built) {
  const text = String(description || '');
  if (!built || !built.terms) return false;
  if (text.includes(built.canonical) || text.includes(built.hash)) return true;
  const pairs = [['q', built.terms.q]];
  for (const c of built.terms.where || []) {
    for (const v of Array.isArray(c.value) ? c.value : [c.value]) pairs.push([c.field, String(v)]);
  }
  for (const [name, value] of pairs) {
    if (!value) continue;
    if (text === value || text.includes(`${name}=${value}`)) return true;
  }
  return false;
}

function hasDatasetFilter(input) {
  const terms = normalizeDatasetTerms(input);
  return TERM_KEYS.some((key) => terms[key] !== '');
}

function descriptionCarriesFilter(text) {
  return /\b(?:color|kind|taste|q)\s*=/.test(String(text || ''));
}

/** Insert |DataFilter:<hash>| after DelAttest and before Deadline. */
function jobLineWithDataFilter(message, hash) {
  const line = String(message || '');
  const needle = '|DelAttest:yes|';
  const at = line.indexOf(needle);
  if (at < 0) {
    throw new Error('JOB_MESSAGE_SHAPE: dataset hire line has no DelAttest field');
  }
  const insertAt = at + needle.length;
  return `${line.slice(0, insertAt)}DataFilter:${hash}|${line.slice(insertAt)}`;
}

module.exports = {
  TERM_KEYS,
  DATASET_TERMS_VERSION,
  normalizeDatasetTerms,
  postedDatasetTerms,
  datasetTermsCanonical,
  datasetTermsHash,
  datasetDeliveryHash,
  hasDatasetFilter,
  descriptionCarriesFilter,
  jobLineWithDataFilter,
  DATASET_TERMS_V2,
  datasetTermsV2,
  hireTerms,
  descriptionLeaksV2Terms,
};
