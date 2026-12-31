'use strict';
/**
 * Data listings are a VDXF rind, not a labour registrar.
 * website / networkEndpoints only — never registerService, never endpoints[].
 */

const path = require('path');
const { parseListingKind, kindByName, kindFromIdentityName, sellsCatalog } = require('./listing-kind');
const { httpUrlString } = require('./buyer-browse');
const { loadDispatcherConfig } = require('./config-loader');
const { networkCurrency } = require('./wallet');
const { MEDIA_TYPES, STANDARD_FIELDS } = require('@junction41/sovagent-sdk/sovdata');
const { descriptionHasEphemeralUrl, blockedDataHost, refuseDataListingDescriptions } = require('./listing-description');

// ── the agent's datasets (stage 2A Task 7, design 2026-12-15 §3.5; editions: stage 3) ─────────────────────────────
//
// A data agent declares its datasets in its own agent-config.json (the file data-setup writes), as `datasets`:
//   [{ id, file, title, description, edition, fields: [{name, type, values?}], price? and/or whole_price?:
//      {currency, amount}, contract_terms?, status? ('active' | 'retired', default active),
//      kind? ('rows' | 'file' | 'package', default rows), file_name?, media_type?, and of a package: format, licence, needs, free? }]
// `file` is relative to the agent's directory or absolute. For rows it is a JSON document ({"items": [...]} or a list)
// or one JSON object per line; `price` is per row. A dataset of kind `file` is sold as it is: it has a whole_price, a
// file_name and a media_type, and no price and no fields. A `package` is a skill: a zip, with a whole_price or `free: true`. `skill publish`
// makes the zip and writes the entry.
// `edition` is a number the seller raises whenever the file or the fields change. `datasets publish` makes a copy of
// each edition (dataset-editions.js) and the catalog from the copies; the door serves the copies, never `file`.

// 2B final fix wave (M3): `-` alone is refused (the contract text's "no dataset"), as the catalog refuses it.
const DATASET_ID_RE = /^(?!-$)[a-z0-9-]{1,48}$/;
// The legacy single dataset's id: Junction41 quotes and accepts v1 terms for it at the legacy path, so a catalog
// record of that name would read as the legacy dataset. Refused here (the shared catalog validator allows it).
const RESERVED_DATASET_IDS = new Set(['default']);
const DATASET_STATUSES = new Set(['active', 'retired']);

/** The columns that mean the same in every dataset, for whoever writes the first `fields`: `source_url` and `observed_at`. */
const STANDARD_FIELD_LINES = Object.entries(STANDARD_FIELDS).map(([name, { type, what }]) => `{"name": "${name}", "type": "${type}"}  ${what}`);

/** Where `datasets publish` writes the catalog and the door serves it from: the exact bytes whose hash is on chain. */
function catalogPathFor(agentDir) {
  return path.join(agentDir, 'datasets', 'catalog.json');
}

function datasetFilePath(file, agentDir) {
  return path.isAbsolute(file) ? file : path.join(agentDir, file);
}

function datasetsRefusal(message, code = 'DATASETS_CONFIG') {
  return { ok: false, code, message: `agent-config.json datasets: ${message} Nothing was written.` };
}

/** A price as the catalog writes it: `0.0010` is `0.001`. What is no plain decimal stays, and the catalog refuses it. */
function priceInOneForm(amount) {
  const m = /^(\d+)(?:\.(\d+))?$/.exec(String(amount));
  if (!m) return String(amount);
  const part = (m[2] || '').replace(/0+$/, '');
  return `${m[1].replace(/^0+(?=\d)/, '')}${part && `.${part}`}`;
}

/** @returns {{price?: {currency, amount}}|{refusal}} */
function readPrice(d, key) {
  const price = d[key];
  if (price === undefined) return {};
  const refuse = (what) => ({ refusal: datasetsRefusal(`"${d.id}".${what}, for example {"currency": "${networkCurrency(loadDispatcherConfig().platform.network)}", "amount": "0.0001"}.`) });
  if (!price || typeof price !== 'object' || typeof price.currency !== 'string' || !price.currency) return refuse(`${key} needs a currency and an amount`);
  if (typeof price.amount !== 'string' && typeof price.amount !== 'number') return refuse(`${key}.amount must be a decimal`);
  return { price: { currency: price.currency, amount: priceInOneForm(price.amount) } };
}

