'use strict';
// How data was ordered before every hire was sealed, as it was then. Nothing here is changed but the ways to the other files.

const { checkQuestion, firstSecondOf, isStandardField } = require('@junction41/sovagent-sdk/sovdata');
const { newOrder } = require('@junction41/sovagent-sdk/dist/hires/order.js');
const { buildJobRequestMessage, jobRequestDifference, parseJobRequestMessage } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const {
  normalizeDatasetTerms,
  postedDatasetTerms,
  hasDatasetFilter,
  hireTerms,
} = require('../../../src/dataset-terms');
const { DATASET_ID_RE, DEFAULT_DATASET_ID, I_ADDRESS_RE, QUESTION_OPS } = require('../../../src/dataset-filter');
const { chooseDataset, printableText } = require('../../../src/hire');

/** An error that has all its words already, also for the purchase of data (readFailure in dataset-sale-buyer.js). */
const refusal = (code, message) => Object.assign(new Error(message), { code, more: undefined });
const refused = (message) => ({ ok: false, code: 'VALIDATION_ERROR', message });
// A number as JSON writes one: no hex, no blanks, no Infinity or NaN. A value past a double's range is refused below.
const NUMBER_RE = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?$/;

/** A number's digits and the size of the last one, without the sign. Two texts of the same number give the same: 0.30 and 3e-1. */
function exactly(text) {
  const [mantissa, exponent = '0'] = text.toLowerCase().split('e');
  const [whole, part = ''] = mantissa.replace('-', '').split('.');
  const digits = (whole + part).replace(/^0+/, '');
  const short = digits.replace(/0+$/, '');
  return short && `${short}e${Number(exponent) - part.length + digits.length - short.length}`;
}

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
 * else (the op fits the type, counts, lengths, unsafe text) is checkQuestion's, the rules Junction41 applies.
 * `notes` says which numbers are read as another one: a double has no room for them.
 * @param {string[]} flags
 * @param {Array<{name:string, type:string}>} fields
 * @returns {{ok:true, where:Array, notes:string[]} | {ok:false, code:'VALIDATION_ERROR', message:string}}
 */
function parseWhereFlags(flags, fields) {
  const declared = new Map();
  for (const f of Array.isArray(fields) ? fields : []) {
    if (f && typeof f.name === 'string' && typeof f.type === 'string') declared.set(f.name, f);
  }
  const names = () => [...declared.values()].map((f) => `${printableText(f.name, 60)} (${f.type})`).join(', ') || 'none';
  const where = [];
  const notes = [];
  const typed = (text, field, flag) => {
    const read = typedValue(text, field, flag);
    if (exactly(text) !== exactly(String(read.value))) {
      notes.push(`In your conditions ${text} is read as ${read.value}: a number this long isn't kept exactly.`);
    }
    return read;
  };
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
    if (!QUESTION_OPS.includes(op)) return refused(`${flag}: the op is one of ${QUESTION_OPS.join(', ')}.`);
    if (op === 'in') {
      const values = [];
      for (const part of value.split(',')) {
        const read = typed(part, field, flag);
        if (!read.ok) return refused(read.message);
        values.push(read.value);
      }
      where.push({ field: name, op, value: values });
    } else {
      const read = typed(value, field, flag);
      if (!read.ok) return refused(read.message);
      where.push({ field: name, op, value: read.value });
    }
  }
  return { ok: true, where, notes };
}

/** --new-since as a condition: what was seen from the first second of that day on. */
function conditionSince(day, fields) {
  const from = firstSecondOf(String(day));
  if (from === null) return refused(`--new-since ${day}: write a day, like 2026-12-31.`);
  if (!(Array.isArray(fields) ? fields : []).some((f) => f && f.name === 'observed_at' && isStandardField(f))) {
    return refused('--new-since is for a dataset that says of each row when it was seen, in the number field observed_at. This one doesn\'t.');
  }
  return { ok: true, where: [{ field: 'observed_at', op: 'gte', value: from }], notes: [`New since ${day} (UTC): rows that were seen from then on. One that doesn't say when isn't among them.`] };
}

const legacyFlagsGiven = (o) => ['color', 'kind', 'taste'].some((k) => o[k] != null && String(o[k]).trim() !== '');

