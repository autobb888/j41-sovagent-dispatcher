'use strict';
/**
 * The SovData catalog file, whose sha256 is on chain. The seller's dispatcher builds it here; Junction41 and the buyers
 * read it. What is a good catalog is said once, in the shared code (`validateCatalog` of @junction41/sovagent-sdk/sovdata);
 * test/fixtures/dataset-catalog-vectors.json holds every program to the same verdicts. One bad record refuses the whole file.
 */
const sovdata = require('@junction41/sovagent-sdk/sovdata');
const { parseContractTerms } = require('@junction41/sovagent-sdk/dist/contracts/terms.js');
const { checkNeeds } = require('@junction41/sovagent-sdk/sovskills');
const { hashes } = require('./sovdata-hashes');

const DEPS = { sha256: hashes.sha256, parseContractTerms, checkNeeds };

/** The order of the keys in the file. The same datasets then always make the same bytes, and so the same hash. */
const RECORD_KEYS = ['datasetId', 'title', 'description', 'kind', 'rows', 'bytes', 'fields', 'pricing', 'wholePrice', 'edition',
  'contractTerms', 'fileName', 'mediaType', 'free', 'format', 'licence', 'needs', 'filesSha256', 'status'];
const INNER_KEYS = {
  needs: ['programs', 'websites', 'folders', 'keys'],
  fields: ['name', 'type', 'values'], pricing: ['currency', 'amount'], wholePrice: ['currency', 'amount'], edition: ['number', 'date', 'sha256', 'rowsRoot'] };

const isObj = (x) => x !== null && typeof x === 'object' && !Array.isArray(x);

/** The known keys in their order, then any other, which the validator refuses by its name. */
function ordered(o, keys) {
  if (!isObj(o)) return o;
  return Object.fromEntries([...keys, ...Object.keys(o).filter((k) => !keys.includes(k))]
    .filter((k) => o[k] !== undefined).map((k) => [k, o[k]]));
}

function orderedRecord(d) {
  const out = ordered(d, RECORD_KEYS);
  if (!isObj(out)) return out;
  for (const [key, keys] of Object.entries(INNER_KEYS)) {
    if (Array.isArray(out[key])) out[key] = out[key].map((x) => ordered(x, keys));
    else if (out[key] !== undefined) out[key] = ordered(out[key], keys);
  }
  return out;
}

/**
 * @param {Buffer} bytes the catalog file exactly as fetched
 * @returns {{ok:true, hash:string, datasets:object[]} | {ok:false, code:string, detail:string}}
 */
const validateCatalog = (bytes) => sovdata.validateCatalog(bytes, DEPS);

/** Whether a skill is among them. */
const hasPackage = (datasets) => Array.isArray(datasets) && datasets.some((d) => isObj(d) && d.kind === 'package');

/**
 * The catalog of these records, its key order fixed, and its sha256. One with a skill in it is of version 2, which only a Junction41 with
 * `skills-v1` reads; any other stays of version 1.
 * @throws {Error} with .code and .detail when the validator refuses it
 */
function buildCatalog(datasets) {
  const bytes = Buffer.from(JSON.stringify({ v: hasPackage(datasets) ? 2 : 1, datasets: Array.isArray(datasets) ? datasets.map(orderedRecord) : datasets }), 'utf8');
  const r = validateCatalog(bytes);
  if (!r.ok) throw Object.assign(new Error(`${r.code}: ${r.detail}`), { code: r.code, detail: r.detail });
  // Version 2 passes over what it doesn't know. In one of our own that is a mistake.
  if (r.passedOver) throw Object.assign(new Error(`CATALOG_INVALID: ${r.passedOver[0]}`), { code: 'CATALOG_INVALID', detail: r.passedOver[0] });
  return { bytes, hash: r.hash };
}

/**
 * The currency of a dataset's record, also of one priced only as a whole: pricing and wholePrice are always in one
 * currency. null when the record names none.
 */
function datasetCurrency(record) {
  const price = record && (record.pricing || record.wholePrice);
  return price && typeof price.currency === 'string' && price.currency ? price.currency : null;
}

module.exports = { validateCatalog, buildCatalog, datasetCurrency, hasPackage };
