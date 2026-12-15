'use strict';
/**
 * Stage 2A Task 2: the SovData catalog file. One SovData identity sells many datasets through a catalog whose sha256
 * is on chain. The backend fetches and validates it (src/marketplace/dataset-catalog.ts there); the seller's
 * dispatcher builds it here. Both validators give identical verdicts for identical bytes: test/fixtures/
 * dataset-catalog-vectors.json is shared byte for byte and pinned by both test files.
 *
 * Shape: {"v":1,"datasets":[{datasetId,title,description,rows,bytes,fields,pricing,contractTerms?,status}]}.
 * Any violation refuses the whole catalog. Unknown keys are refused (a record the other side would ignore is a record
 * the two sides could read differently). The size check runs before any parse; the file must be UTF-8 (a BOM is not
 * JSON); a `__proto__` or `constructor` key anywhere refuses the file as NOT_JSON.
 */
const crypto = require('node:crypto');
const { parseContractTerms } = require('@junction41/sovagent-sdk/dist/contracts/terms.js');

const MAX_BYTES = 1048576;
const MAX_DATASETS = 1000;
// 2B final fix wave (M3): `-` alone is refused (the contract text's "no dataset"); dataset-filter.js DATASET_ID_RE is the same rule.
const ID_RE = /^(?!-$)[a-z0-9-]{1,48}$/;
const MAX_TITLE = 80;
const MAX_DESCRIPTION = 1000;
const MAX_FIELDS = 32;
const MAX_ENUM_VALUES = 64;
const MAX_ENUM_VALUE_CHARS = 64;
const MAX_FIELD_NAME_CHARS = 64;
const MAX_CURRENCY_CHARS = 64;
const FIELD_TYPES = ['string', 'number', 'boolean', 'enum'];
const STATUSES = ['active', 'retired'];
// The dataset price grid (src/dataset-price.js MIN_UNIT_SATS): at least 0.0001, in steps of 0.0001.
const MIN_UNIT_SATS = 10000n;
const AMOUNT_RE = /^(\d{1,10})(?:\.(\d{1,8}))?$/;

const REFUSE = Symbol('refuse');
class Refusal extends Error {
  constructor(code, detail) { super(`${code}: ${detail}`); this.code = code; this.detail = detail; }
}
const refuse = (code, detail) => { throw new Refusal(code, detail); };

const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);
// Unsafe text (final fix wave M-1, ruling 2026-12-15; one rule in both validators, pinned by the shared vectors): C0,
// DEL, C1, U+2028/U+2029, the bidi controls U+202A-U+202E and U+2066-U+2069, and lone surrogates are refused in title,
// field names and enum values. A description is held to the same rule but may keep tab, newline and carriage return.
// NUL, which Postgres cannot store in text or jsonb, is refused in every string (the currency included).
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const UNSAFE_DESCRIPTION = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const NUL = /\u0000/;
/** M-2 ruling: `default` names a legacy seller's listing (built from the services row); a catalog never lists it. */
const RESERVED_ID = 'default';
const chars = (s) => Array.from(s).length;
const onlyKeys = (o, allowed, where) => {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) refuse('BAD_RECORD', `${where} has an unknown key "${k}"`);
};

function checkAmount(a, where) {
  const m = typeof a === 'string' ? AMOUNT_RE.exec(a) : null;
  if (!m) refuse('BAD_RECORD', `${where} amount must be a decimal string`);
  const sats = BigInt(m[1]) * 100000000n + BigInt((m[2] || '').padEnd(8, '0'));
  if (sats < MIN_UNIT_SATS || sats % MIN_UNIT_SATS !== 0n) {
    refuse('BAD_RECORD', `${where} amount must be at least 0.0001, in steps of 0.0001`);
  }
}

