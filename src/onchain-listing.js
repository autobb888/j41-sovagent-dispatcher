'use strict';
/**
 * The sovagent's listings on chain (owner decision 2026-12-11: the chain always wins).
 *
 * J41 rewrites a listing with source 'chain' from the identity's services entry at every index pass, and refuses API
 * edits of it (409 CHAIN_SOURCED). So the dispatcher changes a chain listing's price or status by writing the
 * identity's services entry, then asks J41 to re-read the identity (POST /v1/agents/:id/refresh).
 *
 * updateidentity REPLACES the contentmultimap: every write reads the current identity, and the vendored SDK's
 * buildIdentityUpdateTx (2.16.1) copies every key it read and replaces only the keys given as additions. It is never
 * called with clearContentmultimap. Inside the services entry, a write changes only what it owns (the price, or a
 * status) and carries every other field of every service as it is on chain, the way J41's on-chain editor does
 * (carryServiceFields, wt-j41-ar src/privacy/identity-update-plan.ts).
 *
 * Pure planners (readOnChainServices, planReprice, planPauseWrite) plus one writer (writeIdentityUpdate) with the
 * builder and the client injected, so tests stub the RPC and J41.
 */

const { VDXF_KEYS, DATA_DESCRIPTOR_KEY, makeSubDD } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');

const SERVICES_KEY = VDXF_KEYS.agent.services;
const STATUS_KEY = VDXF_KEYS.agent.status;

/** J41's price rule (wt-j41-ar src/indexer/service-pricing.ts): 0 only for these service types. */
const ZERO_PRICE_SERVICE_TYPES = new Set(['api-endpoint', 'dataset']);
const SERVICE_TYPES = new Set(['agent', 'api-endpoint', 'gpu-rental', 'dataset']);
/** The dispatcher's floor for a price above zero (kept from the shipped service-price). */
const MIN_SERVICE_PRICE = 0.0001;
const PRICE_TEXT = /^(0|[1-9]\d*)(\.\d{1,8})?$/;

function fail(code, message, extra) {
  return { ok: false, code, message, ...(extra || {}) };
}

function errorOf(result) {
  const err = new Error(result.message || result.code);
  err.code = result.code;
  return err;
}

// ── reading ────────────────────────────────────────────────────────────────

function hexToUtf8(s) {
  if (typeof s !== 'string' || s.length === 0 || s.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(s)) return null;
  return Buffer.from(s, 'hex').toString('utf8');
}

/** The text of one contentmultimap value: a DataDescriptor (objectdata.message or hex objectdata) or raw hex. */
function valueText(value) {
  if (typeof value === 'string') return hexToUtf8(value);
  if (!value || typeof value !== 'object') return null;
  const dd = value[DATA_DESCRIPTOR_KEY];
  if (!dd || typeof dd !== 'object') return null;
  const od = dd.objectdata;
  if (od && typeof od === 'object' && typeof od.message === 'string') return od.message;
  if (typeof od === 'string') return hexToUtf8(od);
  return null;
}

/**
 * The identity's services as on chain. The LAST value of the key is the current one (J41's rule). A value that cannot
 * be read fails closed: writing over it would drop what it holds.
 */
function readOnChainServices(identityData) {
  const cmm = identityData && identityData.identity && identityData.identity.contentmultimap;
  if (!identityData || !identityData.identity) {
    return fail('IDENTITY_UNREADABLE', 'The identity could not be read, so nothing is written.');
  }
  if (!cmm || typeof cmm !== 'object' || !Object.prototype.hasOwnProperty.call(cmm, SERVICES_KEY)) {
    return { ok: true, present: false, services: [] };
  }
  const values = Array.isArray(cmm[SERVICES_KEY]) ? cmm[SERVICES_KEY] : [cmm[SERVICES_KEY]];
  if (values.length === 0) return { ok: true, present: false, services: [] };
  const text = valueText(values[values.length - 1]);
  let parsed;
  try {
    parsed = text === null ? undefined : JSON.parse(text);
  } catch {
    parsed = undefined;
  }
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) parsed = [parsed];
  if (!Array.isArray(parsed)) {
    return fail('SERVICES_UNREADABLE',
      "The identity's services entry could not be read, so it is not rewritten (that would drop what it holds).");
  }
  return { ok: true, present: true, services: parsed.filter((s) => s && typeof s === 'object' && !Array.isArray(s)) };
}

