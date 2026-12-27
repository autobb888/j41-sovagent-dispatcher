'use strict';
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const {
  assertHireAllowed,
  pickDatasetService,
  assertAccessAllowed,
  paymentOutputs,
  localBuyers,
  fetchMarketplaceListings,
} = require('../src/hire');

test('hire gate matches platform: agent labour ok, dataset service ok, bare data refused', () => {
  assert.equal(assertHireAllowed({ sellerKind: 'agent', serviceId: 's1' }).ok, true);
  const bare = assertHireAllowed({ sellerKind: 'data', serviceType: 'agent', serviceId: 's1' });
  assert.equal(bare.ok, false);
  assert.equal(bare.code, 'DATA_NOT_HIREABLE');
  assert.equal(assertHireAllowed({
    sellerKind: 'data', serviceType: 'dataset', serviceId: 's1',
  }).ok, true);
});

test('one active dataset service is selected; two or none are not', () => {
  const one = pickDatasetService([
    { id: 'svc-1', serviceType: 'dataset', status: 'active', price: 0 },
    { id: 'other', serviceType: 'agent', status: 'active' },
  ]);
  assert.equal(one.id, 'svc-1');
  assert.equal(pickDatasetService([
    { id: 'a', serviceType: 'dataset', status: 'active' },
    { id: 'b', serviceType: 'dataset', status: 'active' },
  ]), null);
  assert.equal(pickDatasetService([{ id: 'a', serviceType: 'dataset', status: 'inactive' }]), null);
});

test('access is allowed only when some service is api-endpoint', () => {
  assert.equal(assertAccessAllowed({
    sellerKind: 'model',
    services: [{ serviceType: 'agent' }],
  }).code, 'ACCESS_NOT_API_ENDPOINT');
  assert.equal(assertAccessAllowed({ sellerKind: 'data', services: [] }).code, 'ACCESS_NOT_API_ENDPOINT');
  assert.equal(assertAccessAllowed({
    sellerKind: 'model',
    services: [{ serviceType: 'api-endpoint' }],
  }).ok, true);
});

test('a priced model session is a hire; price 0 and other api-endpoint pairings are not', () => {
  assert.equal(assertHireAllowed({ sellerKind: 'compute', serviceType: 'gpu-rental', serviceId: 's1' }).ok, true);
  assert.equal(assertHireAllowed({ sellerKind: 'compute', serviceType: 'api-endpoint', serviceId: 's1' }).code, 'MODEL_NOT_A_LABOUR_JOB');
  const priced = assertHireAllowed({ sellerKind: 'model', serviceType: 'api-endpoint', serviceId: 's1', price: 0.01 });
  assert.equal(priced.ok, true);
  const zero = assertHireAllowed({ sellerKind: 'model', serviceType: 'api-endpoint', serviceId: 's1', price: 0 });
  assert.equal(zero.code, 'MODEL_PRICE_UNSET');
  const missing = assertHireAllowed({ sellerKind: 'model', serviceType: 'api-endpoint', serviceId: 's1' });
  assert.equal(missing.code, 'MODEL_PRICE_UNSET');
  assert.equal(assertHireAllowed({ sellerKind: 'model', serviceType: 'gpu-rental', serviceId: 's1' }).code, 'MODEL_NOT_A_LABOUR_JOB');
  const api = assertHireAllowed({ sellerKind: 'agent', serviceType: 'api-endpoint', serviceId: 's1', price: 0.01 });
  assert.equal(api.code, 'MODEL_NOT_A_LABOUR_JOB');
  assert.doesNotMatch(api.message, /POST \/v1\/proxy\/access/);
});

test('paymentOutputs refuses missing/malformed addresses and implausible fees', () => {
  assert.throws(() => paymentOutputs({ payment: {} }, 1), /No payment address/);
  assert.throws(() => paymentOutputs({ payment: { address: 'not-an-address' } }, 1), /malformed payment address/);
  const addr = 'R' + 'A'.repeat(33);
  const fee = 'i' + 'B'.repeat(33);
  const outs = paymentOutputs({
    payment: { address: addr, platformFeeAddress: fee, feeAmount: 0.05 },
  }, 1);
  assert.equal(outs.length, 2);
  assert.equal(outs[0].amount, 1);
  assert.throws(() => paymentOutputs({
    payment: { address: addr, platformFeeAddress: fee, feeAmount: 2 },
  }, 1), /implausible/);
});

