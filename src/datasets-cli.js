'use strict';
/**
 * `j41-dispatcher datasets publish|list <agent-id>` (stage 2A Task 7, design 2026-12-15 §3.1, §3.5).
 *
 * publish: make a copy of each edition that the agent's agent-config.json `datasets` names (dataset-editions.js), build
 * the catalog from the copies, write it where the door serves it (datasets/catalog.json in the agent's directory),
 * snapshot the identity as read, and write the catalog's sha256 into the identity's one dataset entry through
 * planCatalogWrite (one identity update: read, merge, write; every other entry and key carried). The transaction is
 * decoded before the broadcast and must name this hash in that entry. Then J41 is asked to re-read the identity; it
 * fetches the catalog from the door and checks the hash. One bad record refuses the whole catalog, so everything is
 * checked before the identity is read, at last by J41 itself (askJunction41). A publish of the same agent's datasets that
 * runs already is waited for.
 *
 * Order and failure (the chain wins): the door must serve bytes whose hash the chain names. The new catalog is
 * written before the identity update, so it is served the moment the update lands. A failure before the broadcast
 * puts the previous bytes back (the chain still names their hash). A failed broadcast keeps the new bytes, because it
 * may have landed; a rerun finds the hash on chain and writes nothing, or writes it. What the catalog on disk names is
 * published; an edition that was only copied is not, and its number may still stand for another file. editions.json,
 * which remembers the numbers, is written before the catalog and put back with it. One of the two that is broken counts
 * as none: it is put aside, and the publish makes it again.
 *
 * list: the local datasets and whether each is published as it is now, the bytes served, the last publish, the hash on
 * chain, and J41's state (GET /v1/me/datasets/catalog). It makes no copies.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const P = require('./verus-primitives');
const { DATA_DESCRIPTOR_KEY } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const { readDatasetsConfig, catalogPathFor, STANDARD_FIELD_LINES } = require('./data-setup');
const { buildCatalog, hasPackage } = require('./dataset-catalog');
const {
  buildEdition, readEdition, copyWithoutFile, whatIsPublished, publishedEditions, editionsToRemember, stillOnSale, editionsRecordPath, checkNewSaltKey, makeSaltKey,
  saltKeyPath, ifThere, toNext, pruneEditions, removeLeftovers, asideName, removeTemporary, sameSource, sourceOf, fieldsHash, catalogTrouble,
} = require('./dataset-editions');
const { MAX_DATASET_BYTES } = require('./dataset-door');
const { MAX_SALE_BYTES } = require('@junction41/sovagent-sdk/sovdata');
const { LIMITS, WITHDRAWN_REASONS } = require('@junction41/sovagent-sdk/sovskills');
const {
  readOnChainServices, findOne, planCatalogWrite, datasetEntryOf, writeIdentityUpdate, refreshListing,
} = require('./onchain-listing');
const { identityInTx } = require('./identity-update');
const { valuesOf } = require('./key-names');
const offers = require('./offers');
const { acquireFileLock, releaseFileLock, DEFAULT_STALE_MS, DEFAULT_TIMEOUT_MS } = require('./file-lock');
const { writeFailureLines } = require('./listing-pause');
const { isRouteMissing } = require('./route-missing');
const { NOT_SOLD, soldModes, unsoldModes, soldText } = require('./contract-modes');
const { printableText } = require('./hire');
const { reviewSales } = require('./dataset-sale-files');
const { networkCurrency } = require('./wallet');

const sha256Hex = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

function fail(code, message, extra) {
  return { ok: false, code, message, ...(extra || {}) };
}

function readJsonOrNull(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

const publishedRecordPath = (agentDir) => path.join(agentDir, 'datasets', 'published.json');

/** Each file in one step, in their order, and none before there was room for all of them. */
function writeFiles(files) {
  const written = [];
  try {
    for (const [file, bytes] of files) {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      written.push([tmp, file]);
      fs.writeFileSync(tmp, bytes, { mode: 0o644 });
    }
    for (const [tmp, file] of written) fs.renameSync(tmp, file);
  } catch (e) {
    for (const [tmp] of written) fs.rmSync(tmp, { force: true });
    throw e;
  }
}

function readAgentConfig(agentDir) {
  const file = path.join(agentDir, 'agent-config.json');
  if (!fs.existsSync(file)) return fail('DATASETS_NONE', `There is no agent-config.json in ${agentDir}. Run data-setup first.`);
  try {
    return { ok: true, config: JSON.parse(fs.readFileSync(file, 'utf8')) };
  } catch (e) {
    return fail('DATASETS_CONFIG', `agent-config.json could not be read as JSON (${e.message}). Nothing was written.`);
  }
}

/** The datasets that agent-config.json declares, or a refusal. */
function declaredDatasets({ agentDir, agentConfig = null, forPublish = false }) {
  let config = agentConfig;
  if (!config) {
    const read = readAgentConfig(agentDir);
    if (!read.ok) return read;
    config = read.config;
  }
  const declared = readDatasetsConfig(config, agentDir);
  if (!declared.ok) return declared;
  if (!declared.declared) {
    return fail('DATASETS_NONE',
      'agent-config.json declares no datasets. Add a "datasets" list: [{"id", "file", "title", "description", "edition", "fields", '
      + `"price": {"currency", "amount"}}]. Two fields that buyers know, if your rows have them: ${STANDARD_FIELD_LINES.join(' ')} Nothing was written.`);
  }
  // While no contract is sold at all, terms offer nothing, and they don't hold up the data: its rows are sold without them.
  for (const d of forPublish && soldModes().length ? declared.datasets.filter((x) => x.status === 'active') : []) {
    const off = unsoldModes(d.contractTerms && d.contractTerms.modes);
    if (off.length) {
      return fail(NOT_SOLD, `The contract_terms of the dataset "${d.id}" name ${off.join(' and ')}. ${soldText()} Use "modes": ["pass"] `
        + 'with "termOptions": [{"days": 30, "passPrice": "10"}] and a "fairUse" with "dailyUnits". Nothing was written.');
    }
  }
  return declared;
}

