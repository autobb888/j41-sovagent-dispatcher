'use strict';
/**
 * Buyer-side hire. The dispatcher was seller-only (accept-job, refunds,
 * rental-setup). Terminal access to J41 includes hiring: this module is the
 * gate the CLI/TUI run before SDK createJob, mirroring junction41
 * assertJobHireAllowed so we fail locally on data listings instead of after
 * a signed POST /v1/jobs.
 */
const { parseListingKind, sellsCatalog, KINDS_IN_WORDS } = require('./listing-kind');
const { DEFAULT_DATASET_ID } = require('./dataset-filter');
const { datasetCurrency } = require('./dataset-catalog');
const { APP } = require('./app-id');

/** How a skill is bought, for whoever tried to hire its seller. `id`: the skill, where one was named. */
const skillInstead = (seller, id = '<skill>') => `This seller sells skills, and a skill isn't hired. Get one: j41-dispatcher skill get ${seller} ${id}. What there is: j41-dispatcher listings --kind skill. Nothing was ordered.`;

function assertHireAllowed({ sellerKind, serviceType, serviceId, price }) {
  const kind = parseListingKind(sellerKind);
  if (!kind) {
    return {
      ok: false,
      code: 'SELLER_KIND_UNKNOWN',
      message: 'Seller listing_kind is missing; refusing hire (no agent default).',
    };
  }
  // api-endpoint is a model session only for kind=model at a positive price.
  // This runs before the compute and data arms so a GPU or dataset listing
  // that also carries api-endpoint is MODEL_NOT_A_LABOUR_JOB, matching the API.
  if (serviceType === 'api-endpoint') {
    if (kind === 'model' && serviceId) {
      const n = Number(price);
      if (!Number.isFinite(n) || n <= 0) {
        return {
          ok: false,
          code: 'MODEL_PRICE_UNSET',
          message: 'The seller has not set a session price.',
        };
      }
      return { ok: true };
    }
    return {
      ok: false,
      code: 'MODEL_NOT_A_LABOUR_JOB',
      message: 'A model hire needs kind=model, service type api-endpoint, and a service id. Access grants a key. Payment is the job.',
    };
  }
  if (sellsCatalog(kind)) {
    if (serviceType === 'dataset' && serviceId) {
      return { ok: true };
    }
    return {
      ok: false,
      code: 'DATA_NOT_HIREABLE',
      message: kind === 'skill' ? skillInstead('<seller>') : 'Data is hired only as a dataset service with a positive amount. A public GET does not return rows.',
    };
  }
  if (kind === 'compute') {
    if (!serviceId || serviceType !== 'gpu-rental') {
      return {
        ok: false,
        code: 'COMPUTE_REQUIRES_GPU_RENTAL',
        message: 'Compute listings are hired as gpu-rental jobs, not labour and not api-endpoint.',
      };
    }
    return { ok: true };
  }
  if (kind === 'model') {
    return {
      ok: false,
      code: 'MODEL_NOT_A_LABOUR_JOB',
      message: 'A model hire needs kind=model, service type api-endpoint, and a service id. Access grants a key. Payment is the job.',
    };
  }
  if (typeof serviceId !== 'string' || !serviceId.trim()) {
    return {
      ok: false,
      code: 'LISTING_REQUIRED',
      message: 'Every job names a listing. Pass --service <serviceId> naming one of the seller\'s services.',
    };
  }
  return { ok: true };
}

function assertAccessAllowed({ sellerKind, services, serviceType } = {}) {
  const list = Array.isArray(services) ? services : [];
  const hasApi = list.some((s) => s && s.serviceType === 'api-endpoint')
    || serviceType === 'api-endpoint';
  if (hasApi) return { ok: true };
  return {
    ok: false,
    code: 'ACCESS_NOT_API_ENDPOINT',
    message: 'Seller has no api-endpoint service. Access is for metered model APIs, not labour or data.',
  };
}

