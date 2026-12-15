'use strict';
/**
 * Stage 2A Task 7: the v2 dataset filter (design 2026-12-15 §3.4). The seller's door runs it over a catalog dataset's
 * rows for a quote and for a paid job's rows; plan 2B runs it for a contract query. Junction41 never runs a filter: it
 * checks and hashes the terms (wt-j41-contracts src/marketplace/dataset-terms.ts, acceptV2), and this module checks
 * them by the same rules, so a filter Junction41 would refuse matches nothing here.
 *
 * The rules (binding rulings of Task 5, pinned by the backend's refusal goldens):
 *  - at most 8 conditions {field, op, value}; the field is one the dataset declares;
 *  - eq and in fit every type; gte and lte a number field only; contains a string field only (so an enum or a boolean
 *    field takes eq and in);
 *  - a value of the declared type (an enum value the field declares; a finite number; true or false; a string of at
 *    most 256 code points); an `in` list of 1 to 32 such values;
 *  - no string (in a value or in q) holds C0 (U+0000-U+001F), DEL, C1 (U+0080-U+009F), U+2028/U+2029 or a lone
 *    surrogate; q is a question as Junction41 accepts it (lower case, at most 200 characters).
 *
 * How a row matches (the seller's semantics; Junction41 does not evaluate):
 *  - every condition holds, and q when it is not empty;
 *  - a row is a JSON object; a condition reads the row's OWN property of that name (never a prototype member);
 *  - values are compared with the declared type and never coerced: the text "150" is not the number 150, "true" is not
 *    true; eq on a string is exact;
 *  - gte and lte are inclusive bounds on a finite number;
 *  - contains is a substring of a string value, any case (toLowerCase on both sides);
 *  - q is a substring, any case, of the row's declared string and enum values joined by a newline (an undeclared
 *    column is not searched; q cannot hold a newline, so it never spans two values).
 * A filter that breaks a rule is refused (FilterRefusal, code VALIDATION_ERROR): it never matches anything.
 */

const { datasetTermsV2 } = require('./dataset-terms');