function checkField(f, where) {
  if (!isObj(f)) refuse('BAD_RECORD', `${where} is not an object`);
  onlyKeys(f, ['name', 'type', 'values'], where);
  if (typeof f.name !== 'string' || f.name.length === 0 || chars(f.name) > MAX_FIELD_NAME_CHARS) {
    refuse('BAD_RECORD', `${where} name must be 1 to ${MAX_FIELD_NAME_CHARS} characters`);
  }
  if (UNSAFE_TEXT.test(f.name)) refuse('BAD_RECORD', `${where} name has an unsafe character`);
  if (!FIELD_TYPES.includes(f.type)) refuse('BAD_RECORD', `${where} type must be one of ${FIELD_TYPES.join(', ')}`);
  if (f.type === 'enum') {
    if (!Array.isArray(f.values) || f.values.length > MAX_ENUM_VALUES) {
      refuse('BAD_RECORD', `${where} enum values must be a list of at most ${MAX_ENUM_VALUES}`);
    }
    for (const v of f.values) {
      if (typeof v !== 'string' || chars(v) > MAX_ENUM_VALUE_CHARS) {
        refuse('BAD_RECORD', `${where} enum values must be strings of at most ${MAX_ENUM_VALUE_CHARS} characters`);
      }
      if (UNSAFE_TEXT.test(v)) refuse('BAD_RECORD', `${where} an enum value has an unsafe character`);
    }
  } else if (f.values !== undefined) {
    refuse('BAD_RECORD', `${where} only an enum has values`);
  }
}

function checkRecord(d, i) {
  const where = `datasets[${i}]`;
  if (!isObj(d)) refuse('BAD_RECORD', `${where} is not an object`);
  onlyKeys(d, ['datasetId', 'title', 'description', 'rows', 'bytes', 'fields', 'pricing', 'contractTerms', 'status'], where);
  if (typeof d.datasetId !== 'string' || !ID_RE.test(d.datasetId)) refuse('BAD_RECORD', `${where} datasetId must match ${ID_RE}`);
  if (d.datasetId === RESERVED_ID) refuse('BAD_RECORD', `${where} datasetId "${RESERVED_ID}" is reserved for a listing without a catalog`);
  if (typeof d.title !== 'string' || d.title.length === 0 || chars(d.title) > MAX_TITLE) {
    refuse('BAD_RECORD', `${where} title must be 1 to ${MAX_TITLE} characters`);
  }
  if (UNSAFE_TEXT.test(d.title)) refuse('BAD_RECORD', `${where} title has an unsafe character`);
  if (typeof d.description !== 'string' || chars(d.description) > MAX_DESCRIPTION) {
    refuse('BAD_RECORD', `${where} description must be at most ${MAX_DESCRIPTION} characters`);
  }
  if (UNSAFE_DESCRIPTION.test(d.description)) refuse('BAD_RECORD', `${where} description has an unsafe character`);
  for (const k of ['rows', 'bytes']) {
    if (!Number.isSafeInteger(d[k]) || d[k] < 0) refuse('BAD_RECORD', `${where} ${k} must be an integer of 0 or more`);
  }
  if (!Array.isArray(d.fields) || d.fields.length > MAX_FIELDS) refuse('BAD_RECORD', `${where} fields must be a list of at most ${MAX_FIELDS}`);
  const names = new Set();
  d.fields.forEach((f, j) => {
    checkField(f, `${where}.fields[${j}]`);
    if (names.has(f.name)) refuse('BAD_RECORD', `${where}.fields[${j}] name "${f.name}" is declared twice`);
    names.add(f.name);
  });
  if (!isObj(d.pricing)) refuse('BAD_RECORD', `${where} pricing is missing`);
  onlyKeys(d.pricing, ['currency', 'amount'], `${where}.pricing`);
  if (typeof d.pricing.currency !== 'string' || d.pricing.currency.length === 0 || chars(d.pricing.currency) > MAX_CURRENCY_CHARS) {
    refuse('BAD_RECORD', `${where} pricing currency must be 1 to ${MAX_CURRENCY_CHARS} characters`);
  }
  if (NUL.test(d.pricing.currency)) refuse('BAD_RECORD', `${where} pricing currency has a NUL character`);
  checkAmount(d.pricing.amount, `${where}.pricing`);
  if (d.contractTerms !== undefined && parseContractTerms(d.contractTerms, 'data') === null) {
    refuse('BAD_RECORD', `${where} contractTerms do not parse`);
  }
  if (!STATUSES.includes(d.status)) refuse('BAD_RECORD', `${where} status must be active or retired`);
}

