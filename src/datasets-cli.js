'use strict';
/**
 * `j41-dispatcher datasets publish|list <agent-id>` (stage 2A Task 7, design 2026-12-15 §3.1, §3.5).
 *
 * publish: build the catalog from the agent's agent-config.json `datasets` (every file counted), write it where the
 * door serves it (datasets/catalog.json in the agent's directory), snapshot the identity as read, and write the
 * catalog's sha256 into the identity's one dataset entry through planCatalogWrite (one identity update: read, merge,
 * write; every other entry and key carried). The transaction is decoded before the broadcast and must name this hash
 * in that entry. Then J41 is asked to re-read the identity; it fetches the catalog from the door and checks the hash.
 *
 * Order and failure (the chain wins): the door must serve bytes whose hash the chain names. The new catalog is
 * written before the identity update, so it is served the moment the update lands. A failure before the broadcast
 * puts the previous bytes back (the chain still names their hash). A failed broadcast keeps the new bytes, because it
 * may have landed; a rerun finds the hash on chain and writes nothing, or writes it.
 *
 * list: the local datasets and their catalog hash, the bytes served, the last publish, the hash on chain, and J41's
 * state (GET /v1/me/datasets/catalog).
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const P = require('verus-typescript-primitives');
const { DATA_DESCRIPTOR_KEY } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');
const { readDatasetsConfig, catalogPathFor } = require('./data-setup');
const { buildCatalog } = require('./dataset-catalog');
const { countDatasetRows, MAX_DATASET_BYTES } = require('./dataset-door');
const {
  SERVICES_KEY, readOnChainServices, findOne, planCatalogWrite, datasetEntryOf, writeIdentityUpdate, refreshListing,
} = require('./onchain-listing');
const { buildIdentityUpdateTx: guardedBuildIdentityUpdateTx, identityInTx } = require('./identity-update');
const { acquireFileLock, releaseFileLock, DEFAULT_STALE_MS, DEFAULT_TIMEOUT_MS } = require('./file-lock');
const { writeFailureLines } = require('./listing-pause');
const { NOT_SOLD, unsoldModes, soldText } = require('./contract-modes');

const sha256Hex = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

function fail(code, message, extra) {
  return { ok: false, code, message, ...(extra || {}) };
}

function publishedRecordPath(agentDir) {
  return path.join(agentDir, 'datasets', 'published.json');
}

function readJsonOrNull(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function writeFileAtomic(file, bytes, mode = 0o644) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, bytes, { mode });
  fs.renameSync(tmp, file);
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

/**
 * The catalog the agent's declared datasets make right now: every file must exist and be readable; the catalog
 * validator must accept the result. Reads no identity and writes nothing.
 * `forPublish`: contract_terms naming a mode that is not sold now (contract-modes.js) are refused; a retired dataset's are
 * not, since nobody can buy it. `datasets list` reads such terms as they are: they may be published already.
 * @returns {Promise<{ok:true, bytes:Buffer, hash:string, datasets:Array<{id, file, rows, bytes, status}>}
 *   | {ok:false, code:string, message:string}>}
 */
