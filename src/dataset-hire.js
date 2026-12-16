'use strict';

const { signMessage } = require('@junction41/sovagent-sdk/dist/identity/signer.js');
const {
  normalizeDatasetTerms,
  postedDatasetTerms,
  hasDatasetFilter,
  hireTerms,
  descriptionLeaksV2Terms,
  jobLineWithDataFilter,
} = require('./dataset-terms');
const {
  checkV2Terms, DATASET_ID_RE, DEFAULT_DATASET_ID, V2_OPS,
} = require('./dataset-filter');
const { chooseDataset } = require('./hire');
const { satsOf, sameCurrency, MAX_DATASET_ROWS_PER_HIRE } = require('./dataset-price');

const refused = (message) => ({ ok: false, code: 'VALIDATION_ERROR', message });
// A number as JSON writes one: no hex, no blanks, no Infinity or NaN. A value past a double's range is refused below.
const NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

function typedValue(text, field, flag) {
  if (field.type === 'number') {
    const n = NUMBER_RE.test(text) ? Number(text) : NaN;
    if (!Number.isFinite(n)) return { ok: false, message: `${flag}: ${field.name} is a number field; "${text}" is not a finite number.` };
    return { ok: true, value: n };
  }
  if (field.type === 'boolean') {
    if (text === 'true') return { ok: true, value: true };
    if (text === 'false') return { ok: true, value: false };
    return { ok: false, message: `${flag}: ${field.name} is a boolean field; the value is true or false.` };
  }
  return { ok: true, value: text };
}

/**
 * The --where flags as v2 conditions, typed by the dataset's declared fields (the record Junction41 lists for it).
 * Each flag is field:op:value split at its FIRST two colons only (a value may hold colons); an `in` value is a
 * comma-separated list; a number field's value is a finite number; a boolean field's is true or false. Everything
 * else (the op fits the type, counts, lengths, unsafe text) is checkV2Terms', the rules Junction41 applies.
 * @param {string[]} flags
 * @param {Array<{name:string, type:string}>} fields
 * @returns {{ok:true, where:Array} | {ok:false, code:'VALIDATION_ERROR', message:string}}
 */
function parseWhereFlags(flags, fields) {
  const declared = new Map();
  for (const f of Array.isArray(fields) ? fields : []) {
    if (f && typeof f.name === 'string' && typeof f.type === 'string') declared.set(f.name, f);
  }
  const names = () => [...declared.values()].map((f) => `${f.name} (${f.type})`).join(', ') || 'none';
  const where = [];
  for (const raw of Array.isArray(flags) ? flags : []) {
    const flag = `--where ${raw}`;
    const text = String(raw);
    const a = text.indexOf(':');
    const b = a < 0 ? -1 : text.indexOf(':', a + 1);
    if (a <= 0 || b < 0) return refused(`${flag}: write field:op:value.`);
    const name = text.slice(0, a);
    const op = text.slice(a + 1, b);
    const value = text.slice(b + 1);
    const field = declared.get(name);
    if (!field) return refused(`${flag}: ${name} is not a field of this dataset. Its fields: ${names()}.`);
    if (!V2_OPS.includes(op)) return refused(`${flag}: the op is one of ${V2_OPS.join(', ')}.`);
    if (op === 'in') {
      const values = [];
      for (const part of value.split(',')) {
        const typed = typedValue(part, field, flag);
        if (!typed.ok) return refused(typed.message);
        values.push(typed.value);
      }
      where.push({ field: name, op, value: values });
    } else {
      const typed = typedValue(value, field, flag);
      if (!typed.ok) return refused(typed.message);
      where.push({ field: name, op, value: typed.value });
    }
  }
  return { ok: true, where };
}

const legacyFlagsGiven = (o) => ['color', 'kind', 'taste'].some((k) => o[k] != null && String(o[k]).trim() !== '');

/**
 * Stage 2A Task 8 (design 2026-12-15 §3.4): which dataset a hire buys and the terms it signs, before anything is
 * signed. The dataset is the one --dataset names (read with getDataset, so the field types are the seller's), or,
 * with no --dataset, the seller's one `default` dataset (chooseDataset: no auto-pick of a catalog dataset). The
 * `default` dataset keeps the legacy terms (v1: --color/--kind/--taste/--q, bytes unchanged); a catalog dataset takes
 * v2 terms (--where, --q) checked by checkV2Terms. Refusals carry Junction41's codes where it has one.
 * @param {{client: {getDataset:Function, getDatasets:Function}, seller:string, dataset?:string, where?:string[],
 *   q?:string, color?:string, kind?:string, taste?:string}} o
 */