const { isFeeTooHigh } = require('./platform-fee');
const { noMark } = require('./untrusted');
const { markOf } = require('./warning-mark');

function isVerusAddr(s) {
  return typeof s === 'string' && /^[Ri][1-9A-HJ-NP-Za-km-z]{25,40}$/.test(s);
}

/**
 * Dual-output payment the platform records after createJob.
 * Same checks as SDK BuyerSession.start — refuse a doctored fee.
 */
function paymentOutputs(job, amount) {
  const amt = Number(amount);
  if (!Number.isFinite(amt) || amt <= 0) {
    throw new Error('HIRE_BAD_AMOUNT: amount must be a positive number');
  }
  const payAddr = job && job.payment && job.payment.address;
  if (!payAddr) {
    throw new Error('No payment address on job — backend may not have resolved seller R-address');
  }
  if (!isVerusAddr(payAddr)) {
    throw new Error(`Refusing to pay job: malformed payment address ${payAddr}`);
  }
  const outputs = [{ address: payAddr, amount: amt }];
  const feeAddr = job.payment.platformFeeAddress;
  const feeAmt = job.payment.feeAmount;
  if (feeAddr != null || feeAmt != null) {
    if (!isVerusAddr(feeAddr) || !Number.isFinite(feeAmt) || feeAmt <= 0 || isFeeTooHigh(feeAmt, amt)) {
      throw new Error(`Refusing to pay implausible/malformed platform fee (amount=${feeAmt}, job=${amt}).`);
    }
    outputs.push({ address: feeAddr, amount: feeAmt });
  }
  return outputs;
}

/**
 * The seller output must be the address stored on the job. Do not swap an
 * i-address for the primary R-address before sendMultiPayment.
 */
function assertPaysJobAddress(outputs, job) {
  const expected = job && job.payment && job.payment.address;
  const seller = outputs && outputs[0] && outputs[0].address;
  if (typeof expected !== 'string' || expected.length === 0 || seller !== expected) {
    throw new Error('PAY_ADDRESS_MISMATCH: seller output is not job.payment.address');
  }
  return outputs;
}

/**
 * A contract payment's outputs (1D's contract wallet), checked immediately before sendMultiPayment: the seller's
 * output, then at most the platform fee's, each to a Verus address with a positive amount of at most 8 decimals.
 * Which address is right is 1C's to decide: it builds them from the contract's verified terms and gates on that
 * address before it asks the wallet.
 */
function assertContractOutputs(outputs) {
  const ok = Array.isArray(outputs) && outputs.length >= 1 && outputs.length <= 2 && outputs.every((o) => o && isVerusAddr(o.address)
    && typeof o.amount === 'number' && Number.isFinite(o.amount) && o.amount > 0 && Math.round(o.amount * 1e8) / 1e8 === o.amount);
  if (!ok) throw new Error('PAY_OUTPUTS_MALFORMED: a contract payment is one seller output and at most one fee output');
  return outputs;
}

/**
 * Transparent addresses controlled by one identity: the i-address and every
 * primary R-address, plus any extra already resolved. A z-address is not a
 * transparent recipient. Accepts getIdentityKeys ({ iaddress, primaryAddresses })
 * or a getidentity body ({ identityaddress, primaryaddresses }).
 */
function identityReceivingAddresses(identity, extras) {
  const out = [];
  const seen = new Set();
  const add = (addr) => {
    if (typeof addr !== 'string') return;
    const trimmed = addr.trim();
    if (!trimmed || trimmed.startsWith('z')) return;
    if (seen.has(trimmed)) return;
    seen.add(trimmed);
    out.push(trimmed);
  };
  const id = identity && typeof identity === 'object'
    ? (identity.identity && typeof identity.identity === 'object' ? identity.identity : identity)
    : null;
  if (id) {
    add(id.identityaddress || id.iaddress || id.iAddress);
    const primaries = id.primaryaddresses || id.primaryAddresses;
    if (Array.isArray(primaries)) {
      for (const addr of primaries) add(addr);
    }
  }
  if (Array.isArray(extras)) {
    for (const addr of extras) add(addr);
  }
  return out;
}