async function buildLocalCatalog({ agentDir, agentConfig = null, forPublish = false } = {}) {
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
      'agent-config.json declares no datasets. Add a "datasets" list: [{"id", "file", "title", "description", "fields", '
      + '"price": {"currency", "amount"}}]. Nothing was written.');
  }
  for (const d of forPublish ? declared.datasets.filter((x) => x.status === 'active') : []) {
    const off = unsoldModes(d.contractTerms && d.contractTerms.modes);
    if (off.length) {
      return fail(NOT_SOLD, `The contract_terms of the dataset "${d.id}" name ${off.join(' and ')}. ${soldText()} Use "modes": ["pass"] `
        + 'with "termOptions": [{"days": 30, "passPrice": "10"}] and a "fairUse" with "dailyUnits". Nothing was written.');
    }
  }
  const records = [];
  const summary = [];
  for (const d of declared.datasets) {
    let st;
    try {
      st = fs.statSync(d.file);
    } catch {
      st = null;
    }
    if (!st || !st.isFile()) {
      return fail('DATASET_FILE_MISSING', `The dataset "${d.id}" names the file ${d.file}, which does not exist. Nothing was written.`);
    }
    // 2B final fix wave (I1): a dataset sold by contract is at most MAX_DATASET_BYTES (32 MB), what a contract query
    // reads well inside its 20 s. A larger one is sold by one-off hire only (no contractTerms), or retired.
    if (d.contractTerms !== undefined && d.status === 'active' && st.size > MAX_DATASET_BYTES) {
      return fail('DATASET_TOO_LARGE_FOR_CONTRACTS',
        `The dataset "${d.id}" (${d.file}) is ${st.size} bytes; a dataset with contract_terms is at most ${MAX_DATASET_BYTES} bytes `
        + `(${MAX_DATASET_BYTES / (1024 * 1024)} MB), what one contract query reads. Remove its contract_terms to sell it by one-off hire, `
        + 'or split it. Nothing was written.');
    }
    const counted = await countDatasetRows(d.file, { byteCap: MAX_DATASET_BYTES });
    if (counted.error) {
      return fail('DATASET_FILE_UNREADABLE', `The dataset "${d.id}" (${d.file}) could not be counted: ${counted.message} Nothing was written.`);
    }
    const record = {
      datasetId: d.id,
      title: d.title,
      description: d.description,
      rows: counted.count,
      bytes: st.size,
      fields: d.fields,
      pricing: d.price,
      status: d.status,
    };
    if (d.contractTerms !== undefined) record.contractTerms = d.contractTerms;
    records.push(record);
    summary.push({ id: d.id, file: d.file, rows: counted.count, bytes: st.size, status: d.status, price: d.price });
  }
  try {
    const built = buildCatalog(records);
    return { ok: true, bytes: built.bytes, hash: built.hash, datasets: summary };
  } catch (e) {
    if (e && e.code) {
      return fail('CATALOG_INVALID', `The catalog would be refused (${e.code}: ${e.detail || e.message}). Nothing was written.`, { catalogCode: e.code });
    }
    throw e;
  }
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
 * (the caller refuses then).
 */