const recordOf = (d, copy) => ({
  datasetId: d.id, title: d.title, description: d.description, kind: d.kind, rows: copy.rows, bytes: copy.bytes, fields: d.fields,
  pricing: d.price, wholePrice: d.wholePrice, contractTerms: d.contractTerms, fileName: d.fileName, mediaType: d.mediaType, status: d.status,
  edition: { number: d.edition, date: copy.date, sha256: copy.sha256, rowsRoot: copy.rowsRoot },
  ...(d.kind === 'package' && { free: d.free, format: d.format, licence: d.licence, needs: d.needs, filesSha256: copy.filesSha256 }),
});

/** The catalog's keys, as agent-config.json calls them. */
const CONFIG_KEYS = { pricing: 'price', wholePrice: 'whole_price', contractTerms: 'contract_terms', fileName: 'file_name', mediaType: 'media_type' };

/** buildCatalog, its refusal in the seller's words: the dataset by its id, and the keys by the names they have in the config. */
function catalogFor(datasets, records) {
  try {
    return { ok: true, ...buildCatalog(records) };
  } catch (e) {
    if (!e || !e.code) throw e;
    const said = String(e.detail || e.message)
      .replace(/^datasets\[(\d+)\]/, (at, i) => (datasets[i] ? `"${datasets[i].id}"` : at))
      .replace(/\b(pricing|wholePrice|contractTerms|fileName|mediaType)\b/g, (key) => CONFIG_KEYS[key]);
    return fail('CATALOG_INVALID', `The catalog would be refused (${e.code}): ${said}. Nothing was published.`, { catalogCode: e.code });
  }
}

const summaryOf = (d, copy) => ({
  id: d.id, file: d.file, kind: d.kind, edition: d.edition, date: copy.date, rows: copy.rows, bytes: copy.bytes, status: d.status,
  price: d.price, wholePrice: d.wholePrice, ...(d.free && { free: true }),
});

/** A dataset's record as far as it is known before there is a copy: whatever its content, the rest must be right. */
const recordBefore = (d, size) => recordOf(d, {
  date: '2026-01-01', sha256: '0'.repeat(64),
  ...(d.kind === 'rows' ? { rows: 1, bytes: 1, rowsRoot: '0'.repeat(64) } : { rows: 0, bytes: size, filesSha256: '0'.repeat(64) }),
});

/**
 * The most bytes that a dataset may have in a copy, and what is said of one with more. Null when there is no limit. 2B
 * final fix wave (I1): one sold by contract has at most MAX_DATASET_BYTES (32 MB), what a contract query reads well inside
 * its 20 s. Both are the catalog's own rules too, whatever the status.
 */
function limitOf(d) {
  if (d.contractTerms !== undefined) {
    return { maxBytes: MAX_DATASET_BYTES, refusal: () => fail('DATASET_TOO_LARGE_FOR_CONTRACTS',
      `The dataset "${d.id}" (${d.file}) is too large: a dataset with contract_terms is at most ${MAX_DATASET_BYTES} bytes `
      + `(${MAX_DATASET_BYTES / (1024 * 1024)} MB), what one contract query reads. Remove its contract_terms, or split it. Nothing was published.`) };
  }
  if (d.wholePrice === undefined && d.kind !== 'package') return null;
  const maxBytes = d.kind === 'package' ? LIMITS.packedBytes : MAX_SALE_BYTES;
  return { maxBytes, refusal: () => catalogFor([d], [{ ...recordBefore(d, 1), bytes: maxBytes + 1 }]) };
}

/** What is said of catalog.json or editions.json when it is broken, before a publish makes it again. */
const brokenLine = ({ file, why }) => `${file} can't be read (${why}). Publishing makes a new one and keeps this one beside it. If you have a backup of it, put that back first: `
  + 'without it, orders at an earlier price or for an earlier edition are declined.';

/** From this size on, making a copy takes long enough to be announced. */
const LARGE_FILE = 20 * 1024 * 1024;

/**
 * The copies and the catalog, while the publish lock is held. Nothing that a buyer sees changes. With `newRowKey` a lost
 * row-salt.key is replaced first. A preview of that stops before it: without the key there is no root and no catalog.
 */