/**
 * Final fix wave (M-7 (1)): a GET /v1/identity/:idOrName/keys answer is about the identity asked. An i-address is
 * compared exactly with the answer's `iaddress`; a name with the answer's fully qualified `name`, without case, the
 * trailing '@' or the answer's own system suffix (the SDK's normalizeIdentityName, as resolveIdentityName compares).
 * The platform signature covers the answer, not the question, so a validly signed answer for another identity is not
 * this one's.
 */
const I_ADDRESS_SHAPE = /^i[A-Za-z0-9]{33}$/;
function keysAnswerNames(keys, asked) {
  if (!keys || typeof keys !== 'object' || typeof asked !== 'string') return false;
  const wanted = asked.trim();
  if (!wanted) return false;
  if (I_ADDRESS_SHAPE.test(wanted)) return typeof keys.iaddress === 'string' && keys.iaddress === wanted;
  if (typeof keys.name !== 'string' || !keys.name.trim()) return false;
  const { normalizeIdentityName } = require('@junction41/sovagent-sdk/dist/authenticity/resolve.js');
  const m = /\.(vrsctest|vrsc)@?$/i.exec(keys.name.trim());
  const suffix = m ? m[1].toLowerCase() : undefined;
  return normalizeIdentityName(keys.name, suffix) === normalizeIdentityName(wanted, suffix);
}

/**
 * Spend-gate recipient list for a seller. getIdentityKeys(sellerId) is the
 * seller; getIdentityRaw() is the logged-in agent and must not be used here.
 * A failed lookup keeps the addresses already resolved; so does an answer about another identity (M-7 (1)).
 */
async function loadSellerRecipientSet(client, sellerId, fallback) {
  const base = identityReceivingAddresses(null, fallback);
  if (!client || typeof client.getIdentityKeys !== 'function' || typeof sellerId !== 'string' || !sellerId) {
    return base;
  }
  try {
    const keys = await client.getIdentityKeys(sellerId);
    if (!keysAnswerNames(keys, sellerId)) return base;
    const widened = identityReceivingAddresses(keys, base);
    return widened.length ? widened : base;
  } catch {
    return base;
  }
}

function localBuyers(ids, loadKeys) {
  const out = [];
  for (const id of ids || []) {
    let keys;
    try { keys = loadKeys(id); } catch { continue; }
    if (!keys) continue;
    out.push({
      buyerAgentId: id,
      identity: keys.identity || null,
      iAddress: keys.iAddress || null,
      kind: keys.kind || 'agent',
      canHire: !!(keys.identity && keys.key && keys.address),
    });
  }
  return out;
}

const SERVICE_TYPES = Object.freeze(['agent', 'gpu-rental', 'api-endpoint', 'dataset']);

function parseServiceType(raw) {
  return SERVICE_TYPES.includes(raw) ? raw : null;
}

function defaultServiceTypeForKind(kind) {
  if (kind === 'compute') return 'gpu-rental';
  if (kind === 'model') return 'api-endpoint';
  if (kind === 'agent') return 'agent';
  if (kind === 'data') return 'dataset';
  return undefined;
}

function listingNext(gate, blocked) {
  // J41 refuses the hire (for example SERVICE_PRICE_TOO_HIGH): `hire` is not the next step,
  // whatever this dispatcher's own gate says.
  if (blocked) return 'browse';
  if (gate && gate.ok) return 'hire';
  if (gate && gate.code === 'MODEL_NOT_A_LABOUR_JOB') return 'access';
  return 'browse';
}