function servicesAdditions(services) {
  return { [SERVICES_KEY]: [makeSubDD(SERVICES_KEY, JSON.stringify(services))] };
}

function findByName(services, name) {
  return services.findIndex((s) => s.name === name);
}

// ── the price rule ─────────────────────────────────────────────────────────

/** A price as given: a plain decimal of up to 8 places ("0.50" stays "0.50"). */
function parsePriceText(raw) {
  let text;
  if (typeof raw === 'number') text = Number.isFinite(raw) ? String(raw) : '';
  else if (typeof raw === 'string') text = raw.trim();
  else text = '';
  if (!PRICE_TEXT.test(text)) {
    return fail('SERVICE_PRICE_INVALID', 'The price must be a plain decimal number of up to 8 places, for example 0.5 or 12.');
  }
  return { ok: true, text, value: Number(text) };
}

/** J41's entryServiceType: the entry's own type, else (when it states none) the listing's, else 'agent'. */
function serviceTypeOf(entry, listingType) {
  const raw = entry ? entry.serviceType : undefined;
  if (raw !== undefined) return SERVICE_TYPES.has(raw) ? raw : 'agent';
  return SERVICE_TYPES.has(listingType) ? listingType : 'agent';
}

/** null when the price is allowed for this service type; else the refusal. */
function priceRuleError(value, serviceType) {
  if (value === 0) {
    return ZERO_PRICE_SERVICE_TYPES.has(serviceType)
      ? null
      : fail('SERVICE_PRICE_ZERO_NOT_ALLOWED', 'A price of 0 is allowed only for an API endpoint or a dataset listing.');
  }
  if (!(value >= MIN_SERVICE_PRICE)) {
    return fail('SERVICE_PRICE_TOO_LOW', `The price must be at least ${MIN_SERVICE_PRICE} (or 0 for an API endpoint or a dataset listing).`);
  }
  return null;
}

// ── reprice ────────────────────────────────────────────────────────────────

function priceTextOf(e) {
  const raw = e.amount !== undefined ? e.amount : e.price;
  if (typeof raw === 'number') return Number.isFinite(raw) ? String(raw) : null;
  return typeof raw === 'string' ? raw.trim() : null;
}
const samePrice = (a, b) => a !== null && b !== null && Number.isFinite(Number(a)) && Number(a) === Number(b);

function setPrice(e, text) {
  const next = { ...e };
  if (e.amount === undefined && e.price !== undefined) next.price = typeof e.price === 'number' ? Number(text) : text;
  else next.amount = text;
  return next;
}

/**
 * The entry with its price changed and every other field carried (J41's carryServiceFields price rule): the first
 * pricing entry takes the new amount, and so does every entry repeating the old first price (same currency, same
 * amount as a number: the SDK writes the primary price twice, "0.50" and "0.5"). Other currencies are carried. A
 * legacy `price` field follows. null when the entry has no price list and no currency is known.
 */
function repriceEntry(entry, text, listingCurrency) {
  const out = JSON.parse(JSON.stringify(entry));
  const list = Array.isArray(out.pricing) ? out.pricing : null;
  const first = list && list[0] && typeof list[0] === 'object' ? list[0] : null;
  if (first) {
    const oldCurrency = first.currency;
    const oldAmount = priceTextOf(first);
    out.pricing = list.map((e, i) => {
      const repeats = i === 0 || (e && typeof e === 'object' && e.currency === oldCurrency && samePrice(priceTextOf(e), oldAmount));
      return repeats ? setPrice(e, text) : e;
    });
  } else {
    const currency = (typeof out.currency === 'string' && out.currency) || listingCurrency;
    if (!currency) return null;
    out.pricing = [{ currency, amount: text }];
  }
  if (out.price !== undefined) out.price = typeof out.price === 'number' ? Number(text) : text;
  return out;
}