function entryInTx(txHex, network, entryName) {
  let identity;
  try {
    identity = identityInTx(txHex, network).toJson();
  } catch {
    return null;
  }
  const values = identity && identity.contentmultimap ? identity.contentmultimap[SERVICES_KEY] : null;
  if (!Array.isArray(values) || values.length === 0) return null;
  const read = readOnChainServices({ identity: { contentmultimap: { [SERVICES_KEY]: values.map(decodeValue) } } });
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
 * ignores this one. So: the FIRST catalog dataset's per-row price and currency, then each other currency the catalog's
 * datasets use (once, in catalog order, at the first such dataset's price) as accepted currencies. `override`
 * ({amount, currency?}, from --entry-price/--entry-currency) replaces the primary price; its currency defaults to the
 * first dataset's. null when there is nothing to take a price from (an empty catalog and no override).
 * @returns {{from:string, amount:string, currency:string, pricing:Array<{currency, amount}>} | null}
 */
function entryPricingFor(datasets, override = null) {
  const list = Array.isArray(datasets) ? datasets.filter((d) => d && d.price && typeof d.price.currency === 'string') : [];
  const byCurrency = [];
  for (const d of list) {
    if (!byCurrency.some((c) => c.currency === d.price.currency)) byCurrency.push({ currency: d.price.currency, amount: String(d.price.amount) });
  }
  let primary;
  let from;
  if (override && override.amount != null) {
    const currency = override.currency || (list[0] && list[0].price.currency);
    if (!currency) return null;
    primary = { currency: String(currency), amount: String(override.amount) };
    from = 'flags';
  } else {
    if (list.length === 0) return null;
    primary = { currency: list[0].price.currency, amount: String(list[0].price.amount) };
    from = list[0].id;
  }
  const pricing = [primary, ...byCurrency.filter((c) => c.currency !== primary.currency)];
  return { from, amount: primary.amount, currency: primary.currency, pricing };
}

/**
 * Publish the agent's dataset catalog (see the file comment). `entryName` names the dataset entry (default: the
 * identity's one dataset entry, else a new one named DEFAULT_ENTRY_NAME). A new entry is priced by entryPricingFor;
 * `entryPrice` ({amount, currency?}) overrides that price. An existing entry's price is never changed.
 * `listingType` is 'dataset' only for an agent known to be a data agent: J41 reads an entry that states no type as the
 * listing's type, and the old SDK serializer wrote no type, so on any other agent an untyped entry is a labour (or
 * other) service and is never taken for the dataset entry.
 */
async function runDatasetsPublish({
  client, wif, network, verusId, agentDir, agentConfig = null,
  entryName = null, entryPrice = null, listingType = null,
  buildIdentityUpdateTx = guardedBuildIdentityUpdateTx, expiryForIdentity,
  now = () => new Date(), lockTimeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  const local = await buildLocalCatalog({ agentDir, agentConfig, forPublish: true });
  if (!local.ok) return local;
  const entryPricing = entryPricingFor(local.datasets, entryPrice);

  const lockPath = path.join(agentDir, 'datasets', '.publish.lock');
  const lock = await acquireFileLock(lockPath, { timeoutMs: lockTimeoutMs, staleMs: Math.min(DEFAULT_STALE_MS, Math.floor(lockTimeoutMs / 2)) });
  if (!lock) {
    return fail('DATASETS_PUBLISH_BUSY', 'Another datasets publish of this agent is running. Wait for it to finish; nothing was written.');
  }
  const catalogPath = catalogPathFor(agentDir);
  let previous = null;
  let wrote = false;
  let attempted = false;
  let snapshotPath = null;
  let chosen = null;
  try {
    try {
      previous = fs.readFileSync(catalogPath);
    } catch {
      previous = null;
    }
    if (!previous || !previous.equals(local.bytes)) {
      writeFileAtomic(catalogPath, local.bytes);
      wrote = true;
    }
    const io = {
      getIdentityRaw: (...a) => client.getIdentityRaw(...a),
      getUtxos: (...a) => client.getUtxos(...a),
      getChainInfo: (...a) => client.getChainInfo(...a),
      broadcast: (...a) => {
        attempted = true;
        return client.broadcast(...a);
      },
    };
    const plan = (identityData) => {
      snapshotPath = snapshotIdentity(agentDir, identityData, now);
      let name = entryName;
      if (!name) {
        const found = datasetEntryOf(identityData, { listingType });
        if (!found.ok) return found;
        name = found.name || DEFAULT_ENTRY_NAME;
      }
      // Used only when no entry has that name (planCatalogWrite never reprices an existing entry).
      const newEntry = entryPricing ? { pricing: entryPricing.pricing } : null;
      chosen = planCatalogWrite(identityData, { entryName: name, catalogHash: local.hash, listingType, newEntry });
      return chosen;
    };
    // The built transaction must hold this hash in that entry, typed dataset; anything else is never broadcast.
    const checkedBuilder = (args) => {
      const hex = buildIdentityUpdateTx(args);
      const entry = entryInTx(hex, args.network, chosen.entryName);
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
        client: io, wif, network, plan, buildIdentityUpdateTx: checkedBuilder, expiryForIdentity,
      });
    } catch (e) {
      if (attempted) {
        const extra = writeFailureLines(e).join(' ');
        return fail(e.code || 'BROADCAST_FAILED',
          `The identity update was sent but did not report success: ${e.message}. It may still land. The new catalog `
          + `stays served; rerun datasets publish (it writes nothing once the chain names ${local.hash}).${extra ? ` ${extra}` : ''}`);
      }
      const restoreError = wrote ? restore(catalogPath, previous) : null;
      wrote = false;
      const extra = writeFailureLines(e).join(' ');
      // Fix round 1 (M2): a restore that failed is said; the door serves the new bytes until the next publish.
      const unrestored = restoreError
        ? ` The previous catalog could not be put back (${restoreError}): the door serves ${catalogPath}, whose hash the chain does not name, until the next datasets publish.`
        : '';
      const refused = fail(e.code || 'ONCHAIN_WRITE_FAILED', `The catalog was not published: ${e.message}${extra ? ` ${extra}` : ''}${unrestored}`);
      return restoreError ? { ...refused, restoreError } : refused;
    }
    const record = { hash: local.hash, entryName: chosen.entryName, txid: written.txid, at: now().toISOString() };
    if (written.written) writeFileAtomic(publishedRecordPath(agentDir), JSON.stringify(record, null, 2));
    else {
      const prior = readJsonOrNull(publishedRecordPath(agentDir));
      if (!prior || prior.hash !== local.hash) writeFileAtomic(publishedRecordPath(agentDir), JSON.stringify({ ...record, txid: null }, null, 2));
    }
    const refresh = written.written ? await refreshListing(client, verusId) : {};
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
  } finally {
    releaseFileLock(lockPath, lock);
  }
}

/** Put the served catalog back as it was. null when done; the reason when not (the caller says it). */
function restore(catalogPath, previous) {
  try {
    if (previous) writeFileAtomic(catalogPath, previous);
    else fs.rmSync(catalogPath, { force: true });
    return null;
  } catch (e) {
    return (e && e.message) || String(e);
  }
}

/** What `datasets list` shows; every part is read on its own and an error in one is said, not thrown. */
async function runDatasetsList({ client, agentDir, agentConfig = null, listingType = null }) {
  const out = { local: null, served: null, published: null, chain: null, j41: null };
  const local = await buildLocalCatalog({ agentDir, agentConfig });
  if (local.ok) out.local = { hash: local.hash, datasets: local.datasets };
  else {
    const config = agentConfig || (readAgentConfig(agentDir).config || null);
    const declared = config ? readDatasetsConfig(config, agentDir) : null;
    out.local = { error: `${local.code}: ${local.message}`, datasets: declared && declared.ok ? declared.datasets.map((d) => ({ id: d.id, file: d.file, status: d.status })) : [] };
  }
  try {
    const bytes = fs.readFileSync(catalogPathFor(agentDir));
    out.served = { hash: sha256Hex(bytes), bytes: bytes.length };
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

function datasetsListLines(r, { agentId = '<agent-id>' } = {}) {
  const lines = [];
  const local = r.local || {};
  lines.push(`Datasets of ${agentId} (agent-config.json):`);
  if (local.error) lines.push(`  ⚠️  ${local.error}`);
  for (const d of local.datasets || []) {
    lines.push(`  ${d.id}${d.rows != null ? `  ${d.rows} rows` : ''}${d.bytes != null ? `, ${d.bytes} bytes` : ''}  ${d.status || ''}`.trimEnd());
  }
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
  if (j41.error) lines.push(`Junction41: could not be asked (${String(j41.error).slice(0, 160)})`);
  else {
    lines.push(`Junction41: ${j41.state || 'no catalog known'}${j41.verifiedHash ? `, verified ${j41.verifiedHash}` : ''}${j41.count != null ? `, ${j41.count} datasets` : ''}`);
    if (j41.lastError) lines.push(`  last error: ${j41.lastError}${j41.nextAttemptAt ? ` (next attempt ${j41.nextAttemptAt})` : ''}`);
  }
  if (local.hash && chain.ok && local.hash !== chain.catalog) {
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
  buildLocalCatalog, runDatasetsPublish, runDatasetsList, datasetsListLines, entryInTx, publishedRecordPath, entryPricingFor,
  DEFAULT_ENTRY_NAME,
};