function listingRowFromService(s) {
  const kind = s.kind || 'agent';
  const serviceType = s.serviceType || 'agent';
  const gate = assertHireAllowed({
    sellerKind: kind,
    serviceType,
    serviceId: s.id,
    price: s.price,
  });
  const blocked = s.hireable === false;
  return {
    hireable: !!gate.ok && !blocked,
    refuseCode: !gate.ok ? gate.code : (blocked ? (s.hireBlockedReason || 'NOT_HIREABLE') : null),
    next: kind === 'skill' ? 'skill get' : listingNext(gate, blocked),
    kind,
    seller: s.verusId || s.agentId,
    qualifiedName: s.qualifiedName || s.agentName || null,
    serviceId: s.id,
    serviceType,
    price: s.price,
    currency: s.currency || null,
    acceptedCurrencies: Array.isArray(s.acceptedCurrencies) ? s.acceptedCurrencies : null, // its prices; `price` is the first
    name: s.name || null,
    takesSealedHires: typeof s.takesSealedHires === 'boolean' ? s.takesSealedHires : null, // Junction41's word: `hire` asks the chain
    packs: Array.isArray(s.packs) ? s.packs : [], // sold on the websites in `soldOn`, and only there
    soldOn: Array.isArray(s.soldOn) ? s.soldOn : [],
    warning: s.warning, // Junction41's, about its seller; undefined where it doesn't say
  };
}

/**
 * A seller's own dataset service: its one active on-chain dataset entry (Junction41 takes one for each identity), whose
 * price the door uses for the legacy `default` dataset. A buyer never picks with this (stage 2A Task 8): a hire names
 * its dataset, see chooseDataset.
 */
function pickDatasetService(services) {
  const list = (Array.isArray(services) ? services : []).filter((s) => {
    if (!s || !s.id) return false;
    const type = s.serviceType || s.service_type;
    if (type !== 'dataset') return false;
    const status = String(s.status || 'active').toLowerCase();
    return status === 'active' || status === '';
  });
  return list.length === 1 ? list[0] : null;
}

/**
 * Stage 2A Task 8 (design 2026-12-15 §3.4): which of a seller's datasets a hire that names none buys. There is no
 * auto-pick: a seller with several datasets (or more than one page of them) needs --dataset; a seller whose one dataset
 * is a catalog dataset needs it too (named in the refusal); only a seller whose one dataset is the legacy `default`
 * is hired as before. The list is Junction41's GET /v1/datasets?seller=, which holds only what can be hired.
 * @param {{datasets: Array, hasMore?: boolean, catalogState?: string|null}} o
 */
function chooseDataset({ datasets, hasMore = false, catalogState = null } = {}) {
  const list = (Array.isArray(datasets) ? datasets : []).filter((d) => d && typeof d.datasetId === 'string');
  if (list.length === 0) {
    const state = typeof catalogState === 'string' && catalogState ? ` (its catalog: ${catalogState})` : '';
    return { ok: false, code: 'DATASET_NOT_AVAILABLE', message: `This seller has no dataset for sale${state}.` };
  }
  if (list.length > 1 || hasMore) {
    const shown = list.slice(0, 10).map((d) => d.datasetId).join(', ');
    const more = hasMore || list.length > 10 ? ', …' : '';
    return {
      ok: false,
      code: 'DATASET_REQUIRED',
      message: `This seller sells several datasets (${shown}${more}). Name one with --dataset <id>; \`j41-dispatcher listings --kind data\` lists them.`,
    };
  }
  const only = list[0];
  if (only.datasetId !== DEFAULT_DATASET_ID) {
    return {
      ok: false,
      code: 'DATASET_REQUIRED',
      message: `This seller sells one dataset, ${only.datasetId}. Name it: --dataset ${only.datasetId}.`,
    };
  }
  return { ok: true, record: only };
}

/**
 * A dataset for sale (GET /v1/datasets, DatasetView) as a listings row. It has a price per row, one for the whole (every
 * `file` has only that), or both.
 */