async function planDatasetHire(o = {}) {
  const { client, seller } = o;
  const where = Array.isArray(o.where) ? o.where : [];
  let record;
  const named = o.dataset != null && o.dataset !== '';
  if (named) {
    const id = String(o.dataset);
    if (!DATASET_ID_RE.test(id)) return refused(`--dataset ${id} is not a dataset id (lower-case letters, digits and -, at most 48).`);
    try {
      record = await client.getDataset(seller, id);
    } catch (e) {
      if (e && (e.statusCode === 404 || e.code === 'DATASET_NOT_FOUND')) {
        return { ok: false, code: 'DATASET_NOT_FOUND', message: `This seller has no dataset ${id} for sale. \`j41-dispatcher listings --kind data\` lists what is.` };
      }
      throw e;
    }
    if (!record || record.datasetId !== id) {
      return { ok: false, code: 'DATASET_NOT_FOUND', message: `This seller has no dataset ${id} for sale.` };
    }
  } else {
    const resp = await client.getDatasets({ seller, limit: 100 });
    const chosen = chooseDataset({
      datasets: resp && resp.data,
      hasMore: !!(resp && resp.nextCursor),
      catalogState: resp && resp.sellerCatalogState,
    });
    if (!chosen.ok) return chosen;
    record = chosen.record;
  }
  const datasetId = record.datasetId;

  if (datasetId === DEFAULT_DATASET_ID) {
    if (where.length) {
      return refused('The legacy dataset (default) is filtered with --color/--kind/--taste/--q, not --where.');
    }
    const terms = postedDatasetTerms({ color: o.color, kind: o.kind, taste: o.taste, q: o.q });
    if (!hasDatasetFilter(normalizeDatasetTerms(terms))) {
      return { ok: false, code: 'DATASET_TERMS_REQUIRED', message: 'The legacy dataset is sold by a filter: give --color, --kind, --taste or --q.' };
    }
    return {
      ok: true,
      record,
      datasetId,
      named,
      version: 1,
      terms,
      built: hireTerms(terms),
      note: named ? `Dataset: ${datasetId}` : `Dataset: ${datasetId} (this seller's one dataset)`,
    };
  }

  if (legacyFlagsGiven(o)) {
    return refused(`Dataset ${datasetId} takes --where field:op:value and --q. --color/--kind/--taste are for the legacy dataset (default) only.`);
  }
  const parsed = parseWhereFlags(where, record.fields);
  if (!parsed.ok) return parsed;
  const input = { v: 2, dataset: datasetId, where: parsed.where };
  if (o.q != null && o.q !== '') input.q = String(o.q);
  const checked = checkV2Terms(input, { datasetId, fields: record.fields });
  if (!checked.ok) return { ok: false, code: checked.code, message: checked.message };
  return {
    ok: true,
    record,
    datasetId,
    named,
    version: 2,
    terms: checked.terms,
    built: hireTerms(checked.terms),
    note: `Dataset: ${datasetId}`,
  };
}

/**
 * Junction41's hire checks for a catalog dataset (backend acceptDatasetHire steps 5 and 6): the hire's currency is the
 * dataset's pricing currency, its amount at least the dataset's per-row price, and the public description does not
 * carry the filter. The `default` dataset keeps today's checks (the listing's), so this passes it.
 */