test('CLI registers hire; TUI exposes buyer hire; plan no longer claims dispatcher cannot hire', () => {
  const cli = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
  const dash = fs.readFileSync(path.join(__dirname, '../src/dashboard.js'), 'utf8');
  assert.match(cli, /\.command\('hire <buyer-agent-id> <seller>'\)/);
  assert.match(cli, /--pay/);
  assert.match(dash, /hireScreen/);
  assert.match(dash, /Hire a listing \(this fleet as buyer\)/);
});

test('localBuyers lists hire-as ids and flags unregistered keys', () => {
  const rows = localBuyers(['a1', 'a2', 'a3', 'missing'], (id) => {
    if (id === 'a1') return { identity: 'alice.agentplatform@', iAddress: 'iAlice', key: {}, address: 'Ralice' };
    if (id === 'a3') return { identity: 'bob.agentplatform@', iAddress: 'iBob', key: null, address: 'Rbob' };
    if (id === 'a2') return { address: 'Ronly' };
    return null;
  });
  assert.equal(rows.length, 3);
  assert.equal(rows[0].buyerAgentId, 'a1');
  assert.equal(rows[0].canHire, true);
  assert.equal(rows[1].canHire, false);
  assert.equal(rows[2].canHire, false, 'a name, but no key');
});

test('fetchMarketplaceListings refuses unknown kind/serviceType instead of sending them', async () => {
  await assert.rejects(
    () => fetchMarketplaceListings({ apiUrl: 'https://api.example', kind: 'nope', fetchImpl: async () => { throw new Error('should not fetch'); } }),
    /INVALID_KIND/,
  );
  await assert.rejects(
    () => fetchMarketplaceListings({ apiUrl: 'https://api.example', serviceType: 'nope', fetchImpl: async () => { throw new Error('should not fetch'); } }),
    /INVALID_SERVICE_TYPE/,
  );
});

// Stage 2A Task 8: data is listed by dataset, from GET /v1/datasets (SDK getDatasets); see hire-listings.test.js.
const datasetsClient = (data = []) => ({ calls: [], async getDatasets(p) { this.calls.push(p); return { data, nextCursor: null }; } });
const DATASET_ROW = {
  seller: 'iData', sellerName: 'set.agentplatform@', datasetId: 'default', title: 'Set', rows: 3, bytes: 10, fields: [],
  pricing: { currency: 'VRSCTEST', amount: '0.0001' }, contractTerms: null, contractTermsHash: null, serviceId: 'svc-data', catalogState: 'legacy',
};

test('fetchMarketplaceListings lists a dataset for sale as hireable', async () => {
  const calls = [];
  const client = datasetsClient([DATASET_ROW]);
  const fetchImpl = async (url) => {
    calls.push(String(url));
    const u = new URL(String(url));
    if (u.pathname.endsWith('/agents') || u.searchParams.get('serviceType') === 'dataset') {
      throw new Error('data is read from /v1/datasets');
    }
    return {
      ok: true,
      json: async () => ({
        data: [{ id: 'svc1', verusId: 'iSeller', qualifiedName: 'gpu.agentplatform@', kind: 'compute', serviceType: 'gpu-rental', price: 1, currency: 'VRSCTEST', name: 'card' }],
        meta: { total: 1 },
      }),
    };
  };
  const data = await fetchMarketplaceListings({ apiUrl: 'https://api.example', kind: 'data', fetchImpl, client });
  assert.equal(data.browseOnly, false);
  assert.equal(data.rows[0].hireable, true);
  assert.equal(data.rows[0].serviceType, 'dataset');
  assert.equal(data.rows[0].serviceId, 'svc-data');
  assert.equal(data.rows[0].datasetId, 'default');
  assert.equal(data.rows[0].refuseCode, null);
  assert.equal(calls.length, 0);
  assert.deepEqual(client.calls, [{ limit: 100 }]);

  const compute = await fetchMarketplaceListings({ apiUrl: 'https://api.example/', kind: 'compute', fetchImpl, client });
  assert.equal(compute.browseOnly, false);
  assert.equal(compute.rows[0].seller, 'iSeller');
  assert.equal(compute.rows[0].serviceId, 'svc1');
  assert.match(calls[0], /serviceType=gpu-rental/);
});

test('CLI buyers and listings commands exist; TUI can browse marketplace ids', () => {
  const cli = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
  const dash = fs.readFileSync(path.join(__dirname, '../src/dashboard.js'), 'utf8');
  assert.match(cli, /\.command\('buyers'\)/);
  assert.match(cli, /\.command\('listings'\)/);
  assert.match(dash, /Browse marketplace/);
  assert.match(dash, /fetchMarketplaceListings/);
});