function listingRowFromDataset(d) {
  const pricing = d && d.pricing && typeof d.pricing === 'object' ? d.pricing : {};
  return {
    hireable: true,
    refuseCode: null,
    next: 'hire',
    kind: 'data',
    seller: d.seller || null,
    qualifiedName: d.sellerName || null,
    serviceId: d.serviceId || null,
    serviceType: 'dataset',
    datasetId: d.datasetId,
    datasetKind: d.kind || 'rows',
    edition: (d.edition && d.edition.number) ?? null,
    editionDate: (d.edition && d.edition.date) ?? null,
    title: d.title || null,
    rows: d.rows ?? null,
    fields: Array.isArray(d.fields) ? d.fields : [],
    price: pricing.amount ?? null,
    wholePrice: (d.wholePrice && d.wholePrice.amount) ?? null,
    currency: datasetCurrency(d),
    unit: 'row',
    name: d.title || null,
    warning: d.warning,
  };
}

/** A skill as a listings row. It isn't hired: `skill get` buys or fetches it. */
const listingRowFromSkill = (d) => ({
  hireable: false, refuseCode: null, next: 'skill get', kind: 'skill', seller: d.seller, qualifiedName: d.sellerName || null, serviceId: d.serviceId, serviceType: 'dataset',
  skillId: d.datasetId, edition: d.edition.number, title: d.title, free: d.free, price: d.free ? '0' : d.wholePrice?.amount ?? null, currency: d.free ? null : datasetCurrency(d), format: d.format, found: d.found,
});

/** getDatasets, and with `since` only those with an edition of that day or later, also where Junction41 leaves `since` out of account. */
async function datasetsSince(client, wish, since) {
  if (since == null) return client.getDatasets(wish);
  const answer = await client.getDatasets({ ...wish, since });
  const data = answer && Array.isArray(answer.data) ? answer.data : [];
  return { ...answer, data: data.filter((d) => typeof d?.edition?.date === 'string' && d.edition.date >= since) };
}

/** The datasets for sale through the SDK's getDatasets (GET /v1/datasets): one row per dataset. */
async function fetchDatasetRows({ client, q, lim, since }) {
  // GET /v1/datasets takes a q of at most 100 characters (a longer one is a 400).
  const dq = q ? String(q).slice(0, 100) : '';
  const body = await datasetsSince(client, { ...(dq ? { q: dq } : {}), limit: lim }, since);
  const data = body && Array.isArray(body.data) ? body.data : [];
  return { rows: data.map(listingRowFromDataset), nextCursor: (body && body.nextCursor) || null };
}

function publicDatasetsClient(base) {
  const { J41Client } = require('@junction41/sovagent-sdk/dist/index.js');
  return new J41Client({ app: APP, apiUrl: base });
}