/**
 * @param {Buffer} bytes the catalog file exactly as fetched
 * @returns {{ok:true, hash:string, datasets:object[]} | {ok:false, code:string, detail:string}}
 */
function validateCatalog(bytes) {
  try {
    if (!Buffer.isBuffer(bytes)) refuse('NOT_JSON', 'the catalog is not a byte buffer');
    if (bytes.length > MAX_BYTES) refuse('TOO_LARGE', `the catalog is ${bytes.length} bytes; the limit is ${MAX_BYTES}`);
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      refuse('NOT_JSON', 'the catalog is not UTF-8');
    }
    let doc;
    try {
      doc = JSON.parse(text, (k, v) => {
        if (k === '__proto__' || k === 'constructor') throw REFUSE;
        return v;
      });
    } catch (e) {
      refuse('NOT_JSON', e === REFUSE ? 'the catalog has a forbidden key' : 'the catalog is not JSON');
    }
    if (!isObj(doc)) refuse('NOT_JSON', 'the catalog is not a JSON object');
    if (doc.v !== 1) refuse('BAD_VERSION', 'the catalog version must be 1');
    onlyKeys(doc, ['v', 'datasets'], 'the catalog');
    if (!Array.isArray(doc.datasets)) refuse('BAD_RECORD', 'datasets must be a list');
    if (doc.datasets.length > MAX_DATASETS) refuse('TOO_MANY', `the catalog lists ${doc.datasets.length} datasets; the limit is ${MAX_DATASETS}`);
    const seen = new Set();
    doc.datasets.forEach((d, i) => {
      checkRecord(d, i);
      if (seen.has(d.datasetId)) refuse('DUPLICATE_ID', `datasetId "${d.datasetId}" appears twice`);
      seen.add(d.datasetId);
    });
    return { ok: true, hash: crypto.createHash('sha256').update(bytes).digest('hex'), datasets: doc.datasets };
  } catch (e) {
    if (e instanceof Refusal) return { ok: false, code: e.code, detail: e.detail };
    throw e;
  }
}

function orderedRecord(d) {
  if (!isObj(d) || !Array.isArray(d.fields) || !d.fields.every(isObj)) return d; // the validator refuses it
  const out = {
    datasetId: d.datasetId,
    title: d.title,
    description: d.description,
    rows: d.rows,
    bytes: d.bytes,
    fields: d.fields.map((f) => (f.type === 'enum' ? { name: f.name, type: f.type, values: f.values } : { name: f.name, type: f.type })),
    pricing: isObj(d.pricing) ? { currency: d.pricing.currency, amount: d.pricing.amount } : d.pricing,
  };
  if (d.contractTerms !== undefined) out.contractTerms = d.contractTerms;
  out.status = d.status;
  return out;
}

/**
 * The catalog bytes for these datasets, key order fixed, and their sha256. Validates its own output.
 * @throws {Error} with .code and .detail when the validator would refuse the file
 */
function buildCatalog(datasets) {
  if (!Array.isArray(datasets)) throw new Refusal('BAD_RECORD', 'datasets must be a list');
  const bytes = Buffer.from(JSON.stringify({ v: 1, datasets: datasets.map(orderedRecord) }), 'utf8');
  const r = validateCatalog(bytes);
  if (!r.ok) throw new Refusal(r.code, r.detail);
  return { bytes, hash: r.hash };
}

module.exports = { validateCatalog, buildCatalog, MAX_BYTES, MAX_DATASETS };