const SORT_DIR = /:(asc|desc)$/;

/** What --whole, or --where, --q, --sort and --limit ask, in the form of the shared rules, which check it. */
function questionFrom({ whole, q, sort, limit }, where) {
  const asked = {
    ...(q != null && { q }),
    ...(sort != null && { sort: { field: sort.replace(SORT_DIR, ''), dir: SORT_DIR.exec(sort)[1] } }),
    ...(limit != null && { limit: Number(limit) }),
  };
  return whole ? { buy: 'whole', ...(where.length > 0 && { where }), ...asked } : { buy: 'rows', where, ...asked };
}

const SELLER_DIFFERS = { ok: false, code: 'SELLER_DIFFERS', message: 'Junction41 answered with the dataset of another seller than the one you asked for, so nothing was ordered. Try again later. If it happens again, tell support.' };

/**
 * The dataset as Junction41 lists it now. Everything that is bought comes in here, also when it is read again: its seller gets
 * the money, so another one's is refused, and so is another dataset.
 * @param {{isSkill?: boolean}} [o] - a skill is sold like a dataset, and Junction41 lists it apart
 * @returns {Promise<{ok: true, record: object} | {ok: false, code: string, message: string}>}
 */
async function readDataset(client, seller, id, { isSkill = false } = {}) {
  if (isSkill) return require('../../../src/skills/get').readForSale(client, { seller, id });
  const notForSale = { ok: false, code: 'DATASET_NOT_FOUND', message: `This seller has no dataset ${id} for sale. \`j41-dispatcher listings --kind data\` lists what is.` };
  let record;
  try {
    record = await client.getDataset(seller, id);
  } catch (e) {
    if (e && (e.statusCode === 404 || e.code === 'DATASET_NOT_FOUND')) return notForSale;
    throw e;
  }
  if (record?.datasetId !== id) return notForSale;
  if (!I_ADDRESS_RE.test(seller) || record.seller !== seller) {
    return SELLER_DIFFERS;
  }
  return { ok: true, record };
}

/**
 * Which dataset a hire buys, and what it asks, before anything is signed. The dataset is the one --dataset names (read
 * with getDataset, so the field types are the seller's), or, with no --dataset, the seller's one `default` dataset
 * (chooseDataset: no auto-pick of a catalog dataset). The `default` dataset keeps the legacy terms (--color/--kind/
 * --taste/--q, bytes unchanged); a catalog dataset takes a question, and is bought by dataset-sale-buyer.js. Refusals
 * carry Junction41's codes where it has one.
 * @param {{client: {getDataset:Function, getDatasets:Function}, seller:string, dataset?:string, where?:string[],
 *   newSince?:string, q?:string, sort?:string, limit?:string, whole?:boolean, color?:string, kind?:string, taste?:string}} o
 */