async function makeCatalog({ agentDir, datasets, now, say, newRowKey = false, isPreview = false }) {
  let known;
  try { known = whatIsPublished(agentDir, { withoutBroken: true }); } catch (e) {
    return fail('DATASETS_NOT_READ', `${e.path} can't be read at the moment (${e.check || e.code}): this computer had too much to do at once. Nothing was published. Try again.`);
  }
  if (isPreview) for (const file of known.broken) say(`⚠️  ${brokenLine(file)}`);
  const published = publishedEditions(agentDir, known);
  const files = datasets.map((d) => {
    try {
      const st = fs.statSync(d.file);
      return st.isFile() ? st : null;
    } catch {
      return null;
    }
  });
  // First: without its file, a dataset that needs a new key can only be taken out.
  if (newRowKey) checkNewSaltKey(agentDir, published, datasets.map((d, i) => ({ ...d, isGone: files[i] === null })));
  const sizes = datasets.map((d, i) => {
    if (files[i]) return files[i].size;
    const { bytes } = copyWithoutFile(agentDir, d, published.get(d.id), d.file);
    say(`The file of the retired dataset "${d.id}" is gone: its copy of edition ${d.edition} is published as it is.`);
    return bytes;
  });
  // So that a price out of range is not said after minutes of copying.
  const early = catalogFor(datasets, datasets.map((d, i) => recordBefore(d, sizes[i])));
  if (!early.ok) return early;

  if (newRowKey) {
    if (isPreview) return { ok: true, newRowKey: saltKeyPath(agentDir), datasets: datasets.map((d) => summaryOf(d, {})) };
    const kept = makeSaltKey(agentDir);
    say(`Made a new ${saltKeyPath(agentDir)}. Save a copy of it beside keys.json.${kept ? ` What was there is kept as ${kept}.` : ''}`);
  }

  removeTemporary(agentDir);
  const copies = [];
  for (const [i, d] of datasets.entries()) {
    if (sizes[i] >= LARGE_FILE) say(`Reading the dataset "${d.id}" (${Math.round(sizes[i] / (1024 * 1024))} MB). This can take a minute.`);
    const limit = limitOf(d);
    let copy;
    try {
      copy = await buildEdition({ agentDir, dataset: d, now, published, maxBytes: limit ? limit.maxBytes : undefined });
    } catch (e) {
      if (e && e.code === 'DATASET_COPY_LIMIT') return limit.refusal();
      if (e && /^DATASET_/.test(e.code)) throw e;
      const named = e && e.path && !String(e.message).includes(e.path) ? ` (${e.path})` : '';
      return fail('DATASET_COPY_FAILED', `The copy of the dataset "${d.id}" could not be made: ${(e && e.message) || e}${named}. Nothing was published.`);
    }
    // One that was there already may be from before the dataset had this limit.
    if (limit && copy.bytes > limit.maxBytes) return limit.refusal();
    copies.push(copy);
  }
  const records = datasets.map((d, i) => recordOf(d, copies[i]));
  const built = catalogFor(datasets, records);
  if (!built.ok) return built;
  return { ok: true, bytes: built.bytes, hash: built.hash, records, known, withoutFile: datasets.filter((_, i) => !files[i]).map((d) => d.id), datasets: datasets.map((d, i) => summaryOf(d, copies[i])) };
}

/** makeCatalog, with a refusal of dataset-editions.js as its answer. */
async function copiesAndCatalog(options) {
  try {
    return await makeCatalog(options);
  } catch (e) {
    if (!e || typeof e.code !== 'string') throw e;
    return /^DATASET_/.test(e.code) ? fail(e.code, e.message) : fail('DATASET_COPY_FAILED', `The datasets could not be copied: ${e.message}. Nothing was published.`);
  }
}

/** One publish of an agent's datasets at a time, from the first copy to the last word about the transaction. */
async function withPublishLock(agentDir, timeoutMs, work) {
  const lockPath = path.join(agentDir, 'datasets', '.publish.lock');
  const lock = await acquireFileLock(lockPath, { timeoutMs, staleMs: Math.min(DEFAULT_STALE_MS, Math.floor(timeoutMs / 2)) });
  if (!lock) {
    let holder = null;
    try { holder = parseInt(fs.readFileSync(lockPath, 'utf8'), 10); } catch { /* released just now */ }
    return fail('DATASETS_PUBLISH_BUSY', `Another datasets publish of this sovagent is running${holder ? ` (process ${holder})` : ''}. Wait for it to finish; nothing was written. `
      + `If no other datasets publish of it is running, one was stopped and left its lock: then delete ${lockPath} and try again.`);
  }
  try {
    return await work();
  } finally {
    releaseFileLock(lockPath, lock);
  }
}

/**
 * The catalog that the agent's declared datasets make right now, from finished copies of their editions: every file must
 * be readable, and the catalog's validator must accept the result. Reads no identity and publishes nothing.
 * `forPublish`: contract_terms naming a mode that is not sold now (contract-modes.js) are refused; a retired dataset's are
 * not, since nobody can buy it. `say` is told of a copy that takes long. `newRowKey`: only whether a publish may make a new
 * row-salt.key; the answer has its path as `newRowKey`, and no bytes, hash, rows or sizes.
 * @returns {Promise<{ok:true, bytes:Buffer, hash:string, datasets:Array<{id, file, kind, edition, date, rows, bytes, status, price?, wholePrice?}>}
 *   | {ok:true, newRowKey:string, datasets:Array<{id, file, kind, edition, status, price?, wholePrice?}>} | {ok:false, code:string, message:string}>}
 */
async function buildLocalCatalog({
  agentDir, agentConfig = null, forPublish = false, newRowKey = false, now = () => new Date(), lockTimeoutMs = DEFAULT_TIMEOUT_MS, say = () => {},
} = {}) {
  const declared = declaredDatasets({ agentDir, agentConfig, forPublish });
  if (!declared.ok) return declared;
  return withPublishLock(agentDir, lockTimeoutMs, () => copiesAndCatalog({ agentDir, datasets: declared.datasets, now, say, newRowKey, isPreview: true }));
}

/** A contentmultimap value as verusd shows it: a DataDescriptor decoded, else the hex as it is. */
function decodeValue(value) {
  if (typeof value !== 'string') return value;
  try {
    const u = new P.VdxfUniValue();
    u.fromBuffer(Buffer.from(value, 'hex'));
    const o = u.toJson();
    return o && o[DATA_DESCRIPTOR_KEY] ? o : value;
  } catch {
    return value;
  }
}

/**
 * The services entry of that name in a built identity update, as the chain will hold it. null when it cannot be read
 * (the caller refuses then). For a seller who has offers (`identityData`: what the update is built on) it is the offer that this update writes, alone:
 * whatever stood there before says nothing about it.
 */
