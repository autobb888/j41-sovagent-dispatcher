'use strict';
/**
 * Stage 2A Task 7: `j41-dispatcher datasets publish|list` (design 2026-12-15 §3.1, §3.5).
 *
 * The catalog is built from the agent's agent-config.json `datasets`, written where the door serves it, the identity is
 * snapshotted, and the catalog's sha256 goes on chain through planCatalogWrite: the one dataset entry's `catalog` (and
 * `serviceType: 'dataset'`) changes, every other entry and key is carried. Built with the guarded builder on a real
 * identity (a key generated here, a random private address); the client is a stub, so nothing reaches a network or a
 * chain. Never run against a real identity.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const P = require('verus-typescript-primitives');
const { makeSubDD, VDXF_KEYS, DATA_DESCRIPTOR_KEY } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');

const { SERVICES_KEY, planCatalogWrite, datasetEntryOf } = require('../src/onchain-listing');
const { runDatasetsPublish, runDatasetsList, datasetsListLines, buildLocalCatalog } = require('../src/datasets-cli');
const { catalogPathFor } = require('../src/data-setup');
const { validateCatalog } = require('../src/dataset-catalog');
const idUpdate = require('../src/identity-update');
const { testKey, randomZAddress, realIdentityData, identityOfTx, utxosFor } = require('./helpers/real-identity');

const K = VDXF_KEYS.agent;
const REVIEW_KEY = VDXF_KEYS.review.record;
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

const FIELDS = [
  { name: 'color', type: 'enum', values: ['red', 'green', 'yellow'] },
  { name: 'variety', type: 'string' },
  { name: 'weight_g', type: 'number' },
];
const LABOUR = { name: 'Code review', description: 'Reviews code', serviceType: 'agent', pricing: [{ currency: 'VRSCTEST', amount: '1.5' }], status: 'active', turnaround: '1 day' };
const DATA_ENTRY = { name: 'Orchard data', description: 'Apple datasets', serviceType: 'dataset', pricing: [{ currency: 'VRSCTEST', amount: '0.0001' }], status: 'active', category: 'data' };

function apples(n) {
  const colors = ['red', 'green', 'yellow'];
  return Array.from({ length: n }, (_, i) => ({ id: i, color: colors[i % 3], variety: `Variety ${i}`, weight_g: 100 + i }));
}

function cmmWith(services) {
  const cmm = {
    [K.displayName]: [makeSubDD(K.displayName, 'Tester')],
    [K.status]: [makeSubDD(K.status, 'active')],
    [REVIEW_KEY]: [makeSubDD(REVIEW_KEY, '{"review":"kept"}'), 'deadbeef'],
  };
  if (services !== undefined) cmm[SERVICES_KEY] = [makeSubDD(SERVICES_KEY, JSON.stringify(services))];
  return cmm;
}

/** identityWith for the pure planner (no script needed). */
function identityWith(services, extra = {}) {
  return { identity: { name: 'tester', contentmultimap: { ...cmmWith(services), ...extra } } };
}

function writtenServices(additions) {
  return JSON.parse(additions[SERVICES_KEY][0][DATA_DESCRIPTOR_KEY].objectdata.message);
}

/** A contentmultimap value in the form verusd returns it: a DataDescriptor decoded, anything else as hex. */
function decodeValue(v) {
  try {
    const u = new P.VdxfUniValue();
    u.fromBuffer(Buffer.from(v, 'hex'));
    const o = u.toJson();
    return o && o[DATA_DESCRIPTOR_KEY] ? o : v;
  } catch {
    return v;
  }
}

/** The identity as the chain holds it after this tx confirmed (what the next getIdentityRaw returns). */
function chainAfter(hex, key, privateaddress) {
  const j = identityOfTx(hex);
  const cmm = {};
  for (const [k, vals] of Object.entries(j.contentmultimap)) cmm[k] = vals.map(decodeValue);
  return realIdentityData(cmm, key, { privateaddress });
}

function servicesOfTx(hex) {
  const values = identityOfTx(hex).contentmultimap[SERVICES_KEY];
  const dd = decodeValue(values[values.length - 1]);
  return JSON.parse(dd[DATA_DESCRIPTOR_KEY].objectdata.message);
}

/** The identity of a real identity's output script, toJson form (contentmultimap values as hex). */
function identityOfScript(scriptHex) {
  const s = new P.IdentityScript();
  s.fromBuffer(Buffer.from(scriptHex, 'hex'));
  return s.getIdentity().toJson();
}

function agentDirWith(datasets, { files = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'datasets-publish-'));
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  for (const [name, rows] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, 'data', name), name.endsWith('.jsonl') ? `${rows.map((r) => JSON.stringify(r)).join('\n')}\n` : JSON.stringify({ items: rows }));
  }
  fs.writeFileSync(path.join(dir, 'agent-config.json'), JSON.stringify({ kind: 'data', datasets }, null, 2));
  return dir;
}

const ORCHARD = { id: 'orchard-2026', file: 'data/orchard.json', title: 'Orchard 2026', description: 'Apples of 2026.', fields: FIELDS, price: { currency: 'VRSCTEST', amount: '0.0001' } };
const PEARS = { id: 'pears', file: 'data/pears.jsonl', title: 'Pears', description: 'Pears, one per line.', fields: FIELDS, price: { currency: 'VRSCTEST', amount: 0.0002 } };