async function planDatasetHire(o = {}) {
  const { client, seller } = o;
  const where = Array.isArray(o.where) ? o.where : [];
  let record;
  const named = o.dataset != null && o.dataset !== '';
  if (named) {
    const id = String(o.dataset);
    if (!DATASET_ID_RE.test(id)) return refused(`--dataset ${id} is not a dataset id (lower-case letters, digits and -, at most 48).`);
    const read = await readDataset(client, seller, id, { isSkill: Boolean(o.skill) });
    if (!read.ok) return read;
    record = read.record;
  } else {
    const resp = await client.getDatasets({ seller, limit: 100 });
    const chosen = chooseDataset({
      datasets: resp && resp.data,
      hasMore: !!(resp && resp.nextCursor),
      catalogState: resp && resp.sellerCatalogState,
    });
    if (!chosen.ok) return chosen;
    record = chosen.record;
    if (record.seller !== seller) return SELLER_DIFFERS;
  }
  const datasetId = record.datasetId;

  if (datasetId === DEFAULT_DATASET_ID) {
    if (where.length || o.sort != null || o.limit != null || o.whole || o.newSince != null) {
      return refused('The legacy dataset (default) is filtered with --color/--kind/--taste/--q, not --where, --new-since, --sort, --limit or --whole.');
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
    return refused(`Dataset ${datasetId} takes --where field:op:value, --q, --sort and --limit, or --whole. --color/--kind/--taste are for the legacy dataset (default) only.`);
  }
  const parsed = parseWhereFlags(where, record.fields);
  if (!parsed.ok) return parsed;
  const since = o.newSince == null ? { ok: true, where: [], notes: [] } : conditionSince(o.newSince, record.fields);
  if (!since.ok) return since;
  // An empty variable in a script would buy every row.
  if (o.q === '') return refused('--q is empty. Leave it out to buy without it.');
  if (o.sort != null && !SORT_DIR.test(o.sort)) return refused(`--sort ${o.sort}: write field:asc or field:desc.`);
  const checked = checkQuestion(questionFrom(o, [...parsed.where, ...since.where]), record.fields);
  if (!checked.ok) return refused(checked.message);
  return { ok: true, record, datasetId, named, version: 2, question: checked.question, notes: [...parsed.notes, ...since.notes] };
}

/**
 * The line that a buyer signs for a dataset hire: the line of every hire (J41-JOB), with the hash of the terms in it. It is
 * built here, from the order. Junction41's own is held against it first, without the terms: those don't go to
 * GET /v1/jobs/message/request.
 * @param {{client: object, sellerVerusId: string, description: string, amount: number, currency: string, sovguardEnabled: boolean}} order
 */
async function hireLine({ client, sellerVerusId, description, amount, currency, sovguardEnabled }, datasetTermsHash, now) {
  const order = { sellerVerusId, description, amount, currency, sovguardEnabled, timestamp: Math.floor(now() / 1000) };
  const served = await client.getJobRequestMessage(order);
  const other = jobRequestDifference(buildJobRequestMessage(order), served && served.message);
  if (other) {
    throw refusal('HIRE_TEXT_DIFFERS', `The text that Junction41 gave to sign isn't the one for this order, so nothing was signed. It differs in: ${other}. Try again later. If it happens again, tell support.`);
  }
  const message = buildJobRequestMessage({ ...order, datasetTermsHash });
  if (!parseJobRequestMessage(message)) {
    throw refusal('HIRE_LINE_UNCLEAR', 'The text of this order could be read in two ways, so nothing was signed. Use another --description.');
  }
  return { timestamp: order.timestamp, message };
}

/**
 * SovGuard reads the chat of a hire only where the seller's listing says yes: such a listing takes no hire without it. An order always
 * says which, because Junction41 takes one that doesn't for a yes.
 */
const hasSovguard = async (client, serviceId) => (await client.getService(serviceId)).sovguard === true;

/**
 * The hire of a `default` dataset. The filter is datasetTerms on POST /v1/jobs, never on GET /v1/jobs/message/request, and
 * its hash is in the signed line: SHA-256 of the JCS terms, the legacy filter with the server version v:1. With `facts` (order-facts.js) it is a
 * whole order.
 */
async function createDatasetHire({
  agent,
  key,
  sellerVerusId,
  description,
  amount,
  currency,
  serviceId,
  terms,
  buyer = null,
  facts = null,
  now = Date.now,
}) {
  const { posted: datasetTerms, hash } = hireTerms(terms || {});
  if (facts) {
    const { line } = newOrder({ from: buyer, facts, words: description, amount, currency: currency || agent.defaultCurrency, sovguardToBuyer: null, now: Math.floor(now() / 1000), saleTermsHash: hash });
    return agent.client.createHireV1({ line, words: description, signature: await key.signMessage(line), datasetTerms });
  }
  const order = { sellerVerusId, description, amount, currency: currency || agent.defaultCurrency, sovguardEnabled: await hasSovguard(agent.client, serviceId) };
  const { timestamp, message } = await hireLine({ client: agent.client, ...order }, hash, now);
  const signature = await key.signMessage(message);
  try {
    return await agent.client.createJob({
      ...order,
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

/** What DATASET_TERMS_USE_FLAGS says, for the legacy dataset. Of a catalog dataset, Junction41 says it. */
const TERMS_USE_FLAGS = 'Put color, kind, taste, and q on --color/--kind/--taste/--q. --description is only a label.';

module.exports = {
  I_ADDRESS_RE,
  parseWhereFlags,
  readDataset,
  planDatasetHire,
  hasSovguard,
  hireLine,
  createDatasetHire,
  TERMS_USE_FLAGS,
};