function entryInTx(txHex, network, entryName, identityData) {
  let identity;
  try {
    identity = identityInTx(txHex, network).toJson();
  } catch {
    return null;
  }
  const contentmultimap = Object.fromEntries(Object.entries(identity.contentmultimap || {}).map(([key, values]) => [key, values.map(decodeValue)]));
  const content = offers.hasMoved(identityData) ? offers.contentOf({ since: 1, block: 1, parent: identity.parent, network }, valuesOf(identity, 'listing.offer', network) ?? []) : undefined;
  const read = readOnChainServices({ identity: { ...identity, contentmultimap }, content });
  if (!read.ok || !read.present) return null;
  const found = findOne(read.all, entryName);
  return found.ok && found.index >= 0 ? read.all[found.index] : null;
}

function snapshotIdentity(agentDir, identityData, now) {
  const stamp = now().toISOString().replace(/[:.]/g, '-');
  const dir = path.join(agentDir, 'snapshots');
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  // Never over an earlier snapshot: a second one in the same millisecond gets a suffix.
  for (let n = 0; ; n++) {
    const file = path.join(dir, `identity-${stamp}${n ? `-${n}` : ''}.json`);
    try {
      fs.writeFileSync(file, JSON.stringify(identityData, null, 2), { mode: 0o600, flag: 'wx' });
      return file;
    } catch (e) {
      if (!(e && e.code === 'EEXIST') || n >= 99) throw e;
    }
  }
}

// The name of a dataset entry publish creates when the identity has none and --entry names none.
const DEFAULT_ENTRY_NAME = 'Datasets';

/**
 * The price of a dataset entry publish creates (coordinator ruling 2026-12-15). J41's indexer drops an entry with no
 * valid price, and listing pages show the entry's price; J41 prices each named catalog dataset from the catalog and
 * ignores this one. So: the FIRST catalog dataset's price and currency, then each other currency the catalog's datasets
 * use (once, in catalog order, at the first such dataset's price) as accepted currencies. A dataset's price here is its
 * price per row, or the price of the whole when it has no other (`per` says which). `override` ({amount, currency?},
 * from --entry-price/--entry-currency) replaces the primary price; its currency defaults to the first dataset's. null
 * when there is nothing to take a price from (an empty catalog and no override). Where all are free, the entry says 0 in `coin`.
 * @returns {{from:string, per?:'row'|'whole'|'free', amount:string, currency:string, pricing:Array<{currency, amount}>} | null}
 */
function entryPricingFor(datasets, override = null, coin = null) {
  const list = (Array.isArray(datasets) ? datasets : [])
    .map((d) => ({ id: d.id, per: d.price ? 'row' : 'whole', price: d.price || d.wholePrice })).filter((d) => d.price);
  const byCurrency = [];
  for (const d of list) {
    if (!byCurrency.some((c) => c.currency === d.price.currency)) byCurrency.push({ currency: d.price.currency, amount: String(d.price.amount) });
  }
  let primary;
  let from;
  let per = {};
  if (override && override.amount != null) {
    const currency = override.currency || (list[0] && list[0].price.currency);
    if (!currency) return null;
    primary = { currency: String(currency), amount: String(override.amount) };
    from = 'flags';
  } else {
    const free = list.length === 0 && coin && (datasets || []).find((d) => d.free);
    if (free) return { from: free.id, per: 'free', amount: '0', currency: coin, pricing: [{ currency: coin, amount: '0' }] };
    if (list.length === 0) return null;
    primary = { currency: list[0].price.currency, amount: String(list[0].price.amount) };
    from = list[0].id;
    per = { per: list[0].per };
  }
  const pricing = [primary, ...byCurrency.filter((c) => c.currency !== primary.currency)];
  return { from, ...per, amount: primary.amount, currency: primary.currency, pricing };
}

/** How long Junction41 may take to say what it thinks of a catalog. */
const CHECK_TIMEOUT_MS = 30_000;
/** And how many of its reasons are shown: a screenful. */
const MAX_REASONS = 20;

/** What `work` gives, or an error when that takes longer. */
async function within(ms, work) {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`no answer within ${ms / 1000} s`)), ms); });
  try { return await Promise.race([work(), late]); } finally { clearTimeout(timer); }
}

/**
 * What Junction41 says of this catalog before its hash goes on chain. It remembers every edition that it ever accepted,
 * and this computer may not: a lost or an old `datasets` folder, or only the key put back on a new one. One wrong number
 * in a catalog on chain takes all of the seller's datasets off sale until the next update.
 * It only saves the seller a useless update, so without an answer the publish goes on as if nobody had been asked.
 * @param {{client?: object, signIn?: () => Promise<object>, bytes: Buffer, withoutFile?: string[], timeoutMs?: number}} o - the
 *   client, or how to get one; `withoutFile`, the datasets that are published from their copy: none can have another number
 * @returns {Promise<{refused?: {ok: false, code, message, refusals}, unasked?: string}>} `unasked` is the line to say
 */