test('listings default limit is 100; TUI browse does not cap at 24', async () => {
  const cli = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
  const dash = fs.readFileSync(path.join(__dirname, '../src/dashboard.js'), 'utf8');
  const listings = cli.slice(cli.indexOf(".command('listings')"), cli.indexOf(".command('listings')") + 1200);
  assert.match(listings, /\.option\('--limit <n>', 'Max rows', '100'\)/);
  assert.doesNotMatch(dash, /limit:\s*24/);

  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(String(url));
    if (String(url).includes('/v1/agents')) {
      return { ok: true, json: async () => ({ data: [], meta: { total: 0 } }) };
    }
    return { ok: true, json: async () => ({ data: new Array(27).fill(0).map((_, i) => ({
      id: `s${i}`, verusId: `i${i}`, kind: 'agent', serviceType: 'agent', price: 1,
    })), meta: { total: 27 } }) };
  };
  const result = await fetchMarketplaceListings({ apiUrl: 'https://api.example', fetchImpl, client: datasetsClient() });
  assert.equal(result.rows.filter((r) => r.kind !== 'data').length, 27);
  assert.match(calls[0], /limit=100/);
});

test('a priced model listing is hireable; default browse includes the datasets for sale', async () => {
  const fetchImpl = async (url) => {
    const u = String(url);
    if (u.includes('/v1/agents')) throw new Error('data identities are not read: the datasets list is what can be hired');
    const all = [
      { id: 'svc-agent', verusId: 'iAgent', kind: 'agent', serviceType: 'agent', price: 1 },
      { id: 'svc-model', verusId: 'iModel', kind: 'model', serviceType: 'api-endpoint', price: 0.01, qualifiedName: 'duskseek.agentplatform@' },
    ];
    const kind = new URL(u).searchParams.get('kind');
    const data = kind ? all.filter((s) => s.kind === kind) : all;
    return {
      ok: true,
      json: async () => ({ data, meta: { total: data.length } }),
    };
  };
  const client = datasetsClient([{ ...DATASET_ROW, seller: 'iData', sellerName: 'pippinapples.agentplatform@' }]);
  const mixed = await fetchMarketplaceListings({ apiUrl: 'https://api.example', fetchImpl, client });
  const agent = mixed.rows.find((r) => r.kind === 'agent');
  const model = mixed.rows.find((r) => r.kind === 'model');
  const data = mixed.rows.find((r) => r.kind === 'data');
  assert.equal(agent.hireable, true);
  assert.equal(agent.next, 'hire');
  assert.equal(model.hireable, true);
  assert.equal(model.refuseCode, null);
  assert.equal(model.next, 'hire');
  assert.equal(data.hireable, true);
  assert.equal(data.refuseCode, null);
  assert.equal(data.next, 'hire');
  assert.equal(data.datasetId, 'default');
  assert.equal(data.qualifiedName, 'pippinapples.agentplatform@');

  const modelsOnly = await fetchMarketplaceListings({ apiUrl: 'https://api.example', kind: 'model', fetchImpl, client });
  assert.equal(modelsOnly.rows.every((r) => r.hireable === true), true);
  assert.equal(modelsOnly.rows.every((r) => r.next === 'hire'), true);
});

test('CLI chat names the paid job; a refused model pairing is still named', () => {
  const cli = fs.readFileSync(path.join(__dirname, '../src/cli.js'), 'utf8');
  const dash = fs.readFileSync(path.join(__dirname, '../src/dashboard.js'), 'utf8');
  assert.match(cli, /\.command\('access <buyer-agent-id> <seller>'\)/);
  assert.match(cli, /\.command\('chat <buyer-agent-id> <seller>'\)/);
  const chat = cli.slice(cli.indexOf(".command('chat <buyer-agent-id> <seller>')"), cli.indexOf(".command('chat <buyer-agent-id> <seller>')") + 800);
  assert.match(chat, /--job/);
  assert.match(dash, /j41-dispatcher access/);
  assert.match(dash, /MODEL_NOT_A_LABOUR_JOB/);
  assert.match(dash, /--job <job-id>/);
});