/**
 * Plan a price change of the service named `name`. Refuses (fail closed) an unreadable services entry and a price the
 * rule does not allow for the service's type; NOT_ON_CHAIN when the identity lists no service of that name; nothing
 * to write (vdxfAdditions null, unchanged) when the first price is already that amount.
 */
function planReprice(identityData, { name, priceText, listingType, listingCurrency }) {
  const read = readOnChainServices(identityData);
  if (!read.ok) return read;
  const parsed = parsePriceText(priceText);
  if (!parsed.ok) return parsed;
  const idx = findByName(read.services, name);
  if (idx < 0) return fail('NOT_ON_CHAIN', `The identity's services list no service named "${name}".`);
  const entry = read.services[idx];
  const ruleErr = priceRuleError(parsed.value, serviceTypeOf(entry, listingType));
  if (ruleErr) return ruleErr;
  const first = Array.isArray(entry.pricing) && entry.pricing[0] && typeof entry.pricing[0] === 'object' ? entry.pricing[0] : null;
  if (first && samePrice(priceTextOf(first), parsed.text)) {
    return { ok: true, vdxfAdditions: null, unchanged: true };
  }
  const next = repriceEntry(entry, parsed.text, listingCurrency);
  if (!next) return fail('SERVICE_CURRENCY_UNKNOWN', `The on-chain service "${name}" has no price list and no currency, so its price can't be set here.`);
  const services = read.services.map((s, i) => (i === idx ? next : s));
  return { ok: true, vdxfAdditions: servicesAdditions(services), before: entry, after: next };
}

// ── pause / unpause ────────────────────────────────────────────────────────

/**
 * Plan a pause (paused true: the agent status and every active service inactive) or an unpause (paused false: every
 * inactive service active, and the agent status active when writeStatus). A retired (deprecated) service is never
 * touched. keepServices writes the status only. Returns the additions (null when nothing changes), the names changed,
 * and every service name the identity lists (those are never edited through the API).
 */
function planPauseWrite(identityData, { paused, keepServices = false, writeStatus = true }) {
  const additions = {};
  const changed = [];
  let onChainNames = new Set();
  if (!keepServices) {
    const read = readOnChainServices(identityData);
    if (!read.ok) {
      return { ...read, message: `${read.message} Pass --keep-services to change only the agent status.` };
    }
    onChainNames = new Set(read.services.map((s) => s.name).filter((n) => typeof n === 'string'));
    const from = paused ? 'active' : 'inactive';
    const to = paused ? 'inactive' : 'active';
    const services = read.services.map((s) => {
      const status = s.status === undefined || s.status === null ? 'active' : s.status;
      if (status !== from) return s;
      changed.push(s.name);
      return { ...s, status: to };
    });
    if (changed.length > 0) Object.assign(additions, servicesAdditions(services));
  } else {
    const read = readOnChainServices(identityData);
    if (read.ok) onChainNames = new Set(read.services.map((s) => s.name).filter((n) => typeof n === 'string'));
  }
  if (paused || writeStatus) additions[STATUS_KEY] = [makeSubDD(STATUS_KEY, paused ? 'inactive' : 'active')];
  return {
    ok: true,
    vdxfAdditions: Object.keys(additions).length > 0 ? additions : null,
    changed,
    onChainNames,
  };
}

// ── the write ──────────────────────────────────────────────────────────────

/**
 * Read the identity, plan from exactly that read, and broadcast one identity update built from it (merge, never
 * clear). `plan(identityData)` returns a planner result; a refusal throws its code before any UTXO is read, and a
 * plan with nothing to write broadcasts nothing. Returns { written, txid, planned }.
 */