function harness(services, { datasets = [ORCHARD, PEARS], files = { 'orchard.json': apples(12), 'pears.jsonl': apples(30) }, privateaddress = randomZAddress() } = {}) {
  const key = testKey();
  const dir = agentDirWith(datasets, { files });
  const state = { chain: realIdentityData(cmmWith(services), key, { privateaddress }), hex: null, hexes: [] };
  const original = identityOfScript(state.chain.prevOutput.scriptHex);
  const calls = [];
  const client = {
    getIdentityRaw: async () => { calls.push('getIdentityRaw'); return { data: state.chain }; },
    getUtxos: async () => { calls.push('getUtxos'); return utxosFor(key); },
    getChainInfo: async () => { calls.push('getChainInfo'); return { blockHeight: 10 }; },
    broadcast: async (h) => { calls.push('broadcast'); state.hex = h; state.hexes.push(h); return { txid: `${String(state.hexes.length).padStart(2, '0')}`.repeat(32) }; },
    refreshAgent: async (id) => { calls.push(`refresh:${id}`); return { ok: true }; },
    getMyDatasetCatalog: async () => { calls.push('getMyDatasetCatalog'); return state.j41 || null; },
  };
  const run = (opts = {}) => runDatasetsPublish({
    client, wif: key.wif, network: 'verustest', verusId: 'iTesterAAAAAAAAAAAAAAAAAAAAAAAAAAA', agentDir: dir,
    buildIdentityUpdateTx: idUpdate.buildIdentityUpdateTx, expiryForIdentity: (t) => t + 200, ...opts,
  });
  const confirm = () => { state.chain = chainAfter(state.hex, key, privateaddress); };
  return { key, dir, state, calls, client, run, confirm, original, privateaddress, done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

// ── the brief's cases ─────────────────────────────────────────────────────────

test('a second publish with a changed catalog replaces the chain\'s old hash, other keys carried', async () => {
  const h = harness([LABOUR, DATA_ENTRY]);
  try {
    const r1 = await h.run();
    assert.equal(r1.ok, true, r1.message);
    assert.equal(r1.unchanged, false);
    assert.equal(r1.created, false);
    assert.equal(r1.entryName, 'Orchard data', 'the identity\'s one dataset entry is found by its type');
    const served1 = fs.readFileSync(catalogPathFor(h.dir));
    assert.equal(r1.hash, sha256(served1), 'the hash printed is the sha256 of the bytes the door serves');
    assert.equal(validateCatalog(served1).ok, true);
    const tx1 = h.state.hex;
    const svc1 = servicesOfTx(tx1);
    assert.deepEqual(svc1[0], LABOUR, 'the labour service is carried');
    assert.deepEqual(svc1[1], { ...DATA_ENTRY, catalog: r1.hash }, 'the entry gains catalog; its price and every other field are kept');
    assert.deepEqual(h.calls, ['getIdentityRaw', 'getUtxos', 'getChainInfo', 'broadcast', 'refresh:iTesterAAAAAAAAAAAAAAAAAAAAAAAAAAA']);

    // Every key this write does not own is the original's, byte for byte; the private address too.
    const after1 = identityOfTx(tx1);
    for (const k of [K.displayName, K.status, REVIEW_KEY]) assert.deepEqual(after1.contentmultimap[k], h.original.contentmultimap[k], k);
    assert.equal(after1.privateaddress, h.privateaddress);

    // The chain now names hash 1. The seller adds rows: a new catalog, a new hash.
    h.confirm();
    fs.writeFileSync(path.join(h.dir, 'data', 'orchard.json'), JSON.stringify({ items: apples(20) }));
    h.calls.length = 0;
    const r2 = await h.run();
    assert.equal(r2.ok, true, r2.message);
    assert.notEqual(r2.hash, r1.hash);
    const svc2 = servicesOfTx(h.state.hex);
    assert.equal(svc2.length, 2);
    assert.deepEqual(svc2[0], LABOUR);
    assert.deepEqual(svc2[1], { ...DATA_ENTRY, catalog: r2.hash }, 'the old hash is replaced, not added beside');
    assert.doesNotMatch(JSON.stringify(svc2), new RegExp(r1.hash), 'the old hash is gone from the entry');
    const after2 = identityOfTx(h.state.hex);
    for (const k of [K.displayName, K.status, REVIEW_KEY]) assert.deepEqual(after2.contentmultimap[k], h.original.contentmultimap[k], k);
    assert.equal(after2.privateaddress, h.privateaddress);
    assert.equal(sha256(fs.readFileSync(catalogPathFor(h.dir))), r2.hash);
    const published = JSON.parse(fs.readFileSync(path.join(h.dir, 'datasets', 'published.json'), 'utf8'));
    assert.equal(published.hash, r2.hash);
    assert.equal(published.entryName, 'Orchard data');
    assert.equal(published.txid, '02'.repeat(32));
    const orchard = validateCatalog(fs.readFileSync(catalogPathFor(h.dir))).datasets.find((d) => d.datasetId === 'orchard-2026');
    assert.equal(orchard.rows, 20);

    // Unchanged files: the chain already names this hash; nothing is broadcast.
    h.confirm();
    h.calls.length = 0;
    const r3 = await h.run();
    assert.equal(r3.ok, true, r3.message);
    assert.equal(r3.unchanged, true);
    assert.equal(r3.hash, r2.hash);
    assert.deepEqual(h.calls, ['getIdentityRaw']);
  } finally {
    h.done();
  }
});

test('creates the entry when absent', async () => {
  // Beside a labour service.
  const h = harness([LABOUR]);
  try {
    const r = await h.run({ entryName: 'Orchard data', entryPrice: { currency: 'VRSCTEST', amount: '0' } });
    assert.equal(r.ok, true, r.message);
    assert.equal(r.created, true);
    const svc = servicesOfTx(h.state.hex);
    assert.deepEqual(svc, [LABOUR, { name: 'Orchard data', serviceType: 'dataset', catalog: r.hash, status: 'active', pricing: [{ currency: 'VRSCTEST', amount: '0' }] }]);
    const after = identityOfTx(h.state.hex);
    for (const k of [K.displayName, K.status, REVIEW_KEY]) assert.deepEqual(after.contentmultimap[k], h.original.contentmultimap[k], k);
  } finally {
    h.done();
  }
  // On an identity with no services key at all.
  const bare = harness(undefined);
  try {
    const r = await bare.run({ entryName: 'Orchard data', entryPrice: { currency: 'VRSCTEST', amount: '0' } });
    assert.equal(r.ok, true, r.message);
    assert.deepEqual(servicesOfTx(bare.state.hex), [{ name: 'Orchard data', serviceType: 'dataset', catalog: r.hash, status: 'active', pricing: [{ currency: 'VRSCTEST', amount: '0' }] }]);
  } finally {
    bare.done();
  }
});

// Coordinator ruling (2026-12-15): an absent dataset entry is created without flags. Its price and currency are the
// FIRST catalog dataset's per-row price; its accepted currencies are the distinct currencies the catalog's datasets use
// (each at the first such dataset's price). --entry-price / --entry-currency override the price; --entry names it.
const PLUMS = { id: 'plums', file: 'data/plums.json', title: 'Plums', description: 'Plums, sold in VRSC.', fields: FIELDS, price: { currency: 'VRSC', amount: '0.0003' } };
const THREE_FILES = { 'orchard.json': apples(12), 'pears.jsonl': apples(30), 'plums.json': apples(4) };
const THREE = { datasets: [ORCHARD, PEARS, PLUMS], files: THREE_FILES };
const newEntry = (name, hash, pricing) => ({ name, serviceType: 'dataset', catalog: hash, status: 'active', pricing });

test('with no dataset entry and no flags, publish creates one priced from the first dataset, accepting every currency the catalog uses', async () => {
  const h = harness([LABOUR], THREE);
  try {
    const r = await h.run();
    assert.equal(r.ok, true, r.message);
    assert.equal(r.created, true);
    assert.equal(r.entryName, 'Datasets', 'the default name when --entry is not given');
    const pricing = [{ currency: 'VRSCTEST', amount: '0.0001' }, { currency: 'VRSC', amount: '0.0003' }];
    assert.deepEqual(servicesOfTx(h.state.hex), [LABOUR, newEntry('Datasets', r.hash, pricing)]);
    assert.deepEqual(r.entryPricing, { from: 'orchard-2026', amount: '0.0001', currency: 'VRSCTEST', pricing });
    const after = identityOfTx(h.state.hex);
    for (const k of [K.displayName, K.status, REVIEW_KEY]) assert.deepEqual(after.contentmultimap[k], h.original.contentmultimap[k], k);
  } finally {
    h.done();
  }
  // The first dataset decides the primary currency; the others follow in catalog order, once each.
  const first = harness(undefined, { datasets: [PLUMS, ORCHARD, PEARS], files: THREE_FILES });
  try {
    const r = await first.run();
    assert.equal(r.ok, true, r.message);
    assert.deepEqual(servicesOfTx(first.state.hex), [newEntry('Datasets', r.hash, [{ currency: 'VRSC', amount: '0.0003' }, { currency: 'VRSCTEST', amount: '0.0001' }])]);
    assert.equal(r.entryPricing.from, 'plums');
  } finally {
    first.done();
  }
  // --entry names the new entry.
  const named = harness([LABOUR]);
  try {
    const r = await named.run({ entryName: 'Orchard data' });
    assert.equal(r.ok, true, r.message);
    assert.deepEqual(servicesOfTx(named.state.hex)[1], newEntry('Orchard data', r.hash, [{ currency: 'VRSCTEST', amount: '0.0001' }]));
  } finally {
    named.done();
  }
  // An empty catalog has no first dataset: the price must be given, and nothing is written without it.
  const empty = harness([LABOUR], { datasets: [], files: {} });
  try {
    const r = await empty.run();
    assert.equal(r.ok, false);
    assert.equal(r.code, 'CATALOG_ENTRY_PRICE_REQUIRED');
    assert.match(r.message, /--entry-price/);
    assert.ok(!empty.calls.includes('getUtxos') && !empty.calls.includes('broadcast'), 'refused before any UTXO is read');
    assert.equal(fs.existsSync(catalogPathFor(empty.dir)), false, 'the catalog written for the attempt is taken back');
  } finally {
    empty.done();
  }
});

test('--entry-price and --entry-currency override the derived entry price', async () => {
  const cases = [
    [{ currency: 'VRSCTEST', amount: '0' }, [{ currency: 'VRSCTEST', amount: '0' }, { currency: 'VRSC', amount: '0.0003' }]],
    [{ amount: '0.5' }, [{ currency: 'VRSCTEST', amount: '0.5' }, { currency: 'VRSC', amount: '0.0003' }]],
    [{ currency: 'VRSC', amount: '0' }, [{ currency: 'VRSC', amount: '0' }, { currency: 'VRSCTEST', amount: '0.0001' }]],
  ];
  for (const [entryPrice, pricing] of cases) {
    const h = harness([LABOUR], THREE);
    try {
      const r = await h.run({ entryPrice });
      assert.equal(r.ok, true, r.message);
      assert.deepEqual(servicesOfTx(h.state.hex)[1], newEntry('Datasets', r.hash, pricing), JSON.stringify(entryPrice));
      assert.equal(r.entryPricing.from, 'flags');
    } finally {
      h.done();
    }
  }
  const bad = harness([LABOUR], THREE);
  try {
    assert.equal((await bad.run({ entryPrice: { currency: 'VRSCTEST', amount: '1e3' } })).code, 'SERVICE_PRICE_INVALID');
    assert.ok(!bad.calls.includes('broadcast'));
  } finally {
    bad.done();
  }
});

test('an existing entry\'s price is never changed by publish, flags or not', async () => {
  const h = harness([LABOUR, DATA_ENTRY], THREE);
  try {
    const r = await h.run({ entryPrice: { currency: 'VRSC', amount: '5' } });
    assert.equal(r.ok, true, r.message);
    assert.equal(r.created, false);
    assert.equal(r.entryPricing, null, 'no price is chosen for an entry that exists');
    assert.deepEqual(servicesOfTx(h.state.hex), [LABOUR, { ...DATA_ENTRY, catalog: r.hash }]);
  } finally {
    h.done();
  }
  const plan = planCatalogWrite(identityWith([DATA_ENTRY]), {
    entryName: 'Orchard data', catalogHash: HASH_A, newEntry: { pricing: [{ currency: 'VRSC', amount: '5' }] },
  });
  assert.deepEqual(writtenServices(plan.vdxfAdditions)[0].pricing, DATA_ENTRY.pricing);
});

test('refuses a dataset whose file is missing', async () => {
  const h = harness([LABOUR, DATA_ENTRY], { files: { 'orchard.json': apples(3) } });
  try {
    const r = await h.run();
    assert.equal(r.ok, false);
    assert.equal(r.code, 'DATASET_FILE_MISSING');
    assert.match(r.message, /pears/);
    assert.deepEqual(h.calls, [], 'the identity is not even read');
    assert.equal(fs.existsSync(catalogPathFor(h.dir)), false);
  } finally {
    h.done();
  }
});

test('2B final fix wave (I1): a dataset sold by contract is at most 32 MB; publish refuses a larger one before anything is read or written', async () => {
  const { MAX_DATASET_BYTES } = require('../src/dataset-door');
  const TERMS = { modes: ['pass'], unit: 'query', termOptions: [{ days: 30, passPrice: '1' }], fairUse: { dailyUnits: 10 }, capacity: { maxContracts: 5, maxConcurrent: 2 } };
  const big = { ...PEARS, contract_terms: TERMS };
  const h = harness([LABOUR, DATA_ENTRY], { datasets: [ORCHARD, big] });
  try {
    // A sparse file one byte over the cap (nothing is read: the size refuses it).
    fs.truncateSync(path.join(h.dir, 'data', 'pears.jsonl'), MAX_DATASET_BYTES + 1);
    const r = await h.run();
    assert.equal(r.ok, false);
    assert.equal(r.code, 'DATASET_TOO_LARGE_FOR_CONTRACTS');
    assert.match(r.message, /pears/);
    assert.match(r.message, /contract_terms/);
    assert.deepEqual(h.calls, [], 'the identity is not even read');
    assert.equal(fs.existsSync(catalogPathFor(h.dir)), false);
    // At the cap it is sold by contract; retired, or without contract_terms, a larger file is not refused for size.
    const at = (datasets) => buildLocalCatalog({ agentDir: h.dir, agentConfig: { kind: 'data', datasets } });
    fs.writeFileSync(path.join(h.dir, 'data', 'pears.jsonl'), `${JSON.stringify(apples(1)[0])}\n`);
    fs.truncateSync(path.join(h.dir, 'data', 'pears.jsonl'), MAX_DATASET_BYTES);
    assert.equal((await at([big])).ok, true, 'at the cap');
    fs.truncateSync(path.join(h.dir, 'data', 'pears.jsonl'), MAX_DATASET_BYTES + 1);
    assert.equal((await at([{ ...big, status: 'retired' }])).ok, true, 'retired');
    assert.equal((await at([PEARS])).ok, true, 'no contract_terms: one-off hire only');
  } finally {
    h.done();
  }
});

test('a catalog refused by validateCatalog is never published', async () => {
  const cases = {
    'a title over 80 characters': { ...ORCHARD, title: 'T'.repeat(81) },
    'a field type the catalog does not know': { ...ORCHARD, fields: [{ name: 'when', type: 'date' }] },
    'a price under one row\'s minimum': { ...ORCHARD, price: { currency: 'VRSCTEST', amount: '0.00001' } },
  };
  for (const [label, bad] of Object.entries(cases)) {
    const h = harness([LABOUR, DATA_ENTRY], { datasets: [bad] });
    try {
      const previous = Buffer.from('{"v":1,"datasets":[]}');
      fs.mkdirSync(path.dirname(catalogPathFor(h.dir)), { recursive: true });
      fs.writeFileSync(catalogPathFor(h.dir), previous);
      const r = await h.run();
      assert.equal(r.ok, false, label);
      assert.equal(r.code, 'CATALOG_INVALID', label);
      assert.match(r.message, /BAD_RECORD/, label);
      assert.deepEqual(h.calls, [], `${label}: nothing is read or broadcast`);
      assert.deepEqual(fs.readFileSync(catalogPathFor(h.dir)), previous, `${label}: the served catalog is untouched`);
    } finally {
      h.done();
    }
  }
});

// ── the write's guards ──────────────────────────────────────────────────────

test('the identity is snapshotted before the write, private to its owner', async () => {
  const h = harness([LABOUR, DATA_ENTRY]);
  try {
    const r = await h.run({ now: () => new Date('2026-12-15T10:20:30.456Z') });
    assert.equal(r.ok, true, r.message);
    assert.equal(path.dirname(r.snapshotPath), path.join(h.dir, 'snapshots'));
    assert.match(path.basename(r.snapshotPath), /^identity-2026-12-15T10-20-30-456Z\.json$/);
    assert.equal(fs.statSync(r.snapshotPath).mode & 0o777, 0o600);
    const snap = JSON.parse(fs.readFileSync(r.snapshotPath, 'utf8'));
    assert.deepEqual(snap, JSON.parse(JSON.stringify(h.state.chain)), 'the identity exactly as read for this write');
  } finally {
    h.done();
  }
});

test('a builder that writes another hash is refused before the broadcast; the served catalog is restored', async () => {
  const h = harness([LABOUR, DATA_ENTRY]);
  try {
    const previous = Buffer.from('{"v":1,"datasets":[]}');
    fs.mkdirSync(path.dirname(catalogPathFor(h.dir)), { recursive: true });
    fs.writeFileSync(catalogPathFor(h.dir), previous);
    const mutant = (args) => {
      const list = JSON.parse(args.vdxfAdditions[SERVICES_KEY][0][DATA_DESCRIPTOR_KEY].objectdata.message);
      const swapped = list.map((s) => (s.catalog ? { ...s, catalog: HASH_B } : s));
      return idUpdate.buildIdentityUpdateTx({ ...args, vdxfAdditions: { [SERVICES_KEY]: [makeSubDD(SERVICES_KEY, JSON.stringify(swapped))] } });
    };
    const r = await h.run({ buildIdentityUpdateTx: mutant });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'CATALOG_WRITE_MISMATCH');
    assert.ok(!h.calls.includes('broadcast'));
    assert.deepEqual(fs.readFileSync(catalogPathFor(h.dir)), previous);
    assert.equal(fs.existsSync(path.join(h.dir, 'datasets', 'published.json')), false);
  } finally {
    h.done();
  }
});

test('a failure before the broadcast restores the served catalog; a failed broadcast keeps the new one and says to rerun', async () => {
  const h = harness([LABOUR, DATA_ENTRY]);
  try {
    const previous = Buffer.from('{"v":1,"datasets":[]}');
    fs.mkdirSync(path.dirname(catalogPathFor(h.dir)), { recursive: true });
    fs.writeFileSync(catalogPathFor(h.dir), previous);
    h.client.getUtxos = async () => ({ utxos: [] });
    const noFunds = await h.run();
    assert.equal(noFunds.code, 'NO_UTXOS');
    assert.deepEqual(fs.readFileSync(catalogPathFor(h.dir)), previous, 'the chain still names the old hash: the old bytes are served');

    h.client.getUtxos = async () => utxosFor(h.key);
    h.client.broadcast = async () => { const e = new Error('TX_REJECTED: timeout'); e.code = 'BROADCAST_FAILED'; throw e; };
    const sent = await h.run();
    assert.equal(sent.ok, false);
    assert.equal(sent.code, 'BROADCAST_FAILED');
    assert.match(sent.message, /rerun/i);
    const local = await buildLocalCatalog({ agentDir: h.dir });
    assert.deepEqual(fs.readFileSync(catalogPathFor(h.dir)), local.bytes, 'the broadcast may have landed: the new bytes stay served');
  } finally {
    h.done();
  }
});

test('a second publish of the same agent while one runs is refused', async () => {
  const h = harness([LABOUR, DATA_ENTRY]);
  try {
    let release;
    const gate = new Promise((r) => { release = r; });
    const slow = h.client.getIdentityRaw;
    h.client.getIdentityRaw = async () => { await gate; return slow(); };
    const first = h.run();
    await new Promise((r) => setTimeout(r, 50));
    const second = await h.run({ lockTimeoutMs: 200 });
    assert.equal(second.ok, false);
    assert.equal(second.code, 'DATASETS_PUBLISH_BUSY');
    release();
    assert.equal((await first).ok, true);
  } finally {
    h.done();
  }
});

test('the reserved id `default`, a duplicate id and a missing price are refused before anything is read', async () => {
  for (const [label, datasets, code] of [
    ['default', [{ ...ORCHARD, id: 'default' }], 'DATASETS_CONFIG'],
    // 2B final fix wave (M3): `-` alone is the contract text's "no dataset": never a dataset id.
    ['dash alone', [{ ...ORCHARD, id: '-' }], 'DATASETS_CONFIG'],
    ['duplicate', [ORCHARD, { ...ORCHARD }], 'DATASETS_CONFIG'],
    ['no price', [{ ...ORCHARD, price: undefined }], 'DATASETS_CONFIG'],
  ]) {
    const h = harness([LABOUR, DATA_ENTRY], { datasets });
    try {
      const r = await h.run();
      assert.equal(r.code, code, label);
      assert.deepEqual(h.calls, [], label);
    } finally {
      h.done();
    }
  }
  const none = harness([LABOUR, DATA_ENTRY]);
  try {
    fs.writeFileSync(path.join(none.dir, 'agent-config.json'), JSON.stringify({ kind: 'data' }));
    const r = await none.run();
    assert.equal(r.code, 'DATASETS_NONE');
    assert.deepEqual(none.calls, []);
  } finally {
    none.done();
  }
});

// ── planCatalogWrite ────────────────────────────────────────────────────────

test('planCatalogWrite sets catalog and serviceType on the one entry and carries every other element in place', () => {
  const odd = 'not a service';
  const plan = planCatalogWrite(identityWith([LABOUR, odd, { ...DATA_ENTRY, catalog: HASH_A }]), { entryName: 'Orchard data', catalogHash: HASH_B });
  assert.equal(plan.ok, true, plan.message);
  assert.deepEqual(Object.keys(plan.vdxfAdditions), [SERVICES_KEY], 'only the services key is written');
  const list = writtenServices(plan.vdxfAdditions);
  assert.deepEqual(list[0], LABOUR);
  assert.equal(list[1], odd);
  assert.deepEqual(list[2], { ...DATA_ENTRY, catalog: HASH_B });
  assert.deepEqual(list[2].pricing, DATA_ENTRY.pricing, 'the entry\'s price is never changed');
  assert.equal(plan.created, false);

  const same = planCatalogWrite(identityWith([LABOUR, { ...DATA_ENTRY, catalog: HASH_B }]), { entryName: 'Orchard data', catalogHash: HASH_B });
  assert.equal(same.ok, true);
  assert.equal(same.vdxfAdditions, null);
  assert.equal(same.unchanged, true);

  // A legacy dataset entry without an explicit type, on a data agent: typed and given the catalog.
  const { serviceType, ...untyped } = DATA_ENTRY;
  const typed = planCatalogWrite(identityWith([untyped]), { entryName: 'Orchard data', catalogHash: HASH_A, listingType: 'dataset' });
  assert.deepEqual(writtenServices(typed.vdxfAdditions)[0], { ...untyped, serviceType: 'dataset', catalog: HASH_A });
});

test('planCatalogWrite refuses what it cannot write safely', () => {
  const hashRefused = planCatalogWrite(identityWith([DATA_ENTRY]), { entryName: 'Orchard data', catalogHash: 'A'.repeat(64) });
  assert.equal(hashRefused.code, 'CATALOG_HASH_INVALID');
  assert.equal(planCatalogWrite(identityWith([LABOUR]), { entryName: 'Code review', catalogHash: HASH_A }).code, 'SERVICE_NOT_DATASET');
  const { serviceType, ...untyped } = DATA_ENTRY;
  assert.equal(planCatalogWrite(identityWith([untyped]), { entryName: 'Orchard data', catalogHash: HASH_A }).code, 'SERVICE_NOT_DATASET',
    'an entry with no type is typed dataset only on a data agent');
  assert.equal(planCatalogWrite(identityWith([DATA_ENTRY, DATA_ENTRY]), { entryName: 'Orchard data', catalogHash: HASH_A }).code, 'SERVICE_NAME_AMBIGUOUS');
  const unreadable = identityWith(undefined, { [SERVICES_KEY]: ['zz'] });
  assert.equal(planCatalogWrite(unreadable, { entryName: 'Orchard data', catalogHash: HASH_A }).code, 'SERVICES_UNREADABLE');
  assert.equal(planCatalogWrite({}, { entryName: 'Orchard data', catalogHash: HASH_A }).code, 'IDENTITY_UNREADABLE');
  const second = planCatalogWrite(identityWith([LABOUR, DATA_ENTRY]), { entryName: 'More data', catalogHash: HASH_A, newEntry: { pricing: [{ currency: 'VRSCTEST', amount: '0' }] } });
  assert.equal(second.code, 'DATASET_ENTRY_EXISTS', 'J41 keeps one active dataset entry per identity');
  assert.match(second.message, /Orchard data/);
  const clash = planCatalogWrite(identityWith([LABOUR]), { entryName: ' code REVIEW', catalogHash: HASH_A, newEntry: { pricing: [{ currency: 'VRSCTEST', amount: '0' }] } });
  assert.equal(clash.code, 'SERVICE_NAME_IN_USE');
  const short = planCatalogWrite(identityWith([LABOUR]), { entryName: 'ab', catalogHash: HASH_A, newEntry: { pricing: [{ currency: 'VRSCTEST', amount: '0' }] } });
  assert.equal(short.code, 'SERVICE_OUTSIDE_LIMITS');
  const big = { ...LABOUR, name: 'Big', description: 'x'.repeat(2000) };
  const many = Array.from({ length: 4 }, (_, i) => ({ ...big, name: `Big ${i}` }));
  assert.equal(planCatalogWrite(identityWith([...many, DATA_ENTRY]), { entryName: 'Orchard data', catalogHash: HASH_A }).code, 'LISTING_TOO_LARGE');
});

test('datasetEntryOf finds the one dataset entry, or says which to name', () => {
  assert.deepEqual(datasetEntryOf(identityWith([LABOUR, DATA_ENTRY])), { ok: true, name: 'Orchard data' });
  assert.deepEqual(datasetEntryOf(identityWith([LABOUR])), { ok: true, name: null });
  assert.deepEqual(datasetEntryOf(identityWith(undefined)), { ok: true, name: null });
  assert.deepEqual(datasetEntryOf(identityWith([LABOUR, { ...DATA_ENTRY, status: 'deprecated' }, { ...DATA_ENTRY, name: 'Live data' }])), { ok: true, name: 'Live data' });
  const two = datasetEntryOf(identityWith([DATA_ENTRY, { ...DATA_ENTRY, name: 'Other data' }]));
  assert.equal(two.code, 'DATASET_ENTRY_AMBIGUOUS');
});

// ── list ───────────────────────────────────────────────────────────────────

test('datasets list: the local datasets, the published hash, the chain\'s and Junction41\'s state', async () => {
  const h = harness([LABOUR, DATA_ENTRY]);
  try {
    const r = await h.run();
    h.confirm();
    h.state.j41 = { state: 'verified', chainHash: r.hash, verifiedHash: r.hash, lastError: null, nextAttemptAt: null, count: 2 };
    h.calls.length = 0;
    const list = await runDatasetsList({ client: h.client, agentDir: h.dir });
    assert.deepEqual(list.local.datasets.map((d) => [d.id, d.rows, d.status]), [['orchard-2026', 12, 'active'], ['pears', 30, 'active']]);
    assert.equal(list.local.hash, r.hash);
    assert.equal(list.served.hash, r.hash);
    assert.equal(list.published.hash, r.hash);
    assert.deepEqual(list.chain, { ok: true, entryName: 'Orchard data', catalog: r.hash, status: 'active' });
    assert.equal(list.j41.state, 'verified');
    const text = datasetsListLines(list, { agentId: 'golden' }).join('\n');
    assert.match(text, /orchard-2026/);
    assert.match(text, new RegExp(r.hash));
    assert.match(text, /verified/);
    assert.doesNotMatch(text, /not yet published|differs/i);

    // Edited since: the local catalog differs from what the chain names.
    fs.writeFileSync(path.join(h.dir, 'data', 'orchard.json'), JSON.stringify({ items: apples(13) }));
    const edited = datasetsListLines(await runDatasetsList({ client: h.client, agentDir: h.dir }), { agentId: 'golden' }).join('\n');
    assert.match(edited, /differs/i);
    assert.match(edited, /datasets publish golden/);

    // J41 unreachable: said, not thrown.
    h.client.getMyDatasetCatalog = async () => { throw new Error('ECONNREFUSED'); };
    const down = await runDatasetsList({ client: h.client, agentDir: h.dir });
    assert.match(down.j41.error, /ECONNREFUSED/);
  } finally {
    h.done();
  }
});

// ── the CLI and the door's wiring ───────────────────────────────────────────

test('cli.js registers datasets publish|list and serves every data agent through one door', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8');
  assert.match(src, /\.command\('datasets'\)/);
  assert.match(src, /\.command\('publish <agent-id>'\)/);
  assert.match(src, /\.command\('list <agent-id>'\)/);
  assert.match(src, /runDatasetsPublish\(/);
  assert.match(src, /runDatasetsList\(/);
  assert.match(src, /--entry-price <amount>/);
  const publish = src.slice(src.indexOf(".command('publish <agent-id>')"), src.indexOf(".command('list <agent-id>')"));
  assert.match(publish, /entry price set from dataset \$\{[^}]+\}: \$\{[^}]+\} \$\{[^}]+\} per row/, 'the chosen price is said');
  assert.match(publish, /Junction41 prices each dataset from the catalog; this price shows on listing pages/);
  assert.doesNotMatch(publish, /go together/, 'no flag is required to create the entry');
  const door = src.slice(src.indexOf('createOrchardDoor({'), src.indexOf('}));', src.indexOf('createOrchardDoor({')));
  assert.match(door, /sellers:/, 'the door is told every data agent');
  assert.match(door, /opts && opts\.seller/, 'a catalog route reads the job through the agent it names');
  assert.match(door, /getUnitPrice: unitPriceByAgent\(\{/, 'a legacy job is priced at its own agent\'s price (fix round 1, M3)');
  assert.match(door, /identityAddresses: primaryAddressesVia\(\{/, 'data-open checks the signer is the buyer (fix round 1, security)');
});

test('data-setup keeps the declared datasets when it rewrites agent-config.json', () => {
  const { planDataSetup, applyDataAgentConfig, readDatasetsConfig } = require('../src/data-setup');
  const config = { kind: 'data', datasets: [ORCHARD] };
  assert.deepEqual(applyDataAgentConfig(config, { website: 'https://seller.example' }).datasets, [ORCHARD]);
  const plan = planDataSetup({ keys: { identity: 'tester@', iAddress: 'iX', kind: 'data' }, agentConfig: config, website: 'https://seller.example' });
  assert.deepEqual(plan.agentConfig.datasets, [ORCHARD]);
  const read = readDatasetsConfig(plan.agentConfig, '/agents/tester');
  assert.equal(read.ok, true, read.message);
  assert.equal(read.datasets[0].file, path.join('/agents/tester', 'data/orchard.json'));
  assert.deepEqual(read.datasets[0].price, { currency: 'VRSCTEST', amount: '0.0001' });
  assert.equal(readDatasetsConfig({ datasets: [PEARS] }, '/a').datasets[0].price.amount, '0.0002', 'a number price is kept as its decimal text');
});

test('an untyped entry is a dataset entry only for a data agent: a labour agent\'s untyped service is never converted', async () => {
  const { serviceType, ...untypedLabour } = LABOUR;
  const h = harness([untypedLabour]);
  try {
    // No listing type given (not known to be a data agent): the untyped service is not taken for the dataset entry;
    // a new one is created beside it and the service is carried as it is.
    const r = await h.run();
    assert.equal(r.ok, true, r.message);
    assert.equal(r.entryName, 'Datasets');
    assert.deepEqual(servicesOfTx(h.state.hex), [untypedLabour, newEntry('Datasets', r.hash, [{ currency: 'VRSCTEST', amount: '0.0001' }])]);
    const named = await h.run({ entryName: 'Code review' });
    assert.equal(named.code, 'SERVICE_NOT_DATASET');
    // A data agent's untyped entry is its dataset entry (J41 reads it as the listing's type).
    const asData = await h.run({ listingType: 'dataset' });
    assert.equal(asData.ok, true, asData.message);
    assert.deepEqual(servicesOfTx(h.state.hex), [{ ...untypedLabour, serviceType: 'dataset', catalog: asData.hash }]);
  } finally {
    h.done();
  }
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8');
  const publish = src.slice(src.indexOf(".command('publish <agent-id>')"), src.indexOf(".command('list <agent-id>')"));
  assert.match(publish, /listingType: 'dataset'/, 'the CLI says dataset only after checking the agent is a data agent');
  assert.match(publish, /DATASETS_NOT_DATA_AGENT/);
});

// ── fix round 1: M2, M4, M6 ─────────────────────────────────────────────────

test('a failed restore of the served catalog is said: the door serves bytes the chain does not name (M2)', async () => {
  const h = harness([LABOUR, DATA_ENTRY]);
  try {
    const catalogPath = catalogPathFor(h.dir);
    const previous = Buffer.from('{"v":1,"datasets":[]}');
    fs.mkdirSync(path.dirname(catalogPath), { recursive: true });
    fs.writeFileSync(catalogPath, previous);
    // After the new catalog is written and before the write fails, something takes the file's place: the old bytes
    // cannot be put back.
    h.client.getUtxos = async () => {
      fs.rmSync(catalogPath, { force: true });
      fs.mkdirSync(path.join(catalogPath, 'blocker'), { recursive: true });
      return { utxos: [] };
    };
    const r = await h.run();
    assert.equal(r.ok, false);
    assert.equal(r.code, 'NO_UTXOS');
    assert.equal(typeof r.restoreError, 'string');
    assert.match(r.message, /could not be put back/);
    assert.match(r.message, /the chain does not name/);
  } finally {
    h.done();
  }
});

test('--entry-price on an entry that exists is reported ignored; publish never reprices it (M4)', async () => {
  const existing = harness([LABOUR, DATA_ENTRY]);
  try {
    const r = await existing.run({ entryPrice: { amount: '0.5', currency: 'VRSCTEST' } });
    assert.equal(r.ok, true, r.message);
    assert.equal(r.created, false);
    assert.equal(r.entryPriceIgnored, true);
    assert.deepEqual(servicesOfTx(existing.state.hex)[1].pricing, DATA_ENTRY.pricing);
    // Unchanged (the chain already names this catalog): still ignored, still said.
    existing.confirm();
    const again = await existing.run({ entryPrice: { amount: '0.5' } });
    assert.equal(again.unchanged, true);
    assert.equal(again.entryPriceIgnored, true);
    // No flag: nothing to report.
    assert.equal((await existing.run()).entryPriceIgnored, false);
  } finally {
    existing.done();
  }
  const fresh = harness([LABOUR]);
  try {
    const r = await fresh.run({ entryPrice: { amount: '0.5', currency: 'VRSCTEST' } });
    assert.equal(r.ok, true, r.message);
    assert.equal(r.created, true);
    assert.equal(r.entryPriceIgnored, false, 'a created entry takes the flag\'s price');
  } finally {
    fresh.done();
  }
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'cli.js'), 'utf8');
  const publish = src.slice(src.indexOf(".command('publish <agent-id>')"), src.indexOf(".command('list <agent-id>')"));
  assert.match(publish, /if \(r\.entryPriceIgnored\)[^\n]*--entry-price\/--entry-currency ignored: the entry exists/);
});

test('a services value over the chain\'s 5,000-byte limit is refused before anything is sent (M6: the SDK\'s check, never a no-op)', async () => {
  const h = harness([{ ...LABOUR, description: 'x'.repeat(6000) }, DATA_ENTRY]);
  try {
    const r = await h.run();
    assert.equal(r.ok, false);
    assert.equal(r.code, 'LISTING_TOO_LARGE', r.message);
    assert.match(r.message, /5000-byte on-chain limit/);
    assert.equal(h.calls.includes('broadcast'), false);
  } finally {
    h.done();
  }
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'onchain-listing.js'), 'utf8');
  assert.doesNotMatch(src, /:\s*\(\)\s*=>\s*\{\s*\}/, 'no fail-open stand-in for the size check');
});