// 2B final fix wave (M3): `-` alone is refused: it is the contract text's "no dataset" (Dataset:-), so a dataset named
// it could be published but never contracted.
const DATASET_ID_RE = /^(?!-$)[a-z0-9-]{1,48}$/;
const DEFAULT_DATASET_ID = 'default';
const V2_MAX_CONDITIONS = 8;
const V2_MAX_IN_VALUES = 32;
const V2_MAX_STRING_CHARS = 256;
const V2_OPS = Object.freeze(['eq', 'in', 'gte', 'lte', 'contains']);
// Junction41's cap on a canonical form (utils/canonical-json.ts CANONICAL_MAX_BYTES): terms longer are refused.
const V2_MAX_CANONICAL_BYTES = 8192;
// Junction41's question pattern (dataset-terms.ts Q): up to 200 characters, ending on a letter, a number, ? or !.
const Q_RE = /^[a-z0-9](?:[a-z0-9 _.,:;!?'"()-]{0,198}[a-z0-9?!])?$/;
const UNSAFE_TEXT = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]|[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;
const UNSAFE_TEXT_MESSAGE = 'holds a control character, a line or paragraph separator, or a lone surrogate.';

class FilterRefusal extends Error {
  constructor(message) {
    super(message);
    this.code = 'VALIDATION_ERROR';
  }
}

const isPlainObject = (x) => typeof x === 'object' && x !== null && !Array.isArray(x);
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const unsafeText = (s) => UNSAFE_TEXT.test(s);
const refused = (message) => ({ ok: false, code: 'VALIDATION_ERROR', message });

/** The dataset's declared fields by name. A field the catalog validator would refuse is left out (fail closed). */
function declaredFields(fields) {
  const out = new Map();
  if (!Array.isArray(fields)) return out;
  for (const f of fields) {
    if (!isPlainObject(f) || typeof f.name !== 'string') continue;
    if (f.type === 'string' || f.type === 'number' || f.type === 'boolean') out.set(f.name, { type: f.type });
    else if (f.type === 'enum' && Array.isArray(f.values) && f.values.every((v) => typeof v === 'string')) {
      out.set(f.name, { type: 'enum', values: f.values });
    }
  }
  return out;
}

function opFits(op, type) {
  if (op === 'eq' || op === 'in') return true;
  if (op === 'gte' || op === 'lte') return type === 'number';
  return type === 'string';
}

function scalarOk(value, field) {
  switch (field.type) {
    case 'string': return typeof value === 'string' && Array.from(value).length <= V2_MAX_STRING_CHARS;
    case 'enum': return typeof value === 'string' && field.values.includes(value);
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'boolean': return typeof value === 'boolean';
    default: return false;
  }
}

/**
 * Check a filter against the dataset's declared fields.
 * @param {{where?: Array<{field:string, op:string, value:*}>, q?: string}} filter
 * @param {Array<{name:string, type:string, values?:string[]}>} fields the dataset's declared fields
 * @returns {{ok:true, where:Array, q:string} | {ok:false, code:'VALIDATION_ERROR', message:string}}
 */
function checkFilter(filter, fields) {
  const raw = isPlainObject(filter) ? filter : {};
  const where = raw.where === undefined ? [] : raw.where;
  if (!Array.isArray(where)) return refused('where must be a list of conditions.');
  if (where.length > V2_MAX_CONDITIONS) return refused(`where has more than ${V2_MAX_CONDITIONS} conditions.`);
  const declared = declaredFields(fields);
  const conditions = [];
  for (let i = 0; i < where.length; i++) {
    const c = where[i];
    const at = `where[${i}]`;
    if (!isPlainObject(c)) return refused(`${at} must be {field, op, value}.`);
    for (const key of Object.keys(c)) {
      if (key !== 'field' && key !== 'op' && key !== 'value') return refused(`${at}.${key} is not a condition field.`);
    }
    const name = c.field;
    const field = typeof name === 'string' && declared.has(name) ? declared.get(name) : undefined;
    if (!field) return refused(`${at}.field is not a field this dataset declares.`);
    const op = c.op;
    if (typeof op !== 'string' || !V2_OPS.includes(op)) return refused(`${at}.op must be one of ${V2_OPS.join(', ')}.`);
    if (!opFits(op, field.type)) {
      return refused(`${at}.op ${op} does not fit a ${field.type} field (gte and lte take a number field, contains a string field).`);
    }
    const values = op === 'in' && Array.isArray(c.value) ? c.value : [c.value];
    if (values.some((v) => typeof v === 'string' && unsafeText(v))) return refused(`${at}.value ${UNSAFE_TEXT_MESSAGE}`);
    if (op === 'in') {
      const list = c.value;
      if (!Array.isArray(list) || list.length === 0 || list.length > V2_MAX_IN_VALUES) {
        return refused(`${at}.value must be a list of 1 to ${V2_MAX_IN_VALUES} values.`);
      }
      if (!list.every((v) => scalarOk(v, field))) return refused(`${at}.value holds a value that is not a ${field.type} this field accepts.`);
      conditions.push({ field: name, op: 'in', value: [...list] });
    } else {
      if (!scalarOk(c.value, field)) return refused(`${at}.value is not a ${field.type} this field accepts.`);
      conditions.push({ field: name, op, value: c.value });
    }
  }
  let q = '';
  // As Junction41: a q that is present and not '' must be a valid question (q: null is refused, not read as none).
  if (raw.q !== undefined && raw.q !== '') {
    if (typeof raw.q === 'string' && unsafeText(raw.q)) return refused(`q ${UNSAFE_TEXT_MESSAGE}`);
    if (typeof raw.q !== 'string' || !Q_RE.test(raw.q)) return refused('q is not a valid question.');
    q = raw.q;
  }
  return { ok: true, where: conditions, q };
}

function ownValue(row, name) {
  return has(row, name) ? row[name] : undefined;
}

function conditionHolds(row, c, field) {
  const v = ownValue(row, c.field);
  switch (c.op) {
    case 'eq': return v === c.value && typeof v === typeof c.value;
    case 'in': return c.value.some((x) => v === x && typeof v === typeof x);
    case 'gte': return typeof v === 'number' && Number.isFinite(v) && v >= c.value;
    case 'lte': return typeof v === 'number' && Number.isFinite(v) && v <= c.value;
    case 'contains': return field.type === 'string' && typeof v === 'string' && v.toLowerCase().includes(c.value.toLowerCase());
    default: return false;
  }
}

/**
 * The filter as a row predicate (for a stream of rows). Throws FilterRefusal when the filter breaks a rule.
 * @returns {(row:*) => boolean}
 */
function compileFilter(filter, fields) {
  const checked = checkFilter(filter, fields);
  if (!checked.ok) throw new FilterRefusal(checked.message);
  const declared = declaredFields(fields);
  const textFields = [...declared.entries()].filter(([, f]) => f.type === 'string' || f.type === 'enum').map(([n]) => n);
  const conditions = checked.where.map((c) => ({ c, field: declared.get(c.field) }));
  const q = checked.q.toLowerCase();
  return (row) => {
    if (!isPlainObject(row)) return false;
    for (const { c, field } of conditions) if (!conditionHolds(row, c, field)) return false;
    if (q) {
      const hay = textFields.map((n) => ownValue(row, n)).filter((v) => typeof v === 'string').join('\n').toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  };
}

/**
 * The rows that match the filter, in order (the same row objects). Throws FilterRefusal when the filter breaks a rule.
 * @param {Array} rows
 * @param {{where?: Array, q?: string}} filter
 * @param {Array} fields the dataset's declared fields
 */
function applyFilter(rows, filter, fields) {
  const match = compileFilter(filter, fields);
  return (Array.isArray(rows) ? rows : []).filter(match);
}

/**
 * Accept v2 terms against the dataset they name, as Junction41's acceptV2 does: only v, dataset, where and q; v is 2;
 * the dataset is the record's; the filter fits its declared fields; the legacy `default` dataset needs a condition or
 * a question (a catalog dataset may be pulled whole). Returns the terms rebuilt from the checked parts (q omitted when
 * empty), never throws.
 * @param {*} input
 * @param {{datasetId:string, fields:Array}} record
 */
function checkV2Terms(input, record) {
  if (!isPlainObject(input)) return refused('datasetTerms must be an object.');
  if (!has(input, 'v')) return refused('These terms are not v2 terms: {"v":2,"dataset":…,"where":[…]}.');
  if (input.v !== 2) return refused('datasetTerms.v must be 2.');
  for (const key of Object.keys(input)) {
    if (key !== 'v' && key !== 'dataset' && key !== 'where' && key !== 'q') return refused(`datasetTerms.${key} is not a terms field.`);
  }
  if (typeof input.dataset !== 'string' || !DATASET_ID_RE.test(input.dataset)) return refused('datasetTerms.dataset is not a dataset id.');
  if (!record || input.dataset !== record.datasetId) return refused('datasetTerms.dataset is not this dataset.');
  if (!Array.isArray(input.where)) return refused('datasetTerms.where must be a list of conditions.');
  const checked = checkFilter({ where: input.where, q: input.q }, record.fields);
  if (!checked.ok) return checked;
  if (record.datasetId === DEFAULT_DATASET_ID && checked.where.length === 0 && !checked.q) {
    return { ok: false, code: 'DATASET_TERMS_REQUIRED', message: 'The legacy dataset is sold by a question or a condition, not whole.' };
  }
  // The one v2 builder (Task 8): the buyer's hire, the door's quote and this check hash the same bytes.
  const built = datasetTermsV2({ dataset: input.dataset, where: checked.where, q: checked.q });
  if (Buffer.byteLength(built.canonical, 'utf8') > V2_MAX_CANONICAL_BYTES) return refused('datasetTerms are too large.');
  return { ok: true, terms: built.terms, canonical: built.canonical, hash: built.hash };
}

/**
 * A job's v2 terms read for serving: the shape only ({v:2, dataset, where[], q}), q '' when absent. The filter itself
 * is checked against the dataset's fields when it is compiled. null for anything else.
 */
function normalizeV2Terms(input) {
  if (!isPlainObject(input) || input.v !== 2) return null;
  if (typeof input.dataset !== 'string' || !DATASET_ID_RE.test(input.dataset)) return null;
  if (!Array.isArray(input.where)) return null;
  if (input.q !== undefined && typeof input.q !== 'string') return null;
  return { v: 2, dataset: input.dataset, where: JSON.parse(JSON.stringify(input.where)), q: input.q || '' };
}

module.exports = {
  applyFilter,
  compileFilter,
  checkFilter,
  checkV2Terms,
  normalizeV2Terms,
  FilterRefusal,
  DATASET_ID_RE,
  DEFAULT_DATASET_ID,
  V2_MAX_CONDITIONS,
  V2_MAX_IN_VALUES,
  V2_MAX_STRING_CHARS,
  V2_MAX_CANONICAL_BYTES,
  V2_OPS,
};