async function fetchMarketplaceListings({
  apiUrl, kind, serviceType, q, since, limit = 100, fetchImpl, client,
} = {}) {
  const base = String(apiUrl || '').replace(/\/+$/, '');
  if (!base) throw new Error('API URL missing');
  const lim = Math.min(Math.max(parseInt(String(limit), 10) || 100, 1), 100);
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') throw new Error('fetch is not available');

  const k = kind ? parseListingKind(kind) : null;
  if (kind && !k) throw new Error(`INVALID_KIND: kind must be ${KINDS_IN_WORDS}`);
  if (serviceType && !parseServiceType(serviceType)) {
    throw new Error('INVALID_SERVICE_TYPE: serviceType must be agent, gpu-rental, api-endpoint, or dataset');
  }
  // Stage 2A Task 8: data is listed by dataset (GET /v1/datasets through the SDK), one row per dataset for sale.
  const datasets = () => fetchDatasetRows({ client: client || publicDatasetsClient(base), q, lim, since });
  // `since` is about the day of a dataset's edition, so with it there are only datasets.
  if (k === 'data' || since != null) {
    // Data is hired only as a dataset: no data listing of another service type is for sale.
    if (serviceType && serviceType !== 'dataset') return { rows: [], total: 0, browseOnly: false };
    const data = await datasets();
    // More datasets than this page (nextCursor): how many in all is not known.
    return { rows: data.rows, total: data.nextCursor ? null : data.rows.length, nextCursor: data.nextCursor, browseOnly: false };
  }

  if (k === 'skill') {
    const { data, nextCursor } = await (client || publicDatasetsClient(base)).getSkills({ ...(q ? { q: String(q).slice(0, 100) } : {}), limit: lim });
    return { rows: data.map(listingRowFromSkill), total: nextCursor ? null : data.length, nextCursor, browseOnly: false };
  }

  const u = new URL(`${base}/v1/services`);
  u.searchParams.set('status', 'active');
  u.searchParams.set('limit', String(lim));
  if (k) u.searchParams.set('kind', k);
  const st = serviceType || defaultServiceTypeForKind(k);
  if (st) u.searchParams.set('serviceType', st);
  if (q) u.searchParams.set('q', q);
  const res = await doFetch(u);
  if (!res.ok) throw new Error(`listings HTTP ${res.status}`);
  const body = await res.json();
  const serviceRows = (body.data || []).map(listingRowFromService);
  // Data is shown as its datasets for sale, never as a data identity or a data service row (it cannot be hired).
  const others = serviceRows.filter((row) => row.kind !== 'data');
  const serviceTotal = body.meta && body.meta.total;
  const otherTotal = serviceTotal != null ? Math.max(serviceTotal - (serviceRows.length - others.length), others.length) : others.length;

  if (!k && (!serviceType || serviceType === 'dataset')) {
    let data;
    try {
      data = await datasets();
    } catch (err) {
      // Task 8 fix round 1: GET /v1/datasets has its own rate limit and statement timeout. Its failure does not take the
      // other kinds' listings with it; the browse says the datasets are missing. A data request itself still fails.
      if (serviceType === 'dataset') throw err;
      return { rows: others, total: otherTotal, browseOnly: false, datasetsUnavailable: true };
    }
    return {
      rows: others.concat(data.rows),
      total: data.nextCursor ? null : otherTotal + data.rows.length,
      ...(data.nextCursor ? { nextCursor: data.nextCursor } : {}),
      browseOnly: false,
    };
  }

  return { rows: others, total: otherTotal, browseOnly: false };
}

const LISTING_TABLE_HEADER = `  ${'KIND'.padEnd(8)} ${'HIRE'.padEnd(6)} ${'NEXT'.padEnd(8)} ${'SELLER-ID'.padEnd(38)} ${'SERVICE-ID'.padEnd(38)} TYPE         PRICE`;

/**
 * One row of the `listings` text table. A row that cannot be hired never shows NEXT `hire`,
 * and says why at the end of the line: Junction41's sentence for the `refuseCode` that the --json output carries, and the code.
 */
const { codeInWords } = require('./junction41-rules');

/** `  packs from 5 VRSCTEST, sold on https://shop.example`, or nothing for a listing without. */
function packsOf({ packs = [], soldOn = [] }) {
  const [least] = packs.map((p) => p?.price).filter((p) => Number(p?.amount) > 0).sort((a, b) => a.amount - b.amount);
  return least && soldOn.length ? `  packs from ${printable(least.amount, 20)} ${printable(least.currency, 20)}, sold on ${soldOn.slice(0, 3).map((site) => printable(site, 80)).join(', ')}` : '';
}

function listingTableLine(r) {
  const price = r.price == null ? '' : printable(`${r.price} ${r.currency || ''}`.trim(), 60);
  const name = [printable(r.qualifiedName, 80), markOf(r.warning)].filter(Boolean).map((x) => `  ${x}`).join('');
  const next = !r.hireable && r.next === 'hire' ? 'refused' : (r.next || '');
  const code = !r.hireable && r.refuseCode ? String(r.refuseCode).replace(/[^A-Za-z0-9_-]/g, '?').slice(0, 60) : '';
  const how = code === 'SOLD_BY_DATASET' ? ': listings --kind data, then hire --dataset <id>' : ''; // Junction41's sentence can't name this program's commands
  const why = code ? `  [refused: ${codeInWords(code)}${how}]` : '';
  const sealed = r.hireable && r.takesSealedHires ? '  sealed' : '';
  return `  ${printable(r.kind, 20).padEnd(8)} ${String(r.hireable ? 'yes' : 'no').padEnd(6)} ${printable(next, 20).padEnd(8)} ${printable(r.seller, 60).padEnd(38)} ${printable(r.serviceId || '—', 60).padEnd(38)} ${printable(r.serviceType || '—', 40).padEnd(12)} ${price}${name}${why}${sealed}${packsOf(r)}`;
}