test('under the table: how each kind in it is bought, and which can\'t be hired', () => {
  const { hireHints, listingRowFromService } = require('../src/hire');
  const row = (kind, serviceType, more = {}) => listingRowFromService({ id: 's1', kind, serviceType, price: 2, currency: 'VRSCTEST', verusId: 'iSeller', ...more });
  const [work, model, refused] = [row('agent', 'agent'), row('model', 'api-endpoint'), row('agent', 'api-endpoint')];
  assert.deepEqual([model.hireable, refused.hireable, refused.next], [true, false, 'access']);
  const said = (...rows) => hireHints(rows).join('\n');
  assert.match(said(work, model), /Hire: j41-dispatcher hire [^]*A model \(api-endpoint\) is hired in the same way[^]*j41-dispatcher access <buyer-id> <seller>\n[^]*j41-dispatcher chat /);
  assert.doesNotMatch(said(work, model), /can't be hired|not a hire/);
  assert.match(said(model, refused), /is hired in the same way[^]*Where NEXT says access, the listing can't be hired \(MODEL_NOT_A_LABOUR_JOB\)/, 'one that can\'t doesn\'t speak for the others');
  assert.doesNotMatch(said(work), /model|access/i);
  assert.deepEqual(hireHints([]), []);
});

// ── Smoke 12-12 F6: a listing J41 refuses does not read as "next: hire" ──────

test('a listing J41 refuses: the row does not say hire, and the table shows the reason', () => {
  const { listingRowFromService, listingTableLine, LISTING_TABLE_HEADER } = require('../src/hire');
  const base = { id: 'svc-huge', kind: 'agent', serviceType: 'agent', price: 2000000, currency: 'VRSCTEST', verusId: 'iSeller', qualifiedName: 'smoketest@' };

  const refused = listingRowFromService({ ...base, hireable: false, hireBlockedReason: 'SERVICE_PRICE_TOO_HIGH' });
  assert.equal(refused.hireable, false);
  assert.equal(refused.refuseCode, 'SERVICE_PRICE_TOO_HIGH');
  assert.notEqual(refused.next, 'hire');
  const line = listingTableLine(refused);
  assert.match(line, /\[refused: The price .* \(SERVICE_PRICE_TOO_HIGH\)\]$/);
  assert.match(line, /^\s+agent\s+no\s+browse\s+iSeller/);
  assert.doesNotMatch(line, /\bhire\b/);

  // A hireable row is unchanged: yes, hire, no reason.
  const ok = listingRowFromService({ ...base, id: 'svc-cheap', price: 10 });
  assert.equal(ok.next, 'hire');
  const okLine = listingTableLine(ok);
  assert.match(okLine, /^\s+agent\s+yes\s+hire\s+iSeller/);
  assert.doesNotMatch(okLine, /refused/);
  assert.match(okLine, /10 VRSCTEST {2}smoketest@$/);

  // A row from an older build that still carries next:'hire' while refused is not printed as hire either.
  const stale = listingTableLine({ ...refused, next: 'hire' });
  assert.match(stale, /^\s+agent\s+no\s+refused\s+/);
  assert.match(stale, /\(SERVICE_PRICE_TOO_HIGH\)\]$/);

  // The columns still line up with the header.
  assert.equal(line.indexOf('iSeller'), LISTING_TABLE_HEADER.indexOf('SELLER-ID'));
  assert.equal(okLine.indexOf('iSeller'), LISTING_TABLE_HEADER.indexOf('SELLER-ID'));
  // A refuse code is printed as a code, not as terminal control text.
  assert.doesNotMatch(listingTableLine({ ...refused, refuseCode: 'X\u001b[31mY' }), /\u001b/);
  // Who takes sealed hires stands at the end, and only where they can be hired and Junction41 says so.
  const sealed = (more) => listingRowFromService({ id: 's', verusId: 'iSeller', kind: 'agent', serviceType: 'agent', price: '1', currency: 'VRSCTEST', hireable: true, ...more });
  assert.deepEqual([{ takesSealedHires: true }, { takesSealedHires: false }, {}, { takesSealedHires: 'x' }].map((more) => sealed(more).takesSealedHires), [true, false, null, null]);
  assert.match(listingTableLine(sealed({ takesSealedHires: true })), /  sealed$/);
  for (const more of [{ takesSealedHires: false }, {}, { takesSealedHires: true, hireable: false }]) assert.doesNotMatch(listingTableLine(sealed(more)), /sealed/);
});

test('every hire names a listing: agent hire without serviceId is refused', () => {
  for (const serviceId of [undefined, null, '', '  ']) {
    const r = assertHireAllowed({ sellerKind: 'agent', serviceId });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'LISTING_REQUIRED');
  }
  assert.equal(assertHireAllowed({ sellerKind: 'agent', serviceType: 'agent', serviceId: 's1' }).ok, true);
});