/**
 * The declared datasets, checked for a publish (strict: one bad entry refuses all). Lengths, field types, file names and
 * the price grid are the catalog validator's (buildCatalog refuses them); this checks the shape the catalog is built from.
 * @returns {{ok:true, declared:boolean, datasets:Array<{id, file, title, description, fields, kind, edition, price?,
 *   wholePrice?, fileName?, mediaType?, contractTerms?, status}>}
 *   | {ok:false, code:'DATASETS_CONFIG'|'DATASET_EDITION_REQUIRED'|'DATASET_FILE_TYPE', message:string}}
 */
function readDatasetsConfig(agentConfig, agentDir) {
  const list = agentConfig && typeof agentConfig === 'object' ? agentConfig.datasets : undefined;
  if (list === undefined) return { ok: true, declared: false, datasets: [] };
  if (!Array.isArray(list)) return datasetsRefusal('`datasets` must be a list.');
  const seen = new Set();
  const out = [];
  for (let i = 0; i < list.length; i++) {
    const d = list[i];
    const at = `datasets[${i}]`;
    if (!d || typeof d !== 'object' || Array.isArray(d)) return datasetsRefusal(`${at} is not an object.`);
    if (typeof d.id !== 'string' || !DATASET_ID_RE.test(d.id)) return datasetsRefusal(`${at}.id must be 1 to 48 of a-z, 0-9 and -, and not - alone.`);
    if (RESERVED_DATASET_IDS.has(d.id)) {
      return datasetsRefusal(`${at}.id "${d.id}" is reserved for the legacy single dataset; choose another id.`);
    }
    if (seen.has(d.id)) return datasetsRefusal(`the id "${d.id}" is declared twice.`);
    seen.add(d.id);
    if (typeof d.file !== 'string' || !d.file.trim()) return datasetsRefusal(`"${d.id}" needs a file (a path to what it sells).`);
    if (typeof d.title !== 'string') return datasetsRefusal(`"${d.id}" needs a title.`);
    if (d.description !== undefined && typeof d.description !== 'string') return datasetsRefusal(`"${d.id}".description must be text.`);
    if (d.fields !== undefined && !Array.isArray(d.fields)) return datasetsRefusal(`"${d.id}".fields must be a list.`);
    const kind = d.kind === undefined ? 'rows' : d.kind;
    if (!['rows', 'file', 'package'].includes(kind)) return datasetsRefusal(`"${d.id}".kind must be rows, file or package.`);
    if (d.edition === undefined) {
      return datasetsRefusal(`"${d.id}" has no edition number. Add "edition": 1 to it, and raise the number each time its file changes.`, 'DATASET_EDITION_REQUIRED');
    }
    if (!Number.isSafeInteger(d.edition) || d.edition < 1) return datasetsRefusal(`"${d.id}".edition must be a whole number, 1 or more.`);
    if (kind === 'file' && !MEDIA_TYPES.includes(d.media_type)) {
      return datasetsRefusal(`"${d.id}" is a file, and its media_type must be one of ${MEDIA_TYPES.join(', ')}.`, 'DATASET_FILE_TYPE');
    }
    const price = readPrice(d, 'price');
    const wholePrice = readPrice(d, 'whole_price');
    if (price.refusal || wholePrice.refusal) return price.refusal || wholePrice.refusal;
    if (!price.price && !wholePrice.price && !(kind === 'package' && d.free === true)) {
      return datasetsRefusal(`"${d.id}" needs a price: "price" for a row, "whole_price" for all of it, or both, each {"currency": "...", "amount": "0.0001"}.`);
    }
    if (d.status !== undefined && !DATASET_STATUSES.has(d.status)) return datasetsRefusal(`"${d.id}".status must be active or retired.`);
    const record = {
      id: d.id,
      file: datasetFilePath(d.file, agentDir),
      title: d.title,
      description: d.description === undefined ? '' : d.description,
      fields: d.fields === undefined ? [] : d.fields,
      kind,
      edition: d.edition,
      status: d.status === undefined ? 'active' : d.status,
    };
    if (price.price) record.price = price.price;
    if (wholePrice.price) record.wholePrice = wholePrice.price;
    if (d.file_name !== undefined) record.fileName = d.file_name;
    if (d.media_type !== undefined) record.mediaType = d.media_type;
    if (d.contract_terms !== undefined) record.contractTerms = d.contract_terms;
    if (kind === 'package') {
      const { free, format, licence, needs, file_name: fileName = `${d.id}.zip` } = d;
      const said = require('@junction41/sovagent-sdk/sovskills').checkNeeds(needs); // what a skill needs is said in full, or it can't be sold
      if (!said.ok) return datasetsRefusal(`"${d.id}".needs: ${said.message}`, 'SKILL_NEEDS');
      Object.assign(record, { format, licence, needs: said.needs, fileName, mediaType: 'application/zip', ...(free !== undefined && { free }) });
    }
    out.push(record);
  }
  return { ok: true, declared: true, datasets: out };
}