async function askJunction41({ client = null, signIn = async () => client, bytes, withoutFile = [], timeoutMs = CHECK_TIMEOUT_MS }) {
  let answer;
  let why = 'its answer could not be read';
  try {
    answer = await within(timeoutMs, async () => (await signIn()).checkMyDatasetCatalog(bytes, { timeoutMs }));
  } catch (e) {
    why = isRouteMissing(e) ? 'this Junction41 has no such check yet' : printableText((e && e.message) || e, 200);
  }
  if (answer && answer.ok === true) return {};
  if (!answer || answer.ok !== false) {
    return { unasked: `Junction41 could not check this catalog beforehand: ${why}. If it refuses the published one, datasets list says why.` };
  }
  const refusals = (Array.isArray(answer.refusals) ? answer.refusals : []).filter((f) => f && typeof f === 'object');
  const lines = refusals.slice(0, MAX_REASONS).map((f) => {
    const text = printableText(f.message, 400);
    if (typeof f.datasetId !== 'string') return `${printableText(f.code, 40)}: ${text}`;
    const ways = [];
    if (withoutFile.includes(f.datasetId)) ways.push('take it out, or put its file back');
    if (Number.isSafeInteger(f.useEdition)) ways.push(`set "edition": ${f.useEdition}`);
    return `"${printableText(f.datasetId, 48)}": ${ways.length > 0 ? `${ways.join(' and ')} (${text})` : text}`;
  });
  if (refusals.length > MAX_REASONS) lines.push(`and ${refusals.length - MAX_REASONS} more`);
  const isForgotten = refusals.some((f) => typeof f.datasetId === 'string');
  return { refused: fail('CATALOG_WOULD_BE_REFUSED', [
    `Junction41 would refuse this catalog, and then none of its datasets would be for sale. Nothing was sent and nothing was published.${isForgotten ? ' Change in agent-config.json:' : ''}`,
    ...(lines.length ? lines : ['Junction41 gave no reason.']).map((line) => `  ${line}`),
    ...(isForgotten ? ['If there is a newer copy of the datasets folder, with row-salt.key and editions.json, put that back first: the numbers may then be right as they are.'] : []),
  ].join('\n'), { refusals }) };
}

/** What this program does when Junction41 finds a seller's data wrong. Junction41 says it with its numbers, once a dataset is for sale. */
const IF_WRONG = 'If a buyer disputes an order and Junction41\'s check shows that the data isn\'t what you sold, this program sends the right data, once, in the time that Junction41 gives. If it doesn\'t come, or is wrong again, you owe the buyer the whole price back, and can\'t sell until it is returned.';

/** The line for a seller, before they publish: what they agree to if their data is wrong. As buyers read it, if Junction41 answers. */
async function ifWrongLine(client, timeoutMs = CHECK_TIMEOUT_MS) {
  let text = null;
  try {
    const { data } = await within(timeoutMs, async () => client.getDatasets({ limit: 20 }));
    text = printableText(data.find((d) => d.ifBad?.text).ifBad.text, 1000);
  } catch { /* no dataset is for sale yet, or no answer */ }
  return text || IF_WRONG; // both begin with "If"
}

/**
 * Publish the agent's dataset catalog (see the file comment). `entryName` names the dataset entry (default: the
 * identity's one dataset entry, else a new one named DEFAULT_ENTRY_NAME). A new entry is priced by entryPricingFor;
 * `entryPrice` ({amount, currency?}) overrides that price. An existing entry's price is never changed.
 * `listingType` is 'dataset' only for an agent known to be a data agent: J41 reads an entry that states no type as the
 * listing's type, and the old SDK serializer wrote no type, so on any other agent an untyped entry is a labour (or
 * other) service and is never taken for the dataset entry. `newRowKey`: a lost row-salt.key is replaced by a new one.
 * `warn` is told, before anything is sent, when Junction41 could not be asked about the catalog. `sellerKind`: skill or data, and each
 * sells only its own.
 */
async function runDatasetsPublish(options) {
  const { agentDir, agentConfig = null, lockTimeoutMs = DEFAULT_TIMEOUT_MS } = options;
  const declared = declaredDatasets({ agentDir, agentConfig, forPublish: true });
  if (!declared.ok) return declared;
  return withPublishLock(agentDir, lockTimeoutMs, () => publishDatasets({ ...options, datasets: declared.datasets }));
}

/** What a seller of this kind can't have in their catalog, or null: skills are sold by an account of their own. */
function wrongForKind(datasets, sellerKind) {
  const wrong = sellerKind && datasets.find((d) => (d.kind === 'package') !== (sellerKind === 'skill'));
  if (!wrong) return null;
  return fail('DATASET_WRONG_KIND', wrong.kind === 'package'
    ? `"${wrong.id}" is a skill, and skills are sold by a sovagent of their own: j41-dispatcher setup <id> <name> --kind skill. Nothing was published.`
    : `"${wrong.id}" is no skill, and a sovagent of kind skill sells only skills. Sell data with one of kind data. Nothing was published.`);
}

/** Whether Junction41 reads a catalog with skills. No answer is a no: one that doesn't would take everything in it off sale. */
const skillsAreThere = (client) => require('@junction41/sovagent-sdk/dist/backend-features.js').hasFeature(client.getBaseUrl?.() ?? client.baseUrl, 'skills-v1');

