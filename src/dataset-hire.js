'use strict';

const { checkQuestion, firstSecondOf, isStandardField } = require('@junction41/sovagent-sdk/sovdata');
const { DATASET_ID_RE, DEFAULT_DATASET_ID, I_ADDRESS_RE, QUESTION_OPS } = require('./dataset-filter');
const { chooseDataset, printableText } = require('./hire');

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

/** A seller lists at most this many datasets, so their list ends. */
const MAX_DATASETS = 1000;
/** A seller's datasets as Junction41 lists them, always to the end, else the last page would say which one was looked for: { found, all, catalogState }. `isIt`: that one. */
async function datasetsOf(client, seller, isIt = () => false) {
  const all = [];
  for (let cursor; all.length < MAX_DATASETS;) {
    const { data, nextCursor, sellerCatalogState = null } = await client.getDatasets({ seller, ...(cursor && { cursor }), limit: 100 }) ?? {};
    const page = Array.isArray(data) ? data : [];
    all.push(...page);
    if (!nextCursor || page.length === 0) return { found: all.find(isIt) ?? null, all, catalogState: sellerCatalogState };
    cursor = nextCursor;
  }
  return { found: all.find(isIt) ?? null, all, catalogState: null };
}

/**
 * The dataset as Junction41 lists it now. Everything that is bought comes in here, also when it is read again: its seller gets
 * the money, so another one's is refused, and so is another dataset. It is taken out of the seller's whole list: asked for alone, Junction41 would
 * know which one is bought.
 * @param {{isSkill?: boolean}} [o] - a skill is sold like a dataset, and Junction41 lists it apart. Its list lacks what a buyer needs, so its page is read
 * @returns {Promise<{ok: true, record: object} | {ok: false, code: string, message: string}>}
 */
async function readDataset(client, seller, id, { isSkill = false } = {}) {
  if (isSkill) return require('./skills/get').readForSale(client, { seller, id });
  if (!I_ADDRESS_RE.test(seller)) return SELLER_DIFFERS;
  const { found: record } = await datasetsOf(client, seller, (d) => d?.datasetId === id);
  if (!record) return { ok: false, code: 'DATASET_NOT_FOUND', message: `This seller has no dataset ${id} for sale. \`j41-dispatcher listings --kind data\` lists what is.` };
  return record.seller === seller ? { ok: true, record } : SELLER_DIFFERS;
}

/** The one dataset of a seller without a catalog. Its order named a colour, a kind or a taste, and Junction41 could read it. Nobody can order so any more. */
const OLD_FORM = { ok: false, code: 'DATASET_OLD_FORM', message: 'This seller sells their data in the way from before, by --color, --kind or --taste, and an order for it could be read by Junction41. Every order is sealed now, so nothing was ordered. Ask the seller to publish it as a dataset with a price: j41-dispatcher datasets publish' };

/**
 * Which dataset a hire buys, and what it asks, before anything is signed: {ok, record, datasetId, question, notes}. The dataset is the one that --dataset names. Without it
 * nothing is picked: the answer names what this seller sells. It takes a question in the names and types of its own fields. Refusals carry Junction41's codes where it has one.
 * @param {{client: {getDatasets:Function}, seller:string, dataset?:string, where?:string[],
 *   newSince?:string, q?:string, sort?:string, limit?:string, whole?:boolean, color?:string, kind?:string, taste?:string}} o
 */
async function planDatasetHire(o = {}) {
  const { client, seller } = o;
  const where = Array.isArray(o.where) ? o.where : [];
  if (o.dataset == null || o.dataset === '') {
    if (legacyFlagsGiven(o)) return OLD_FORM;
    const { all, catalogState } = await datasetsOf(client, seller);
    const chosen = chooseDataset({ datasets: all, catalogState });
    return chosen.ok ? OLD_FORM : chosen;
  }
  const datasetId = String(o.dataset);
  if (datasetId === DEFAULT_DATASET_ID && !o.skill) return OLD_FORM;
  if (!DATASET_ID_RE.test(datasetId)) return refused(`--dataset ${datasetId} is not a dataset id (lower-case letters, digits and -, at most 48).`);
  const read = await readDataset(client, seller, datasetId, { isSkill: Boolean(o.skill) });
  if (!read.ok) return read;
  const { record } = read;

  if (legacyFlagsGiven(o)) {
    return refused(`Dataset ${datasetId} takes --where field:op:value, --q, --sort and --limit, or --whole. --color, --kind and --taste were for a dataset without a catalog.`);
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
  return { ok: true, record, datasetId, question: checked.question, notes: [...parsed.notes, ...since.notes] };
}

module.exports = {
  I_ADDRESS_RE,
  parseWhereFlags,
  readDataset,
  planDatasetHire,
};
