'use strict';
/**
 * Data listings are a VDXF rind, not a labour registrar.
 * website / networkEndpoints only — never registerService, never endpoints[].
 */

const path = require('path');
const { parseListingKind, kindFromIdentityName } = require('./listing-kind');
const { httpUrlString } = require('./buyer-browse');
const { descriptionHasEphemeralUrl, blockedDataHost, refuseDataListingDescriptions } = require('./listing-description');

// ── the agent's datasets (stage 2A Task 7, design 2026-12-15 §3.5) ────────────
//
// A data agent declares its datasets in its own agent-config.json (the file data-setup writes), as `datasets`:
//   [{ id, file, title, description, fields: [{name, type, values?}], price: {currency, amount} (per row),
//      contract_terms? , status? ('active' | 'retired', default active) }]
// `file` is a JSON document ({"items": [...]} or a list) or one JSON object per line, relative to the agent's
// directory or absolute. `datasets publish` builds the catalog from them; the door serves each file's rows.

// 2B final fix wave (M3): `-` alone is refused (the contract text's "no dataset"), as the catalog refuses it.
const DATASET_ID_RE = /^(?!-$)[a-z0-9-]{1,48}$/;
// The legacy single dataset's id: Junction41 quotes and accepts v1 terms for it at the legacy path, so a catalog
// record of that name would read as the legacy dataset. Refused here (the shared catalog validator allows it).
const RESERVED_DATASET_IDS = new Set(['default']);
const DATASET_STATUSES = new Set(['active', 'retired']);

/** Where `datasets publish` writes the catalog and the door serves it from: the exact bytes whose hash is on chain. */
function catalogPathFor(agentDir) {
  return path.join(agentDir, 'datasets', 'catalog.json');
}

function datasetFilePath(file, agentDir) {
  return path.isAbsolute(file) ? file : path.join(agentDir, file);
}

/** For the door: each declared dataset's file by id (lenient: an entry without a string id and file is skipped). */
function datasetFileMap(agentConfig, agentDir) {
  const out = new Map();
  const list = agentConfig && Array.isArray(agentConfig.datasets) ? agentConfig.datasets : [];
  for (const d of list) {
    if (!d || typeof d !== 'object' || typeof d.id !== 'string' || typeof d.file !== 'string' || !d.file) continue;
    if (!out.has(d.id)) out.set(d.id, datasetFilePath(d.file, agentDir));
  }
  return out;
}

function datasetsRefusal(message) {
  return { ok: false, code: 'DATASETS_CONFIG', message: `agent-config.json datasets: ${message} Nothing was written.` };
}

/**
 * The declared datasets, checked for a publish (strict: one bad entry refuses all). Lengths, field types and the price
 * grid are the catalog validator's (buildCatalog refuses them); this checks the shape the catalog is built from.
 * @returns {{ok:true, declared:boolean, datasets:Array<{id, file, title, description, fields, price, contractTerms?, status}>}
 *   | {ok:false, code:'DATASETS_CONFIG', message:string}}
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
    if (typeof d.file !== 'string' || !d.file.trim()) return datasetsRefusal(`"${d.id}" needs a file (a path to its rows).`);
    if (typeof d.title !== 'string') return datasetsRefusal(`"${d.id}" needs a title.`);
    if (d.description !== undefined && typeof d.description !== 'string') return datasetsRefusal(`"${d.id}".description must be text.`);
    if (d.fields !== undefined && !Array.isArray(d.fields)) return datasetsRefusal(`"${d.id}".fields must be a list.`);
    const price = d.price;
    if (!price || typeof price !== 'object' || typeof price.currency !== 'string' || !price.currency) {
      return datasetsRefusal(`"${d.id}" needs a price per row: {"currency": "...", "amount": "0.0001"}.`);
    }
    if (typeof price.amount !== 'string' && typeof price.amount !== 'number') {
      return datasetsRefusal(`"${d.id}".price.amount must be a decimal, for example "0.0001".`);
    }
    if (d.status !== undefined && !DATASET_STATUSES.has(d.status)) return datasetsRefusal(`"${d.id}".status must be active or retired.`);
    const record = {
      id: d.id,
      file: datasetFilePath(d.file, agentDir),
      title: d.title,
      description: d.description === undefined ? '' : d.description,
      fields: d.fields === undefined ? [] : d.fields,
      price: { currency: price.currency, amount: typeof price.amount === 'number' ? String(price.amount) : price.amount },
      status: d.status === undefined ? 'active' : d.status,
    };
    if (d.contract_terms !== undefined) record.contractTerms = d.contract_terms;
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
  if (k !== 'data') {
    throw fail('DATA_SETUP_WRONG_KIND',
      'DATA_SETUP_WRONG_KIND: data-setup is for kind=data listings only');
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
      message: 'data.endpoint: website/networkEndpoints is ephemeral (trycloudflare/ngrok/localhost/RFC1918) — run data-setup --website https://...',
    };
  }
  if (agentConfig.dataEndpointLocalOnly) {
    return {
      code: 'data.endpoint',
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

function dataSetupNextLines(identity, { localOnly, agentId } = {}) {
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
    fieldsToUpdate: buildDataVdxfFields({ ...parsed, description }),
    nextLines: dataSetupNextLines(identity),
  };
}

module.exports = {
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
  catalogPathFor,
  datasetFileMap,
  readDatasetsConfig,
};