async function publishDatasets({
  client, key, verusId, agentDir, datasets, sellerKind = null, hasSkills = () => skillsAreThere(client),
  entryName = null, entryPrice = null, listingType = null, newRowKey = false,
  expiryForIdentity, now = () => new Date(), say = () => {}, warn = () => {}, checkTimeoutMs,
}) {
  const wrongKind = wrongForKind(datasets, sellerKind);
  if (wrongKind) return wrongKind;
  if (hasPackage(datasets) && !await hasSkills()) return fail('SKILLS_NOT_THERE', 'This Junction41 has no skills yet, or didn\'t answer. Nothing was published. Try again later.');
  const local = await copiesAndCatalog({ agentDir, datasets, now, say, newRowKey });
  if (!local.ok) return local;
  const { refused, unasked } = await askJunction41({ client, bytes: local.bytes, withoutFile: local.withoutFile, timeoutMs: checkTimeoutMs });
  if (refused) return refused;
  if (unasked) warn(unasked);
  const entryPricing = entryPricingFor(local.datasets, entryPrice, networkCurrency(key.network));
  const catalogPath = catalogPathFor(agentDir);
  const { known } = local;
  const isBroken = (file) => known.broken.some((b) => b.file === file);
  // The catalog first: with the numbers behind it, one that is on sale could be given to another content.
  let before;
  try { before = [catalogPath, editionsRecordPath(agentDir)].map((file) => [file, isBroken(file) ? null : ifThere(() => fs.readFileSync(file))]); } catch (e) {
    return fail('CATALOG_NOT_WRITTEN', `What was published before can't be read (${e.message}). Nothing was published.`);
  }
  const aside = []; // the files that are broken: [where it is kept, where it was]
  let wrote = false;
  let attempted = false;
  let snapshotPath = null;
  let chosen = null;
  if (known.broken.length > 0 || !before[0][1] || !before[0][1].equals(local.bytes)) {
    try {
      const numbers = JSON.stringify(editionsToRemember(agentDir, local.records, now, known), null, 2);
      for (const { file } of known.broken) {
        const kept = asideName(file, now);
        fs.renameSync(file, kept);
        aside.push([kept, file]);
      }
      writeFiles([[editionsRecordPath(agentDir), numbers], [catalogPath, local.bytes]]);
    } catch (e) {
      for (const [kept, file] of aside) fs.renameSync(kept, file);
      return fail('CATALOG_NOT_WRITTEN', `The new catalog could not be written to ${path.dirname(catalogPath)} (${e.message}). Nothing was published.`);
    }
    wrote = true;
  }
  const broadcast = (...a) => { attempted = true; return client.broadcast(...a); };
  /** The whole client, and what is sent with it is noted here. */
  const io = new Proxy(client, { get: (its, name) => (name === 'broadcast' ? broadcast : typeof its[name] === 'function' ? its[name].bind(its) : its[name]) });
  const plan = (identityData) => {
    snapshotPath = snapshotIdentity(agentDir, identityData, now);
    let name = entryName;
    if (!name) {
      const found = datasetEntryOf(identityData, { listingType });
      if (!found.ok) return found;
      name = found.name || (hasPackage(datasets) ? 'Skills' : DEFAULT_ENTRY_NAME);
    }
    // Used only when no entry has that name (planCatalogWrite never reprices an existing entry).
    const newEntry = entryPricing ? { pricing: entryPricing.pricing } : null;
    chosen = planCatalogWrite(identityData, { entryName: name, catalogHash: local.hash, listingType, newEntry });
    const named = chosen.before && chosen.before.catalog;
    if (named && before[0][1] && named !== sha256Hex(before[0][1])) {
      writeFiles([[editionsRecordPath(agentDir), JSON.stringify(stillOnSale(agentDir, before[1][1], now), null, 2)]]);
    }
    return chosen;
  };
  // The built transaction must hold this hash in that entry, typed dataset; anything else is never broadcast.
  const checkedBuilder = async (args) => {
    const hex = await key.buildIdentityUpdate(args);
    const entry = entryInTx(hex, key.network, chosen.entryName, args.identityData);
    if (!entry || entry.catalog !== local.hash || entry.serviceType !== 'dataset') {
      const err = new Error(`The built identity update does not carry the catalog hash ${local.hash} in "${chosen.entryName}"; it was not broadcast.`);
      err.code = 'CATALOG_WRITE_MISMATCH';
      throw err;
    }
    return hex;
  };
  let written;
  try {
    written = await writeIdentityUpdate({
      client: io, key: { network: key.network, iAddress: key.iAddress, buildIdentityUpdate: checkedBuilder }, plan, expiryForIdentity,
    });
  } catch (e) {
    if (attempted && e.code !== 'CHANGED_MEANWHILE') {
      const extra = writeFailureLines(e).join(' ');
      return fail(e.code || 'BROADCAST_FAILED',
        `The identity update was sent but did not report success: ${e.message}. It may still land. The new catalog `
        + `stays served; rerun datasets publish (it writes nothing once the chain names ${local.hash}).${extra ? ` ${extra}` : ''}`);
    }
    const restoreError = wrote ? restore(before, aside) : null;
    wrote = false;
    const extra = writeFailureLines(e).join(' ');
    // Fix round 1 (M2): a restore that failed is said; the door serves the new bytes until the next publish.
    const unrestored = restoreError
      ? ` The previous catalog could not be put back (${restoreError}): the door serves ${catalogPath}, whose hash the chain does not name, until the next datasets publish.`
      : '';
    const refused = fail(e.code || 'ONCHAIN_WRITE_FAILED', `The catalog was not published: ${e.message}${extra ? ` ${extra}` : ''}${unrestored}`);
    return restoreError ? { ...refused, restoreError } : refused;
  }
  const prior = readJsonOrNull(publishedRecordPath(agentDir));
  let recordError = null;
  if (written.written || !prior || prior.hash !== local.hash) {
    try {
      const record = { hash: local.hash, entryName: chosen.entryName, txid: written.written ? written.txid : null, at: now().toISOString() };
      writeFiles([[publishedRecordPath(agentDir), JSON.stringify(record, null, 2)]]);
    } catch (e) {
      recordError = e;
    }
  }
  for (const [kept, file] of aside) warn(`${file} couldn't be read, so it was made again. What was there is kept as ${path.basename(kept)}.`);
  // The publish is done: an old copy that cannot be deleted now is deleted after the next one. Without the files of the
  // sales nobody knows what they still need.
  try { pruneEditions(agentDir, { now, keep: reviewSales(agentDir, now()).needed }); } catch { /* as it was */ }
  try { removeLeftovers(agentDir, now); } catch { /* as it was */ }
  const refresh = written.written ? await refreshListing(client, verusId) : {};
  if (recordError) {
    const how = written.written
      ? `The identity update was sent (${written.txid}), but the record of it`
      : 'The chain names this catalog, but the record of the publish';
    return fail('PUBLISH_NOT_RECORDED', `${how} could not be written to ${publishedRecordPath(agentDir)}: ${recordError.message}. Make room, and `
      + `${written.written ? 'once the update is confirmed ' : ''}run the same publish again: it writes only the record.`, { hash: local.hash, txid: written.txid });
  }
  return {
    ok: true,
    hash: local.hash,
    txid: written.txid,
    unchanged: !written.written,
    entryName: chosen.entryName,
    created: !!chosen.created,
    // What a created entry was priced from (said to the operator); null for an entry that already existed.
    entryPricing: chosen.created ? entryPricing : null,
    // --entry-price given for an entry that exists: publish never reprices it (fix round 1, M4; the CLI says so).
    entryPriceIgnored: !!entryPrice && !chosen.created,
    snapshotPath,
    catalogPath,
    datasets: local.datasets,
    ...refresh,
  };
}