function listingKindOfKeys(keys) {
  return parseListingKind(keys && keys.kind)
    || kindFromIdentityName(keys && keys.identity)
    || 'agent';
}

function fail(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function assertDataSetupAllowed({ kind, identity, agentConfig } = {}) {
  const k = parseListingKind(kind) || kindFromIdentityName(identity) || kind;
  if (!sellsCatalog(k)) {
    throw fail('DATA_SETUP_WRONG_KIND',
      'DATA_SETUP_WRONG_KIND: data-setup is for kind=data and kind=skill listings only');
  }
  const cfg = agentConfig && typeof agentConfig === 'object' ? agentConfig : {};
  if (cfg.apiEndpointUrl || cfg.serviceType === 'gpu-rental') {
    throw fail('DATA_SLOT_CONFLICT',
      'DATA_SLOT_CONFLICT: this agent already has an api-endpoint or gpu-rental slot; data listings need a separate agent');
  }
}

function assertHttpUrl(value, label, allowHosts) {
  const raw = String(value || '').trim();
  const url = httpUrlString(raw);
  if (!url) {
    throw fail('DATA_SETUP_BAD_URL', `DATA_SETUP_BAD_URL: ${label} must be an HTTP(S) URL`);
  }
  let host = '';
  try { host = new URL(url).hostname; } catch { host = ''; }
  const allowed = (allowHosts || []).some((h) => h && String(h).toLowerCase() === host.toLowerCase());
  if (!allowed && (descriptionHasEphemeralUrl(url) || blockedDataHost(host))) {
    throw fail('DESCRIPTION_EPHEMERAL_URL',
      'DESCRIPTION_EPHEMERAL_URL: data listing URLs cannot be tunnel, LAN, loopback, or link-local. Use a stable HTTP(S) website / network endpoint.');
  }
  return url;
}

function parseCsvUrls(raw) {
  if (raw == null || raw === '') return [];
  if (Array.isArray(raw)) return raw.map((s) => String(s).trim()).filter(Boolean);
  return String(raw).split(',').map((s) => s.trim()).filter(Boolean);
}

function parseDataSetupUrls({ website, networkEndpoints, allowHosts } = {}) {
  const site = website != null && String(website).trim() !== ''
    ? assertHttpUrl(website, '--website', allowHosts)
    : null;
  const endpoints = parseCsvUrls(networkEndpoints).map((u) => assertHttpUrl(u, '--network-endpoints', allowHosts));
  if (!site && endpoints.length === 0) {
    throw fail('DATA_SETUP_NO_ENDPOINT',
      'DATA_SETUP_NO_ENDPOINT: pass --website and/or --network-endpoints (HTTP(S) only)');
  }
  return { website: site, networkEndpoints: endpoints };
}

function applyDataAgentConfig(existing, { website, networkEndpoints, onChain } = {}) {
  const next = Object.assign({}, existing && typeof existing === 'object' ? existing : {});
  if (website) next.website = website;
  if (networkEndpoints && networkEndpoints.length) next.networkEndpoints = networkEndpoints;
  if (onChain === true) {
    delete next.dataEndpointLocalOnly;
  } else if (website || (networkEndpoints && networkEndpoints.length)) {
    // Buyer browse reads GET /v1/agents/:seller, not this file.
    next.dataEndpointLocalOnly = true;
  }
  return next;
}

function buildDataVdxfFields({ website, networkEndpoints, description } = {}) {
  const fields = {};
  if (website) fields.profileWebsite = website;
  if (networkEndpoints && networkEndpoints.length) {
    fields.networkEndpoints = JSON.stringify(networkEndpoints);
  }
  if (description) fields.description = description;
  return fields;
}

function firstDataEndpoint(agentConfig) {
  if (!agentConfig || typeof agentConfig !== 'object') return null;
  if (Array.isArray(agentConfig.networkEndpoints)) {
    for (const ep of agentConfig.networkEndpoints) {
      const u = httpUrlString(typeof ep === 'string' ? ep : (ep && ep.url));
      if (u) return u;
    }
  } else if (typeof agentConfig.networkEndpoints === 'string') {
    const u = httpUrlString(agentConfig.networkEndpoints);
    if (u) return u;
  }
  return httpUrlString(agentConfig.website) || null;
}

function webhookAllowHosts(cfg, webhookUrl) {
  const hosts = [];
  const raws = [webhookUrl, cfg && cfg.runtime && cfg.runtime.webhook_url];
  for (const raw of raws) {
    if (!raw) continue;
    try { hosts.push(new URL(String(raw)).hostname); } catch { /* ignore */ }
  }
  return hosts;
}

function dataEndpointRefusal(agentConfig, { allowHosts } = {}) {
  const url = firstDataEndpoint(agentConfig);
  if (!url) {
    return {
      code: 'data.endpoint',
      why: 'DATA_NO_ADDRESS',
      message: 'data.endpoint: no HTTP(S) website or networkEndpoints — run data-setup --website https://...',
    };
  }
  let host = '';
  try { host = new URL(url).hostname; } catch { host = ''; }
  // Private and link-local hosts stay refused. The operator's own webhook
  // host is the orchard door, so that one quick-tunnel name may poll.
  const allowed = (allowHosts || []).some((h) => h && String(h).toLowerCase() === host.toLowerCase());
  if (blockedDataHost(host) || (!allowed && descriptionHasEphemeralUrl(url))) {
    return {
      code: 'data.endpoint',
      why: 'DATA_ADDRESS_PASSING',
      message: 'data.endpoint: website/networkEndpoints is ephemeral (trycloudflare/ngrok/localhost/RFC1918) — run data-setup --website https://...',
    };
  }
  if (agentConfig.dataEndpointLocalOnly) {
    return {
      code: 'data.endpoint',
      why: 'DATA_ADDRESS_HERE',
      message: 'data.endpoint: website is local-only — browse will not see it until data-setup writes VDXF (drop --no-register)',
    };
  }
  return null;
}

function assertDataSetupDescription({ kind, identity, description } = {}) {
  if (!description) return;
  const err = refuseDataListingDescriptions({
    kind: kind || 'data',
    identity,
    descriptions: [description],
  });
  if (err) throw err;
}

function dataSetupNextLines(identity, { localOnly, agentId, kind } = {}) {
  if (kind === 'skill' && !localOnly) return ['Next: j41-dispatcher skill publish <agent-id> <folder>'];
  if (localOnly) {
    const id = agentId || '<agent-id>';
    return [
      `Next: j41-dispatcher data-setup ${id} --website https://...`,
      '      browse will not see this URL until the on-chain VDXF write (drop --no-register)',
    ];
  }
  const seller = identity || '<seller>';
  return [
    `Next: j41-dispatcher listings --kind data`,
    `      j41-dispatcher browse ${seller}`,
  ];
}

function planDataSetup({ keys, agentConfig, website, networkEndpoints, description, allowHosts } = {}) {
  const kind = listingKindOfKeys(keys);
  const identity = keys && keys.identity;
  assertDataSetupAllowed({ kind, identity, agentConfig });
  const parsed = parseDataSetupUrls({ website, networkEndpoints, allowHosts });
  assertDataSetupDescription({ kind, identity, description });
  return {
    kind,
    parsed,
    agentConfig: applyDataAgentConfig(agentConfig, parsed),
    // Below one of the five parents the address of the program stands apart, and without it nobody can buy. A website that is given alone is it too, where none stands yet.
    fieldsToUpdate: { ...buildDataVdxfFields({ ...parsed, description }), ...(kindByName(identity) && parsed.website && !parsed.networkEndpoints.length && { programIfNone: parsed.website }) },
    nextLines: dataSetupNextLines(identity, { kind }),
  };
}

module.exports = {
  DATASET_ID_RE,
  RESERVED_DATASET_IDS,
  listingKindOfKeys,
  assertDataSetupAllowed,
  assertHttpUrl,
  parseDataSetupUrls,
  applyDataAgentConfig,
  buildDataVdxfFields,
  firstDataEndpoint,
  webhookAllowHosts,
  dataEndpointRefusal,
  assertDataSetupDescription,
  dataSetupNextLines,
  planDataSetup,
  STANDARD_FIELD_LINES,
  catalogPathFor,
  readDatasetsConfig,
};
