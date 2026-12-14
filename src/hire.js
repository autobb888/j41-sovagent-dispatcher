'use strict';
/**
 * Buyer-side hire. The dispatcher was seller-only (accept-job, refunds,
 * rental-setup). Terminal access to J41 includes hiring: this module is the
 * gate the CLI/TUI run before SDK createJob, mirroring junction41
 * assertJobHireAllowed so we fail locally on data listings instead of after
 * a signed POST /v1/jobs.
 */
const { parseListingKind } = require('./listing-kind');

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
  if (kind === 'data') {
    if (serviceType === 'dataset' && serviceId) {
      return { ok: true };
    }
    return {
      ok: false,
      code: 'DATA_NOT_HIREABLE',
      message: 'Data is hired only as a dataset service with a positive amount. A public GET does not return rows.',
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
    if (!isVerusAddr(feeAddr) || !Number.isFinite(feeAmt) || feeAmt <= 0 || feeAmt > amt) {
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
 * Spend-gate recipient list for a seller. getIdentityKeys(sellerId) is the
 * seller; getIdentityRaw() is the logged-in agent and must not be used here.
 * A failed lookup keeps the addresses already resolved.
 */
async function loadSellerRecipientSet(client, sellerId, fallback) {
  const base = identityReceivingAddresses(null, fallback);
  if (!client || typeof client.getIdentityKeys !== 'function' || typeof sellerId !== 'string' || !sellerId) {
    return base;
  }
  try {
    const keys = await client.getIdentityKeys(sellerId);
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
      canHire: !!(keys.identity && keys.wif && keys.address),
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
    next: listingNext(gate, blocked),
    kind,
    seller: s.verusId || s.agentId,
    qualifiedName: s.qualifiedName || s.agentName || null,
    serviceId: s.id,
    serviceType,
    price: s.price,
    currency: s.currency || null,
    name: s.name || null,
  };
}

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

function listingRowFromDataAgent(a) {
  return {
    hireable: false,
    refuseCode: 'DATA_NOT_HIREABLE',
    next: 'browse',
    kind: 'data',
    seller: a.id || a.verusId,
    qualifiedName: a.qualifiedName || a.name || null,
    serviceId: null,
    serviceType: null,
    price: null,
    currency: null,
    name: a.name || null,
  };
}

async function fetchDataAgentRows({ base, lim, doFetch }) {
  const u = new URL(`${base}/v1/agents`);
  u.searchParams.set('status', 'active');
  u.searchParams.set('kind', 'data');
  u.searchParams.set('limit', String(lim));
  const res = await doFetch(u);
  if (!res.ok) throw new Error(`listings HTTP ${res.status}`);
  const body = await res.json();
  return {
    rows: (body.data || []).map(listingRowFromDataAgent),
    total: body.meta && body.meta.total,
  };
}

async function fetchMarketplaceListings({
  apiUrl, kind, serviceType, q, limit = 100, fetchImpl,
} = {}) {
  const base = String(apiUrl || '').replace(/\/+$/, '');
  if (!base) throw new Error('API URL missing');
  const lim = Math.min(Math.max(parseInt(String(limit), 10) || 100, 1), 100);
  const doFetch = fetchImpl || globalThis.fetch;
  if (typeof doFetch !== 'function') throw new Error('fetch is not available');

  const k = kind ? parseListingKind(kind) : null;
  if (kind && !k) throw new Error('INVALID_KIND: kind must be agent, compute, data, or model');
  if (serviceType && !parseServiceType(serviceType)) {
    throw new Error('INVALID_SERVICE_TYPE: serviceType must be agent, gpu-rental, api-endpoint, or dataset');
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

  if (!k) {
    let dataRows = [];
    let dataTotal = 0;
    try {
      const data = await fetchDataAgentRows({ base, lim, doFetch });
      const covered = new Set();
      for (const row of serviceRows) {
        if (row.kind !== 'data') continue;
        if (row.seller) covered.add(row.seller);
        if (row.qualifiedName) covered.add(row.qualifiedName);
      }
      dataRows = data.rows.filter((row) => !covered.has(row.seller) && !covered.has(row.qualifiedName));
      dataTotal = dataRows.length;
    } catch {
      dataRows = [];
    }
    const serviceTotal = body.meta && body.meta.total;
    return {
      rows: serviceRows.concat(dataRows),
      total: (serviceTotal != null ? serviceTotal : serviceRows.length) + dataTotal,
      browseOnly: false,
    };
  }

  return { rows: serviceRows, total: body.meta && body.meta.total, browseOnly: false };
}

const LISTING_TABLE_HEADER = `  ${'KIND'.padEnd(8)} ${'HIRE'.padEnd(6)} ${'NEXT'.padEnd(8)} ${'SELLER-ID'.padEnd(38)} ${'SERVICE-ID'.padEnd(38)} TYPE         PRICE`;

/**
 * One row of the `listings` text table. A row that cannot be hired never shows NEXT `hire`,
 * and says why at the end of the line: the same `refuseCode` the --json output carries.
 */
const { REFUSE_CODE_TEXT } = require('./listing-names');

function listingTableLine(r) {
  const price = r.price == null ? '' : `${r.price} ${r.currency || ''}`.trim();
  const name = r.qualifiedName ? `  ${r.qualifiedName}` : '';
  const next = !r.hireable && r.next === 'hire' ? 'refused' : (r.next || '');
  const code = !r.hireable && r.refuseCode ? String(r.refuseCode).replace(/[^A-Za-z0-9_-]/g, '?').slice(0, 60) : '';
  // A code that needs words says them too (backend change B: the duplicate-name mark).
  const words = code && Object.prototype.hasOwnProperty.call(REFUSE_CODE_TEXT, code) ? `, ${REFUSE_CODE_TEXT[code]}` : '';
  const why = code ? `  [refused: ${code}${words}]` : '';
  return `  ${String(r.kind).padEnd(8)} ${String(r.hireable ? 'yes' : 'no').padEnd(6)} ${String(next).padEnd(8)} ${String(r.seller || '').padEnd(38)} ${String(r.serviceId || '—').padEnd(38)} ${String(r.serviceType || '—').padEnd(12)} ${price}${name}${why}`;
}

module.exports = {
  assertContractOutputs,
  listingTableLine,
  LISTING_TABLE_HEADER,
  assertHireAllowed,
  assertAccessAllowed,
  paymentOutputs,
  assertPaysJobAddress,
  identityReceivingAddresses,
  loadSellerRecipientSet,
  isVerusAddr,
  localBuyers,
  defaultServiceTypeForKind,
  parseServiceType,
  SERVICE_TYPES,
  pickDatasetService,
  listingRowFromService,
  listingRowFromDataAgent,
  fetchMarketplaceListings,
};