/** Put the files back as they were, in their order, and those that were put `aside`. null when done; the reason when not (the caller says it). */
function restore(files, aside) {
  try {
    for (const [file, bytes] of files) {
      if (bytes) writeFiles([[file, bytes]]);
      else fs.rmSync(file, { force: true });
    }
    for (const [kept, file] of aside) fs.renameSync(kept, file);
    return null;
  } catch (e) {
    return (e && e.message) || String(e);
  }
}

/** What is still to do for a dataset before it is published as agent-config.json has it, or null. */
function datasetNote(d, { last, copy, source, unreadable }) {
  const isKept = !source && d.status === 'retired' && last && last.number === d.edition && copy && copy.sha256 === last.sha256;
  if (!source && !isKept) return `its file ${d.file} does not exist`;
  if (!last || d.edition > last.number) return `edition ${d.edition} is not published yet`;
  if (d.edition < last.number) return `edition ${last.number} is published already, so "edition" must be ${last.number} or more`;
  const changed = (what) => `its ${what} changed since edition ${d.edition} was published. To sell the new content, ${toNext(d.edition)}`;
  if (last.kind !== d.kind) return changed('kind');
  if (last.fieldsSha256 !== fieldsHash(d.fields)) return changed('fields');
  if (unreadable) return `the copy of edition ${d.edition} can't be read (${unreadable}), so it is not served. Look at the disk, and at who owns the folder datasets`;
  if (!copy || copy.sha256 !== last.sha256) return `the copy of edition ${d.edition} is missing or damaged, so it is not served. Publishing repairs it`;
  if (!source || sameSource(copy.source, source)) return null;
  const isAnother = copy.source && copy.source.path !== source.path;
  return `${isAnother ? `it names another file than edition ${d.edition} was copied from` : `its file was written again since edition ${d.edition} was copied`}. Publishing checks whether its content changed`;
}

/** The declared datasets and how they stand, from what is there: a list makes no copy. The hash only when all copies are. */
function listDeclared({ agentDir, agentConfig }) {
  const declared = declaredDatasets({ agentDir, agentConfig });
  if (!declared.ok) return { error: `${declared.code}: ${declared.message}`, datasets: [] };
  const early = catalogFor(declared.datasets, declared.datasets.map((d) => recordBefore(d, 1)));
  if (!early.ok) return { error: `${early.code}: ${early.message}`, datasets: declared.datasets.map((d) => summaryOf(d, {})) };
  let known;
  try { known = whatIsPublished(agentDir, { withoutBroken: true }); } catch (e) {
    return { error: `What was published can't be read at the moment (${e.message}). Try again.`, datasets: declared.datasets.map((d) => summaryOf(d, {})) };
  }
  const published = publishedEditions(agentDir, known);
  const broken = known.broken.map(brokenLine);
  const datasets = declared.datasets.map((d) => {
    const last = published.get(d.id);
    let copy = null;
    let unreadable = null;
    try { copy = readEdition(agentDir, d.id, d.edition); } catch (e) { unreadable = e.code; }
    let source;
    try { source = sourceOf(d.file, fs.statSync(d.file)); } catch { source = null; }
    const isSameFile = source ? copy && sameSource(copy.source, source) : copy && d.status === 'retired';
    const record = isSameFile ? recordOf(d, { ...copy, date: last && last.number === d.edition ? last.date : copy.date }) : null;
    return { record, shown: { ...summaryOf(d, copy || {}), note: datasetNote(d, { last, copy, source, unreadable }) } };
  });
  const shown = datasets.map((d) => d.shown);
  if (!datasets.every((d) => d.record)) return { broken, datasets: shown };
  const built = catalogFor(declared.datasets, datasets.map((d) => d.record));
  return built.ok ? { broken, hash: built.hash, datasets: shown } : { broken, error: `${built.code}: ${built.message}`, datasets: shown };
}

/** What `datasets list` shows; every part is read on its own and an error in one is said, not thrown. */
async function runDatasetsList({ client, agentDir, agentConfig = null, listingType = null }) {
  const out = { local: listDeclared({ agentDir, agentConfig }), served: null, published: null, chain: null, j41: null };
  try {
    const bytes = fs.readFileSync(catalogPathFor(agentDir));
    out.served = { hash: sha256Hex(bytes), bytes: bytes.length, trouble: catalogTrouble(agentDir, bytes) };
  } catch {
    out.served = null;
  }
  out.published = readJsonOrNull(publishedRecordPath(agentDir));
  try {
    const raw = await client.getIdentityRaw();
    const identityData = (raw && raw.data) || raw;
    const found = datasetEntryOf(identityData, { listingType });
    if (!found.ok) out.chain = { ok: false, error: `${found.code}: ${found.message}` };
    else if (!found.name) out.chain = { ok: true, entryName: null, catalog: null, status: null };
    else {
      const read = readOnChainServices(identityData);
      const entry = read.all[findOne(read.all, found.name).index];
      out.chain = {
        ok: true,
        entryName: found.name,
        catalog: typeof entry.catalog === 'string' ? entry.catalog : null,
        status: typeof entry.status === 'string' && entry.status ? entry.status : 'active',
      };
    }
  } catch (e) {
    out.chain = { ok: false, error: (e && e.message) || String(e) };
  }
  try {
    out.j41 = (await client.getMyDatasetCatalog()) || { state: null };
  } catch (e) {
    out.j41 = { error: (e && e.message) || String(e) };
  }
  return out;
}