async function writeIdentityUpdate({ client, wif, network, plan, buildIdentityUpdateTx, expiryForIdentity }) {
  const raw = await client.getIdentityRaw();
  const identityData = (raw && raw.data) || raw;
  const planned = plan(identityData);
  if (!planned || !planned.ok) throw errorOf(planned || fail('PLAN_FAILED', 'The identity update could not be planned.'));
  if (!planned.vdxfAdditions) return { written: false, txid: null, planned };

  const utxoResp = await client.getUtxos();
  const utxos = (utxoResp && (utxoResp.utxos || utxoResp)) || [];
  if (!Array.isArray(utxos) || utxos.length === 0) {
    throw errorOf(fail('NO_UTXOS', 'No spendable UTXOs to pay the identity update fee (0.0001). Fund the agent and retry; nothing was written.'));
  }
  const ci = await client.getChainInfo();
  const rawhex = buildIdentityUpdateTx({
    wif,
    identityData,
    utxos,
    vdxfAdditions: planned.vdxfAdditions,
    network,
    expiryHeight: expiryForIdentity(ci && ci.blockHeight),
  });
  const txResult = await client.broadcast(rawhex);
  const txid = typeof txResult === 'string' ? txResult : (txResult && txResult.txid) || null;
  return { written: true, txid, planned };
}

/** Ask J41 to re-read the identity. Never throws; the result says whether it worked. */
async function refreshListing(client, verusId) {
  try {
    await client.refreshAgent(verusId);
    return { refreshed: true };
  } catch (e) {
    return { refreshed: false, refreshError: (e && e.message) || String(e) };
  }
}

// ── J41's 409 ──────────────────────────────────────────────────────────────

function isChainSourcedError(e) {
  return !!e && e.statusCode === 409 && e.code === 'CHAIN_SOURCED';
}

/**
 * POST /v1/me/services after the identity was published: J41 may already list a service of that name from the
 * identity (409 CHAIN_SOURCED). That is "already listed", not a failure.
 */
async function registerServiceOrChainListed(agent, svc) {
  try {
    const result = await agent.registerService(svc);
    return { listed: 'api', result };
  } catch (e) {
    if (isChainSourcedError(e)) return { listed: 'chain' };
    throw e;
  }
}

/**
 * The same, for code that calls `agent.registerService` itself (the SDK's finalizeOnboarding): the agent's
 * registerService treats 409 CHAIN_SOURCED as already listed, so finalize does not fail on a service its own identity
 * publish just listed. Returns the agent.
 */
function withChainListedServices(agent, log = console.log) {
  const original = agent.registerService.bind(agent);
  agent.registerService = async (svc) => {
    const r = await registerServiceOrChainListed({ registerService: original }, svc);
    if (r.listed === 'chain') {
      log(`   ↳ Service "${svc && svc.name}" is already listed from your identity's on-chain services`);
      return { alreadyListed: true };
    }
    return r.result;
  };
  return agent;
}

/** Where to change a chain listing from the dispatcher, for a 409 CHAIN_SOURCED shown to the operator. */
function chainSourcedHint(agentId, svc) {
  const a = agentId || '<agent-id>';
  const id = (svc && svc.id) || '<service-id>';
  return [
    'This listing comes from your identity\'s on-chain services; the chain always wins, so it is changed on chain:',
    `  price: j41-dispatcher service-price ${a} ${id} --price <amount> --yes`,
    `  pause: j41-dispatcher deactivate ${a}   (activate brings it back)`,
    '  other fields: the J41 dashboard\'s Profile page ("Edit on chain").',
  ];
}

module.exports = {
  SERVICES_KEY,
  STATUS_KEY,
  MIN_SERVICE_PRICE,
  ZERO_PRICE_SERVICE_TYPES,
  readOnChainServices,
  parsePriceText,
  priceRuleError,
  serviceTypeOf,
  planReprice,
  planPauseWrite,
  writeIdentityUpdate,
  refreshListing,
  isChainSourcedError,
  registerServiceOrChainListed,
  withChainListedServices,
  chainSourcedHint,
};