function checkDatasetHirePrice({ plan, amount, currency, description } = {}) {
  if (!plan || plan.version !== 2) return { ok: true };
  const pricing = plan.record && plan.record.pricing;
  if (!pricing) {
    return { ok: false, code: 'DATASET_UNIT_PRICE', message: `Dataset ${plan.datasetId} has no price per row: it is sold only as a whole. A hire buys rows.` };
  }
  if (!sameCurrency(currency, pricing.currency)) {
    return { ok: false, code: 'CURRENCY_NOT_ACCEPTED', message: `Dataset ${plan.datasetId} is priced in ${pricing.currency}. Pass --currency ${pricing.currency}.` };
  }
  const unit = satsOf(pricing.amount);
  const paid = satsOf(amount);
  if (!unit.ok) return { ok: false, code: 'DATASET_NOT_AVAILABLE', message: `Dataset ${plan.datasetId} has no readable price.` };
  if (!paid.ok || paid.sats < unit.sats) {
    return { ok: false, code: 'AMOUNT_BELOW_SERVICE_PRICE', message: `A hire of dataset ${plan.datasetId} is at least its price per row, ${pricing.amount} ${pricing.currency}.` };
  }
  // Final fix wave (I-1 d): Junction41 refuses a hire buying more than MAX_DATASET_ROWS_PER_HIRE rows; so does this,
  // before anything is signed.
  const rows = Math.floor(paid.sats / unit.sats);
  if (rows > MAX_DATASET_ROWS_PER_HIRE) {
    return {
      ok: false,
      code: 'DATASET_HIRE_TOO_LARGE',
      message: `One hire buys at most ${MAX_DATASET_ROWS_PER_HIRE.toLocaleString('en-US')} rows of a dataset; ${amount} buys ${rows.toLocaleString('en-US')} at ${pricing.amount} ${pricing.currency} a row. Narrow the filter. For more rows, hire again with a different filter: the same one buys the same rows.`,
    };
  }
  if (descriptionLeaksV2Terms(description, { terms: plan.terms, canonical: plan.built.canonical, hash: plan.built.hash })) {
    return { ok: false, code: 'TERMS_IN_DESCRIPTION', message: 'The public description must not carry the dataset filter. --description is only a label.' };
  }
  return { ok: true };
}

/**
 * Dataset hire. The filter is datasetTerms on POST /v1/jobs, never on
 * GET /v1/jobs/message/request. The signed line is the platform J41-JOB
 * line plus |DataFilter:<hash>| after DelAttest and before Deadline.
 * The hash is SHA-256 of the JCS terms: the legacy filter with the server version v:1, or the v2 terms
 * ({"v":2,"dataset",…}) as posted.
 */
async function createDatasetHire({
  agent,
  wif,
  network,
  sellerVerusId,
  description,
  amount,
  currency,
  serviceId,
  terms,
  sign = signMessage,
  now = Date.now,
}) {
  const { posted: datasetTerms, hash } = hireTerms(terms || {});
  const timestamp = Math.floor(now() / 1000);
  const fetched = await agent.client.getJobRequestMessage({
    sellerVerusId,
    description,
    amount,
    currency,
    timestamp,
  });
  const base = fetched && fetched.message;
  if (typeof base !== 'string' || !/^J41-JOB\|/.test(base)) {
    throw new Error('Refusing to sign a dataset hire line that is not J41-JOB');
  }
  if (!base.includes(sellerVerusId) || !base.includes(String(timestamp))) {
    throw new Error('Refusing to sign a dataset hire line that does not bind seller and timestamp');
  }
  const message = jobLineWithDataFilter(base, hash);
  const signature = sign(wif, message, network || 'verustest');
  try {
    return await agent.client.createJob({
      sellerVerusId,
      description,
      amount,
      currency: currency || agent.defaultCurrency,
      serviceId,
      timestamp,
      signature,
      datasetTerms,
    });
  } catch (err) {
    if (err && err.code === 'INVALID_SIGNATURE') {
      err.message = `${err.message} (DataFilter ${hash})`;
    }
    throw err;
  }
}

/**
 * Task 8 fix round 1 (M3): what DATASET_TERMS_USE_FLAGS says. A catalog dataset (v2) is filtered by --where and asked
 * by --q; only the legacy `default` takes --color/--kind/--taste.
 */
function termsUseFlagsMessage(plan) {
  if (plan && plan.version === 2) {
    return `Put the filter on --where field:op:value (repeatable) and the question on --q: dataset ${plan.datasetId} takes nothing else. --description is only a label.`;
  }
  return 'Put color, kind, taste, and q on --color/--kind/--taste/--q. --description is only a label.';
}

module.exports = {
  parseWhereFlags,
  planDatasetHire,
  checkDatasetHirePrice,
  createDatasetHire,
  termsUseFlagsMessage,
};