/** One dataset in a list or a preview: what is sold, how much of it, and for how much. */
function datasetLine(d) {
  const price = [d.price && `${d.price.amount} ${d.price.currency} a row`, d.wholePrice && `${d.wholePrice.amount} ${d.wholePrice.currency} the whole`].filter(Boolean).join(', ');
  return [
    d.id,
    `edition ${d.edition}${d.date ? ` (${d.date})` : ''}`,
    d.bytes == null ? '' : `${{ file: 'a file', package: 'a skill' }[d.kind] ?? `${d.rows} rows`}, ${d.bytes} bytes`,
    d.free ? 'free' : price,
    d.status,
  ].filter(Boolean).join('  ');
}

/** Why Junction41 hides a skill, as its seller reads it. */
const HIDDEN = { unlawful: 'it breaks the law', dishonest: 'it doesn\'t say honestly what it is', private_person: 'it is about a private person', advertising: 'it only advertises something else' };
/** A skill of the catalog that nobody can have now, and why: `stopped` of Junction41's answer. */
function stoppedLine({ datasetId, why, reason, message, nextTryAt }) {
  const who = `⚠️  Nobody can have ${printableText(datasetId, 48)}`;
  const known = (words) => (Object.hasOwn(words, reason ?? '') ? words[reason] : null);
  switch (why) {
    case 'withdrawn': return [`${who}: it was withdrawn.`, known(WITHDRAWN_REASONS)].filter(Boolean).join(' ');
    case 'hidden': return `${who}: Junction41 hid it${known(HIDDEN) ? `, because ${known(HIDDEN)}` : ''}.`;
    case 'no_files': return [
      `${who} yet: Junction41 ${message ? `couldn't get the list of its files from this computer (${printableText(message, 200)})` : 'hasn\'t fetched the list of its files from this computer'}.`,
      ...(nextTryAt ? [`It tries again at ${printableText(nextTryAt, 40)}.`] : []), 'Keep the dispatcher running.',
    ].join(' ');
    default: return `${who} at the moment.`;
  }
}

function datasetsListLines(r, { agentId = '<agent-id>' } = {}) {
  const lines = [];
  const local = r.local || {};
  lines.push(`Datasets of ${agentId} (agent-config.json):`);
  if (local.error) lines.push(`  ⚠️  ${local.error}`);
  for (const line of local.broken || []) lines.push(`  ⚠️  ${line}`);
  for (const d of local.datasets || []) lines.push(`  ${datasetLine(d)}`);
  for (const d of (local.datasets || []).filter((x) => x.note)) lines.push(`  ⚠️  ${d.id}: ${d.note}.`);
  if (!local.error && (local.datasets || []).length === 0) lines.push('  (none declared)');
  if (local.hash) lines.push(`Catalog of these files: ${local.hash}`);
  lines.push(`Catalog served by the door: ${r.served ? r.served.hash : '(none)'}`);
  if (r.published) lines.push(`Last publish: ${r.published.hash} into "${r.published.entryName}"${r.published.txid ? ` (tx ${r.published.txid})` : ''} at ${r.published.at}`);
  else lines.push('Last publish: (none from this machine)');
  const chain = r.chain || {};
  if (!chain.ok) lines.push(`On chain: could not be read (${chain.error})`);
  else if (!chain.entryName) lines.push('On chain: no dataset entry');
  else lines.push(`On chain: "${chain.entryName}" (${chain.status}) names ${chain.catalog || 'no catalog (a legacy single dataset)'}`);
  const j41 = r.j41 || {};
  if (j41.error) lines.push(`Junction41: could not be asked (${printableText(j41.error, 160)})`);
  else {
    const shown = (value) => printableText(value, 64);
    lines.push(`Junction41: ${shown(j41.state || 'no catalog known')}${j41.verifiedHash ? `, verified ${shown(j41.verifiedHash)}` : ''}${j41.count != null ? `, ${shown(j41.count)} datasets` : ''}`);
    if (j41.lastError) lines.push(`  last error: ${printableText(j41.lastError, 400)}${j41.nextAttemptAt ? ` (next attempt ${shown(j41.nextAttemptAt)})` : ''}`);
    lines.push(...(j41.stopped ?? []).map(stoppedLine));
  }
  if (r.served && r.served.trouble) lines.push(`⚠️  ${r.served.trouble}`);
  if ((local.datasets || []).some((d) => d.note) || (local.broken || []).length > 0) lines.push(`Publish: j41-dispatcher datasets publish ${agentId} --yes`);
  else if (local.hash && chain.ok && local.hash !== chain.catalog) {
    lines.push(chain.catalog
      ? `The catalog of these files differs from the one on chain. Publish it: j41-dispatcher datasets publish ${agentId} --yes`
      : `These datasets are not yet published. Publish them: j41-dispatcher datasets publish ${agentId} --yes`);
  }
  if (chain.ok && chain.catalog && r.served && r.served.hash !== chain.catalog) {
    lines.push('⚠️  The door serves a catalog whose hash the chain does not name; Junction41 refuses it. Run datasets publish.');
  }
  return lines;
}

module.exports = {
  buildLocalCatalog, askJunction41, ifWrongLine, runDatasetsPublish, runDatasetsList, datasetsListLines, datasetLine, entryInTx, publishedRecordPath, entryPricingFor,
  DEFAULT_ENTRY_NAME,
};