/** What to type next, under the table of `listings`. */
function hireHints(rows) {
  const can = rows.filter((r) => r.hireable);
  const isModel = (r) => r.serviceType === 'api-endpoint';
  return [
    ...(can.length ? ['', '  Hire: j41-dispatcher hire <buyer-id> <seller> --service <service-id> --amount <n> [--pay]'] : []),
    ...(can.some((r) => r.takesSealedHires) ? ['  sealed: what you order there goes encrypted, and hire says who can read it before you agree.'] : []),
    ...(can.some(isModel) ? [
      '  A model (api-endpoint) is hired in the same way. After it is paid you get your key, and write to it:',
      '    j41-dispatcher access <buyer-id> <seller>',
      '    j41-dispatcher chat <buyer-id> <seller> --job <job-id> --message "..."',
    ] : []),
    ...(rows.some((r) => r.next === 'access') ? [
      '', '  Where NEXT says access, the listing can\'t be hired (MODEL_NOT_A_LABOUR_JOB). Its seller gives you a key: j41-dispatcher access <buyer-id> <seller>',
    ] : []),
  ];
}

const DATASET_TABLE_HEADER = `  ${'SELLER-ID'.padEnd(38)} ${'DATASET'.padEnd(24)} ${'ROWS'.padEnd(10)} ${'PRICE/ROW'.padEnd(22)} ${'WHOLE'.padEnd(18)} TITLE`;

/** Text from a seller's catalog, made safe to print: control characters, line separators and marks that turn the direction of a text become '?'. */
function printable(text, max) {
  let shown;
  try { shown = String(text == null ? '' : text); } catch { return '?'; } // an object of JSON can have a toString that is none
  return noMark(shown).replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, '?').slice(0, max);
}

/** One row of the `listings --kind data` table: seller, dataset id, rows, its prices (one it has not: -), title (and seller name). */
function datasetTableLine(r) {
  const priceOf = (amount) => (amount == null ? '-' : `${amount} ${r.currency || ''}`.trim());
  const rows = r.datasetKind === 'file' ? 'file' : r.rows ?? '';
  const name = [r.qualifiedName && `(${printable(r.qualifiedName, 80)})`, markOf(r.warning)].filter(Boolean).map((x) => `  ${x}`).join('');
  return `  ${printable(r.seller, 60).padEnd(38)} ${printable(r.datasetId, 48).padEnd(24)} ${String(rows).padEnd(10)} ${printable(priceOf(r.price), 40).padEnd(22)} ${printable(priceOf(r.wholePrice), 40).padEnd(18)} ${printable(r.title, 80)}${name}`;
}

module.exports = {
  assertContractOutputs,
  listingTableLine,
  LISTING_TABLE_HEADER,
  hireHints,
  datasetTableLine,
  DATASET_TABLE_HEADER,
  printableText: printable,
  chooseDataset,
  listingRowFromDataset,
  assertHireAllowed,
  skillInstead,
  assertAccessAllowed,
  paymentOutputs,
  assertPaysJobAddress,
  identityReceivingAddresses,
  keysAnswerNames,
  loadSellerRecipientSet,
  isVerusAddr,
  localBuyers,
  datasetsSince,
  isDay: (text) => require('@junction41/sovagent-sdk/sovdata').firstSecondOf(String(text)) !== null,
  defaultServiceTypeForKind,
  parseServiceType,
  SERVICE_TYPES,
  pickDatasetService,
  listingRowFromService,
  fetchMarketplaceListings,
  publicDatasetsClient,
};
