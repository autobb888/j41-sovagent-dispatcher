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
const { spawnSync } = require('node:child_process');
const { canonicalize } = require('json-canonicalize');
const P = require('verus-typescript-primitives');
const { makeSubDD, VDXF_KEYS, DATA_DESCRIPTOR_KEY } = require('@junction41/sovagent-sdk/dist/onboarding/vdxf.js');

const { SERVICES_KEY, planCatalogWrite, datasetEntryOf } = require('../src/onchain-listing');
const { runDatasetsPublish, runDatasetsList, datasetsListLines, buildLocalCatalog, askJunction41, entryPricingFor } = require('../src/datasets-cli');
const { catalogPathFor } = require('../src/data-setup');
const { publishedEditions, recordsBefore } = require('../src/dataset-editions');
const { validateCatalog } = require('../src/dataset-catalog');
const { createOrchardDoor, createScanGate } = require('../src/dataset-door');
const { createDataHandler, agentDatasets, sellsDataByContract } = require('../src/contract-data-handler');
const idUpdate = require('../src/identity-update');
const { createSaleSeller } = require('../src/dataset-sale-seller');
const { createWorld, hire, openSale } = require('./helpers/sale-world');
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
  declare(dir, datasets);
  return dir;
}

const declare = (dir, datasets) => fs.writeFileSync(path.join(dir, 'agent-config.json'), JSON.stringify({ kind: 'data', datasets }, null, 2));

const ORCHARD = { id: 'orchard-2026', file: 'data/orchard.json', title: 'Orchard 2026', description: 'Apples of 2026.', edition: 1, fields: FIELDS, price: { currency: 'VRSCTEST', amount: '0.0001' } };
const PEARS = { id: 'pears', file: 'data/pears.jsonl', title: 'Pears', description: 'Pears, one per line.', edition: 1, fields: FIELDS, price: { currency: 'VRSCTEST', amount: 0.0002 } };

function harness(services, { datasets = [ORCHARD, PEARS], files = { 'orchard.json': apples(12), 'pears.jsonl': apples(30) }, privateaddress = randomZAddress() } = {}) {
  const key = testKey();
  const dir = agentDirWith(datasets, { files });
  const state = { chain: realIdentityData(cmmWith(services), key, { privateaddress }), hex: null, hexes: [], checks: [], check: null };
  const original = identityOfScript(state.chain.prevOutput.scriptHex);
  const calls = [];
  const client = {
    getIdentityRaw: async () => { calls.push('getIdentityRaw'); return { data: state.chain }; },
    getUtxos: async () => { calls.push('getUtxos'); return utxosFor(key); },
    getChainInfo: async () => { calls.push('getChainInfo'); return { blockHeight: 10 }; },
    broadcast: async (h) => { calls.push('broadcast'); state.hex = h; state.hexes.push(h); return { txid: `${String(state.hexes.length).padStart(2, '0')}`.repeat(32) }; },
    refreshAgent: async (id) => { calls.push(`refresh:${id}`); return { ok: true }; },
    getMyDatasetCatalog: async () => { calls.push('getMyDatasetCatalog'); return state.j41 || null; },
    // Asked before the identity is read. Not among `calls`, which are about the chain.
    checkMyDatasetCatalog: async (bytes, opts) => { state.checks.push({ bytes, opts, calls: calls.length }); return state.check ? state.check(bytes) : { ok: true }; },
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

    // The chain now names hash 1. The seller adds rows, as edition 2: a new catalog, a new hash.
    h.confirm();
    fs.writeFileSync(path.join(h.dir, 'data', 'orchard.json'), JSON.stringify({ items: apples(20) }));
    declare(h.dir, [{ ...ORCHARD, edition: 2 }, PEARS]);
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
const PLUMS = { id: 'plums', file: 'data/plums.json', title: 'Plums', description: 'Plums, sold in VRSC.', edition: 1, fields: FIELDS, price: { currency: 'VRSC', amount: '0.0003' } };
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
    assert.deepEqual(r.entryPricing, { from: 'orchard-2026', per: 'row', amount: '0.0001', currency: 'VRSCTEST', pricing });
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

test('2B final fix wave (I1): a dataset sold by contract is at most 32 MB, by the size of its copy; a larger one is refused before anything is sent', async () => {
  const { MAX_DATASET_BYTES } = require('../src/dataset-door');
  const TERMS = { modes: ['pass'], unit: 'query', termOptions: [{ days: 30, passPrice: '1' }], fairUse: { dailyUnits: 10 }, capacity: { maxContracts: 5, maxConcurrent: 2 } };
  const big = { ...PEARS, contract_terms: TERMS };
  const h = harness([LABOUR, DATA_ENTRY], { datasets: [ORCHARD, big] });
  try {
    // 128 rows of 262,144 bytes with their line breaks are the limit exactly; the space around a line is not in the copy.
    const line = `{"t":"${'x'.repeat(MAX_DATASET_BYTES / 128 - 9)}"}`;
    const pears = path.join(h.dir, 'data', 'pears.jsonl');
    const at = (...datasets) => buildLocalCatalog({ agentDir: h.dir, agentConfig: { kind: 'data', datasets } });
    fs.writeFileSync(pears, `${line}   \n`.repeat(128));
    const said = [];
    const fits = await buildLocalCatalog({ agentDir: h.dir, agentConfig: { kind: 'data', datasets: [ORCHARD, big].reverse() }, say: (line) => said.push(line) });
    assert.equal(fits.ok, true, fits.message);
    assert.deepEqual(said, ['Reading the dataset "pears" (32 MB). This can take a minute.'], 'a large file is announced, a small one is not');
    assert.equal(fits.datasets[0].bytes, MAX_DATASET_BYTES);
    fs.appendFileSync(pears, '{}\n');
    for (const over of [big, { ...big, status: 'retired' }]) {
      const refused = await at(over);
      assert.equal(refused.code, 'DATASET_TOO_LARGE_FOR_CONTRACTS');
      assert.match(refused.message, /"pears".*contract_terms is at most 33554432 bytes \(32 MB\)/);
    }
    const r = await h.run();
    assert.equal(r.code, 'DATASET_TOO_LARGE_FOR_CONTRACTS');
    assert.deepEqual(h.calls, [], 'the identity is not even read');
    assert.equal(fs.existsSync(catalogPathFor(h.dir)), false);
    assert.equal((await at(PEARS)).ok, true, 'no contract_terms: not sold by contract');
    // Its copy is there now, and terms that come later meet the limit too.
    assert.equal((await at(big)).code, 'DATASET_TOO_LARGE_FOR_CONTRACTS');
  } finally {
    h.done();
  }
});

test('a copy stops at the limit of its dataset: the end of a file that is too large is never read', async () => {
  const { MAX_DATASET_BYTES } = require('../src/dataset-door');
  const whole = { ...PEARS, whole_price: { currency: 'VRSCTEST', amount: '2' } };
  const h = harness([LABOUR, DATA_ENTRY], { datasets: [ORCHARD] });
  const pears = path.join(h.dir, 'data', 'pears.jsonl');
  const line = `{"t":"${'x'.repeat(MAX_DATASET_BYTES / 128 - 9)}"}\n`; // 256 KB, so 400 of them are 100 MB
  const at = async (...datasets) => {
    const r = await buildLocalCatalog({ agentDir: h.dir, agentConfig: { kind: 'data', datasets } });
    return r.ok ? `${r.datasets.at(-1).bytes}` : `${r.code}: ${r.message}`;
  };
  try {
    // What comes after the limit can't be a row: if it were read, it would be said.
    const write = (rows, last) => {
      const fd = fs.openSync(pears, 'w');
      for (let i = 0; i < rows; i++) fs.writeSync(fd, line);
      fs.writeSync(fd, last);
      fs.closeSync(fd);
    };
    write(128, '{}\nno row\n');
    assert.match(await at(ORCHARD, { ...BY_CONTRACT, id: 'pears', file: 'data/pears.jsonl' }), /^DATASET_TOO_LARGE_FOR_CONTRACTS: The dataset "pears"/);
    assert.match(await at(ORCHARD, whole), /^DATASET_LINE_UNREADABLE: .*line 130 of/, '32 MB is no limit for this one');
    write(400, '');
    assert.equal(await at(ORCHARD, whole), '104857600');
    write(400, '{}\nno row\n');
    assert.match(await at(ORCHARD, { ...whole, edition: 2 }), /^CATALOG_INVALID: .*"pears" whole_price is for 1 to 104857600 bytes/);
    assert.match(await at({ ...whole, edition: 2, contract_terms: CONTRACT_TERMS }), /^DATASET_TOO_LARGE_FOR_CONTRACTS/, 'both: the lower limit');
    assert.match(await at({ ...PEARS, edition: 2 }), /^DATASET_LINE_UNREADABLE: .*line 402 of/, 'sold by the row it has no limit');
    assert.deepEqual(fs.readdirSync(path.join(h.dir, 'datasets', 'editions')).filter((name) => name.startsWith('.tmp')), []);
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
      assert.match(r.message, /"orchard-2026"/, `${label}: the dataset is named`);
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

    // Written again since: the published edition is still what is served. Whether its content changed is found by publishing.
    const editions = path.join(h.dir, 'datasets', 'editions');
    const before = fs.readdirSync(editions, { recursive: true }).sort();
    fs.writeFileSync(path.join(h.dir, 'data', 'orchard.json'), JSON.stringify({ items: apples(13) }));
    const lines = async () => datasetsListLines(await runDatasetsList({ client: h.client, agentDir: h.dir }), { agentId: 'golden' }).join('\n');
    const edited = await lines();
    assert.match(edited, /orchard-2026 .*edition 1.*12 rows/);
    assert.match(edited, /orchard-2026: its file was written again since edition 1 was copied\. Publishing checks whether its content changed/);
    assert.doesNotMatch(edited, /"edition": 2/);
    declare(h.dir, [{ ...ORCHARD, file: 'data/pears.jsonl' }, PEARS]);
    assert.match(await lines(), /orchard-2026: .*names another file than edition 1 was copied from\. Publishing checks whether its content changed/);
    assert.match(edited, /datasets publish golden/);
    declare(h.dir, [{ ...ORCHARD, edition: 2 }, PEARS]);
    const raised = await lines();
    assert.match(raised, /orchard-2026: edition 2 is not published yet/);
    assert.match(raised, /datasets publish golden/);
    assert.deepEqual(fs.readdirSync(editions, { recursive: true }).sort(), before, 'a list makes no copy');

    // A config that the catalog would refuse is said as well.
    for (const fields of [[null], [{ name: 'when', type: 'date' }]]) {
      declare(h.dir, [{ ...ORCHARD, fields }, PEARS]);
      assert.match(await lines(), /CATALOG_INVALID.*"orchard-2026"\.fields\[0\]/);
    }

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
  assert.match(publish, /entry price set from dataset \$\{[^}]+\}: \$\{[^}]+\} \$\{[^}]+\} \$\{p\.per/, 'the chosen price is said, and what it is for');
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

// ── stage 3 plan 2 Task 5: editions ─────────────────────────────────────────

const GUIDE = { id: 'guide', kind: 'file', file: 'data/guide.pdf', title: 'A guide', edition: 1, whole_price: { currency: 'VRSCTEST', amount: '5.00' }, file_name: 'Apple guide.pdf', media_type: 'application/pdf' };
const recordsOf = (dir) => validateCatalog(fs.readFileSync(catalogPathFor(dir))).datasets;
const contentOf = (dir, id, number) => fs.readFileSync(path.join(dir, 'datasets', 'editions', id, String(number), id === 'guide' ? 'file.bin' : 'rows.jsonl'));
const snapshots = (dir) => { try { return fs.readdirSync(path.join(dir, 'snapshots')); } catch { return []; } };
const jsonl = (rows) => rows.map((r) => `${JSON.stringify(r)}\n`).join('');

test('what is published names its copy: number, day, hash, root, rows and size', async () => {
  const h = harness([LABOUR, DATA_ENTRY]);
  try {
    const r = await h.run({ now: () => new Date('2026-12-16T23:59:00Z') });
    assert.equal(r.ok, true, r.message);
    const [orchard, pears] = recordsOf(h.dir);
    const copy = contentOf(h.dir, 'orchard-2026', 1);
    assert.equal(copy.toString('utf8'), jsonl(apples(12)));
    assert.deepEqual([orchard.kind, orchard.rows, orchard.bytes], ['rows', 12, copy.length]);
    assert.deepEqual(orchard.edition, { number: 1, date: '2026-12-16', sha256: sha256(copy), rowsRoot: orchard.edition.rowsRoot });
    assert.match(orchard.edition.rowsRoot, /^[0-9a-f]{64}$/);
    assert.notEqual(orchard.edition.rowsRoot, pears.edition.rowsRoot);
    assert.deepEqual(r.datasets.map((d) => [d.id, d.edition, d.date, d.rows]), [['orchard-2026', 1, '2026-12-16', 12], ['pears', 1, '2026-12-16', 30]]);
  } finally {
    h.done();
  }
});

test('publishing again without a change writes nothing, and the days stay', async () => {
  const h = harness([LABOUR, DATA_ENTRY]);
  try {
    assert.equal((await h.run({ now: () => new Date('2026-12-16T12:00:00Z') })).ok, true);
    h.confirm();
    const files = () => fs.readdirSync(path.join(h.dir, 'datasets'), { recursive: true }).sort()
      .map((f) => { const st = fs.statSync(path.join(h.dir, 'datasets', f)); return [f, st.ino, st.isFile() ? st.mtimeMs : 0]; });
    const before = files();
    const again = await h.run({ now: () => new Date('2026-12-18T12:00:00Z') });
    assert.equal(again.unchanged, true, again.message);
    assert.deepEqual(files(), before);
    // A new edition of one dataset: the other keeps its copy and its day.
    fs.writeFileSync(path.join(h.dir, 'data', 'orchard.json'), JSON.stringify({ items: apples(13) }));
    declare(h.dir, [{ ...ORCHARD, edition: 2 }, PEARS]);
    assert.equal((await h.run({ now: () => new Date('2026-12-18T12:00:00Z') })).unchanged, false);
    assert.deepEqual(recordsOf(h.dir).map((d) => [d.edition.number, d.edition.date]), [[2, '2026-12-18'], [1, '2026-12-16']]);
  } finally {
    h.done();
  }
});

test('an edited file, other fields or a lower number under a published edition: refused before the identity is read', async () => {
  const h = harness([LABOUR, DATA_ENTRY], { datasets: [{ ...ORCHARD, edition: 2 }, PEARS] });
  try {
    assert.equal((await h.run()).ok, true);
    h.confirm();
    const catalog = fs.readFileSync(catalogPathFor(h.dir));
    const copy = contentOf(h.dir, 'orchard-2026', 2);
    const was = snapshots(h.dir);
    const live = path.join(h.dir, 'data', 'orchard.json');
    const original = fs.readFileSync(live);
    for (const [what, config, content, code] of [
      ['the file', { edition: 2 }, JSON.stringify({ items: [...apples(11), { id: 11, color: 'red' }] }), 'DATASET_EDITION_CHANGED_FILE'],
      ['the fields', { edition: 2, fields: FIELDS.slice(1) }, original, 'DATASET_EDITION_CHANGED_FILE'],
      ['the number', { edition: 1 }, original, 'DATASET_EDITION_LOWER'],
      ['no number', { edition: undefined }, original, 'DATASET_EDITION_REQUIRED'],
    ]) {
      fs.writeFileSync(live, content);
      declare(h.dir, [{ ...ORCHARD, ...config }, PEARS]);
      h.calls.length = 0;
      const r = await h.run();
      assert.deepEqual([r.ok, r.code], [false, code], what);
      assert.match(r.message, /"orchard-2026"/, what);
      assert.deepEqual(h.calls, [], what);
      assert.deepEqual(snapshots(h.dir), was, `${what}: no snapshot`);
      assert.deepEqual(fs.readFileSync(catalogPathFor(h.dir)), catalog, what);
      assert.deepEqual(contentOf(h.dir, 'orchard-2026', 2), copy, what);
    }
  } finally {
    h.done();
  }
});

test('a dataset that is taken off and listed again keeps its numbers', async () => {
  const h = harness([LABOUR, DATA_ENTRY], { datasets: [{ ...ORCHARD, edition: 2 }, PEARS] });
  const publish = async (...datasets) => { declare(h.dir, datasets); const r = await h.run(); if (r.ok) h.confirm(); return r; };
  try {
    assert.equal((await h.run({ now: () => new Date('2026-12-16T12:00:00Z') })).ok, true);
    h.confirm();
    assert.equal((await publish(PEARS)).ok, true);
    assert.deepEqual(recordsOf(h.dir).map((d) => d.datasetId), ['pears']);
    assert.equal((await publish({ ...ORCHARD, edition: 1 }, PEARS)).code, 'DATASET_EDITION_LOWER');
    fs.writeFileSync(path.join(h.dir, 'data', 'orchard.json'), JSON.stringify({ items: apples(13) }));
    assert.equal((await publish({ ...ORCHARD, edition: 2 }, PEARS)).code, 'DATASET_EDITION_CHANGED_FILE');
    fs.writeFileSync(path.join(h.dir, 'data', 'orchard.json'), JSON.stringify({ items: apples(12) }));
    assert.equal((await publish({ ...ORCHARD, edition: 2, fields: [] }, PEARS)).code, 'DATASET_EDITION_CHANGED_FILE');
    const back = await publish({ ...ORCHARD, edition: 2 }, PEARS);
    assert.equal(back.ok, true, back.message);
    assert.equal(recordsOf(h.dir)[0].edition.date, '2026-12-16');
  } finally {
    h.done();
  }
});

test('a line that is no row: its number in the seller\'s file is said, and nothing is published', async () => {
  const h = harness([LABOUR, DATA_ENTRY]);
  try {
    const lines = jsonl(apples(9)).split('\n');
    lines[6] = '{"id": 6, "color": red}';
    fs.writeFileSync(path.join(h.dir, 'data', 'pears.jsonl'), lines.join('\n'));
    const r = await h.run();
    assert.equal(r.code, 'DATASET_LINE_UNREADABLE');
    assert.match(r.message, /"pears": line 7 of .*pears\.jsonl/);
    assert.deepEqual(h.calls, []);
    assert.equal(fs.existsSync(catalogPathFor(h.dir)), false);
  } finally {
    h.done();
  }
});

test('a publish that stops while it makes a copy: the old edition is still the published one, and the next publish works', async (t) => {
  const h = harness([LABOUR, DATA_ENTRY]);
  try {
    assert.equal((await h.run()).ok, true);
    h.confirm();
    const catalog = fs.readFileSync(catalogPathFor(h.dir));
    fs.writeFileSync(path.join(h.dir, 'data', 'orchard.json'), JSON.stringify({ items: apples(13) }));
    declare(h.dir, [{ ...ORCHARD, edition: 2 }, PEARS]);
    const editions = path.join(h.dir, 'datasets', 'editions');
    const rename = fs.renameSync;
    t.mock.method(fs, 'renameSync', (from, to) => { if (to === path.join(editions, 'orchard-2026', '2')) throw new Error('killed'); return rename(from, to); });
    h.calls.length = 0;
    const r = await h.run();
    t.mock.restoreAll();
    assert.equal(r.ok, false);
    assert.match(r.message, /"orchard-2026".*killed/);
    assert.deepEqual(h.calls, []);
    assert.deepEqual(fs.readFileSync(catalogPathFor(h.dir)), catalog);
    assert.equal(contentOf(h.dir, 'orchard-2026', 1).toString('utf8'), jsonl(apples(12)));
    // What a killed program leaves, since it cannot clean up after itself.
    fs.mkdirSync(path.join(editions, '.tmp-orchard-2026-2-1-abcd'));
    fs.writeFileSync(path.join(editions, '.tmp-orchard-2026-2-1-abcd', 'rows.jsonl'), '{"id":');
    const next = await h.run();
    assert.equal(next.ok, true, next.message);
    assert.equal(contentOf(h.dir, 'orchard-2026', 2).toString('utf8'), jsonl(apples(13)));
    assert.deepEqual(fs.readdirSync(editions).sort(), ['orchard-2026', 'pears']);
  } finally {
    h.done();
  }
});

test('a dataset that is a file: no fields, a price for the whole, and the entry priced from it', async () => {
  const h = harness([LABOUR], { datasets: [GUIDE], files: {} });
  try {
    const content = crypto.randomBytes(5000);
    fs.writeFileSync(path.join(h.dir, 'data', 'guide.pdf'), content);
    const r = await h.run();
    assert.equal(r.ok, true, r.message);
    const [guide] = recordsOf(h.dir);
    assert.deepEqual(guide, {
      datasetId: 'guide', title: 'A guide', description: '', kind: 'file', rows: 0, bytes: 5000, fields: [], wholePrice: { currency: 'VRSCTEST', amount: '5' },
      edition: { number: 1, date: guide.edition.date, sha256: sha256(content) }, fileName: 'Apple guide.pdf', mediaType: 'application/pdf', status: 'active',
    });
    assert.deepEqual(contentOf(h.dir, 'guide', 1), content);
    const pricing = [{ currency: 'VRSCTEST', amount: '5' }];
    assert.deepEqual(r.entryPricing, { from: 'guide', per: 'whole', amount: '5', currency: 'VRSCTEST', pricing });
    assert.deepEqual(servicesOfTx(h.state.hex)[1], newEntry('Datasets', r.hash, pricing));
  } finally {
    h.done();
  }
});

test('the entry\'s price: a dataset\'s price per row first, its whole price when it has no other', () => {
  const V = (amount, currency = 'VRSC') => ({ currency, amount });
  const pricing = (...datasets) => entryPricingFor(datasets);
  assert.deepEqual(pricing({ id: 'a', price: V('0.001'), wholePrice: V('25') }), { from: 'a', per: 'row', amount: '0.001', currency: 'VRSC', pricing: [V('0.001')] });
  assert.deepEqual(pricing({ id: 'a', wholePrice: V('25') }), { from: 'a', per: 'whole', amount: '25', currency: 'VRSC', pricing: [V('25')] });
  assert.deepEqual(pricing({ id: 'a', wholePrice: V('25') }, { id: 'b', price: V('1', 'tBTC.vETH') }).pricing, [V('25'), V('1', 'tBTC.vETH')]);
  assert.equal(pricing(), null);
});

test('prices go into the catalog in their one form', async () => {
  const h = harness([LABOUR, DATA_ENTRY], { datasets: [{ ...ORCHARD, price: { currency: 'VRSC', amount: '0.0010' }, whole_price: { currency: 'VRSC', amount: '2.00' } }] });
  try {
    const r = await h.run();
    assert.equal(r.ok, true, r.message);
    const [d] = recordsOf(h.dir);
    assert.deepEqual([d.pricing.amount, d.wholePrice.amount], ['0.001', '2']);
  } finally {
    h.done();
  }
});

test('the catalog\'s own rules are checked before a copy is made, and said with the dataset\'s name and the seller\'s own keys', async () => {
  const file = (over) => ({ ...GUIDE, ...over });
  for (const [what, datasets, said] of [
    ['a name that ends otherwise', [ORCHARD, file({ file_name: 'guide.exe' })], /"guide" file_name must end in \.pdf/],
    ['no name', [file({ file_name: undefined })], /"guide" file_name must be 1 to 120 characters/],
    ['a price per row for a file', [file({ price: { currency: 'VRSCTEST', amount: '1' } })], /"guide" is a file, and a file has no price\b/],
    ['an empty file', [file({ file: 'data/empty.pdf' })], /"guide" whole_price is for 1 to 104857600 bytes/],
    ['a file over 100 MB', [file({ file: 'data/huge.pdf' })], /"guide" whole_price is for 1 to 104857600 bytes/],
    ['two currencies', [ORCHARD, { ...PEARS, whole_price: { currency: 'VRSC', amount: '1' } }], /"pears" price and whole_price must be in one currency/],
    ['a name for rows', [{ ...ORCHARD, file_name: 'a.txt' }], /"orchard-2026" is not a file, and only a file has a file_name and a media_type/],
    ['a field declared twice', [ORCHARD, { ...PEARS, fields: [FIELDS[1], FIELDS[1]] }], /"pears"\.fields\[1\] name "variety" is declared twice/],
  ]) {
    const h = harness([LABOUR, DATA_ENTRY], { datasets });
    try {
      fs.writeFileSync(path.join(h.dir, 'data', 'guide.pdf'), 'a guide');
      fs.writeFileSync(path.join(h.dir, 'data', 'empty.pdf'), '');
      fs.writeFileSync(path.join(h.dir, 'data', 'huge.pdf'), '');
      fs.truncateSync(path.join(h.dir, 'data', 'huge.pdf'), 104857601);
      const r = await h.run();
      assert.deepEqual([r.ok, r.code], [false, 'CATALOG_INVALID'], what);
      assert.match(r.message, said, what);
      assert.deepEqual(h.calls, [], what);
      assert.equal(fs.existsSync(path.join(h.dir, 'datasets', 'editions')), false, `${what}: no copy`);
    } finally {
      h.done();
    }
  }
  // What only the copy shows is refused after it, as early as before: rows without a single one cannot be sold whole.
  const h = harness([LABOUR, DATA_ENTRY], { datasets: [{ ...ORCHARD, whole_price: { currency: 'VRSCTEST', amount: '1' } }], files: { 'orchard.json': [] } });
  try {
    const r = await h.run();
    assert.equal(r.code, 'CATALOG_INVALID');
    assert.match(r.message, /"orchard-2026" whole_price is for 1/);
    assert.deepEqual(h.calls, []);
  } finally {
    h.done();
  }
});

test('a publish that fails before the broadcast leaves the number free for another file', async () => {
  const h = harness([LABOUR, DATA_ENTRY]);
  try {
    const getUtxos = h.client.getUtxos;
    h.client.getUtxos = async () => ({ utxos: [] });
    assert.equal((await h.run()).code, 'NO_UTXOS');
    h.client.getUtxos = getUtxos;
    fs.writeFileSync(path.join(h.dir, 'data', 'orchard.json'), JSON.stringify({ items: apples(13) }));
    const r = await h.run();
    assert.equal(r.ok, true, r.message);
    assert.deepEqual([recordsOf(h.dir)[0].edition.number, recordsOf(h.dir)[0].rows], [1, 13]);
  } finally {
    h.done();
  }
});

test('after a publish the editions nobody needs are deleted: one that was on sale stays for two days', async () => {
  const h = harness([LABOUR, DATA_ENTRY], { datasets: [ORCHARD] });
  const numbers = () => fs.readdirSync(path.join(h.dir, 'datasets', 'editions', 'orchard-2026')).sort();
  const publish = async (n, iso) => {
    fs.writeFileSync(path.join(h.dir, 'data', 'orchard.json'), JSON.stringify({ items: apples(10 + n) }));
    declare(h.dir, [{ ...ORCHARD, edition: n }]);
    const r = await h.run({ now: () => new Date(iso) });
    assert.equal(r.ok, true, r.message);
    h.confirm();
  };
  try {
    await publish(1, '2026-12-16T12:00:00Z');
    // A preview of a number that is then passed over was never published: it is not "the one before".
    fs.writeFileSync(path.join(h.dir, 'data', 'orchard.json'), JSON.stringify({ items: apples(5) }));
    assert.equal((await buildLocalCatalog({ agentDir: h.dir, agentConfig: { datasets: [{ ...ORCHARD, edition: 2 }] } })).ok, true);
    assert.deepEqual(numbers(), ['1', '2']);
    await publish(3, '2026-12-20T12:00:00Z');
    assert.deepEqual(numbers(), ['1', '3']);
    await publish(4, '2026-12-20T13:00:00Z');
    assert.deepEqual(numbers(), ['1', '3', '4'], 'sales of 1 were open an hour ago');
    const again = await h.run({ now: () => new Date('2026-12-22T12:59:00Z') });
    assert.equal(again.unchanged, true);
    assert.deepEqual(numbers(), ['3', '4']);
    await h.run({ now: () => new Date('2026-12-22T13:00:00Z') });
    assert.deepEqual(numbers(), ['4']);
  } finally {
    h.done();
  }
});

test('a catalog from before editions: the list says what to do, and publishing with numbers replaces it', async () => {
  const h = harness([LABOUR, DATA_ENTRY], { datasets: [{ ...ORCHARD, edition: undefined }] });
  try {
    fs.mkdirSync(path.dirname(catalogPathFor(h.dir)), { recursive: true });
    fs.writeFileSync(catalogPathFor(h.dir), JSON.stringify({ v: 1, datasets: [{
      datasetId: 'orchard-2026', title: 'Orchard 2026', description: '', rows: 12, bytes: 800, fields: FIELDS, pricing: { currency: 'VRSCTEST', amount: '0.0001' }, status: 'active' }] }));
    const lines = async () => datasetsListLines(await runDatasetsList({ client: h.client, agentDir: h.dir }), { agentId: 'golden' }).join('\n');
    const old = await lines();
    assert.match(old, new RegExp(`before editions.*"edition" number.*j41-dispatcher datasets publish ${path.basename(h.dir)} --yes`));
    assert.match(old, /DATASET_EDITION_REQUIRED.*"orchard-2026"/);
    declare(h.dir, [ORCHARD]);
    const r = await h.run();
    assert.equal(r.ok, true, r.message);
    assert.doesNotMatch(await lines(), /before editions|EDITION_REQUIRED/);
  } finally {
    h.done();
  }
});

// ── what is served: the copy of the published edition ────────────────────────

const SELLER = 'iTesterAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const CONTRACT_TERMS = { modes: ['pass'], unit: 'query', termOptions: [{ days: 30, passPrice: '1' }], fairUse: { dailyUnits: 10 }, capacity: { maxContracts: 5, maxConcurrent: 2 } };
const BY_CONTRACT = { ...ORCHARD, contract_terms: CONTRACT_TERMS };
const REDS = [{ field: 'color', op: 'eq', value: 'red' }];

/** A door and a contract handler on one agent's folder, as the dispatcher runs them, and a paid job for each dataset. */
async function sellerAt(dir) {
  const terms = (dataset, where, q) => ({ dataset, v: 2, where, ...(q ? { q } : {}) });
  const canonical = (t) => canonicalize(t);
  const jobs = Object.fromEntries(['orchard-2026', 'pears'].map((id) => [id, {
    id, sellerVerusId: SELLER, buyerVerusId: 'buyer@', amount: '1', currency: 'VRSCTEST', payment: { verified: true },
    reviewWindowExpiresAt: new Date(Date.now() + 600_000).toISOString(),
    datasetTerms: { v: 2, datasetId: id, canonical: canonical(terms(id, REDS)), hash: sha256(canonical(terms(id, REDS))) },
  }]));
  const door = createOrchardDoor({
    docPath: path.join(__dirname, '../templates/orchard-apples.json'), unitPrice: '0.0001', secret: 'served', verifyMessage: () => true,
    getJob: async (id) => jobs[id], sellers: [{ iAddress: SELLER, agentDir: dir }], identityAddresses: async () => ['Rbuyer'],
  });
  const tokens = {};
  for (const id of Object.keys(jobs)) {
    tokens[id] = (await door.openGrant({ jobId: id, timestamp: Math.floor(Date.now() / 1000), signature: 's', address: 'Rbuyer', buyer: 'buyer@' })).token;
  }
  const datasets = agentDatasets(dir);
  const handler = createDataHandler({ datasets: (id) => datasets.resolve(id), scanGate: createScanGate() });
  return {
    door,
    quote: (id, where = REDS, q) => door.quoteDataset(SELLER, id, Buffer.from(canonical(terms(id, where, q))).toString('base64url')),
    paid: (id) => door.rowsForDataset(SELLER, id, tokens[id], new URLSearchParams()),
    async ask(id, where = REDS, q) {
      const r = await handler.answer({ kind: 'data', datasetId: id }, JSON.stringify({ where, ...(q ? { q } : {}) }));
      return r.bytes ? { status: r.status, ...JSON.parse(r.bytes.toString('utf8')) } : r;
    },
  };
}
const idsOf = (r) => (r.items || r.rows || []).map((row) => row.id);

test('an edit of the seller\'s file changes nothing for buyers until the next publish: not a quote, not paid rows, not a contract query', async () => {
  const h = harness([LABOUR, DATA_ENTRY], { datasets: [BY_CONTRACT, PEARS] });
  try {
    assert.equal((await h.run()).ok, true);
    h.confirm();
    const now = async (s) => [(await s.quote('orchard-2026')).matchCount, idsOf(await s.paid('orchard-2026')), idsOf(await s.ask('orchard-2026'))];
    const running = await sellerAt(h.dir);
    const first = [4, [0, 3, 6, 9], [0, 3, 6, 9]];
    assert.deepEqual(await now(running), first);
    const live = path.join(h.dir, 'data', 'orchard.json');
    for (const edit of [() => fs.writeFileSync(live, JSON.stringify({ items: apples(24) })), () => fs.writeFileSync(live, 'half of a fi'), () => fs.rmSync(live)]) {
      edit();
      assert.deepEqual(await now(running), first);
      assert.deepEqual(await now(await sellerAt(h.dir)), first, 'also in a program that starts now');
    }
    // A number and fields in the config that are not published yet change nothing either.
    fs.writeFileSync(live, JSON.stringify({ items: apples(24) }));
    declare(h.dir, [{ ...BY_CONTRACT, edition: 2, fields: FIELDS.slice(1) }, PEARS]);
    assert.deepEqual(await now(running), first);
    declare(h.dir, [{ ...BY_CONTRACT, edition: 2 }, PEARS]);
    assert.equal((await h.run()).ok, true);
    const reds = [0, 3, 6, 9, 12, 15, 18, 21];
    assert.deepEqual(await now(running), [8, reds, reds], 'the new edition, without a restart');
  } finally {
    h.done();
  }
});

test('a copy that is missing or damaged: not quoted, not served, not contracted, and said once; the other datasets go on; publishing repairs it', async (t) => {
  const h = harness([LABOUR, DATA_ENTRY], { datasets: [BY_CONTRACT, { ...PEARS, contract_terms: CONTRACT_TERMS }] });
  try {
    assert.equal((await h.run()).ok, true);
    h.confirm();
    const s = await sellerAt(h.dir);
    const copy = path.join(h.dir, 'datasets', 'editions', 'orchard-2026', '1');
    const rows = path.join(copy, 'rows.jsonl');
    const cut = (bytes) => bytes.subarray(0, bytes.length - 1);
    for (const [what, damage] of [
      ['the folder is gone', () => fs.rmSync(copy, { recursive: true })],
      ['the rows are gone', () => fs.rmSync(rows)],
      ['a byte is missing', () => fs.writeFileSync(rows, cut(fs.readFileSync(rows)))],
      ['the tree is cut', () => { const tree = path.join(copy, 'tree.bin'); fs.writeFileSync(tree, cut(fs.readFileSync(tree))); }],
      ['another content\'s hash', () => { const meta = path.join(copy, 'meta.json'); fs.writeFileSync(meta, JSON.stringify({ ...JSON.parse(fs.readFileSync(meta)), sha256: HASH_A })); }],
      ['the same size, but not rows', () => fs.writeFileSync(rows, Buffer.alloc(fs.statSync(rows).size, 'x'))],
    ]) {
      damage();
      const log = t.mock.method(console, 'error', () => {});
      for (let i = 0; i < 2; i++) {
        // Other questions each time: an answer that is remembered needs no copy.
        assert.equal((await s.quote('orchard-2026', [{ field: 'weight_g', op: 'gte', value: i }], what.includes('size') ? 'a' : 'b')).error, 'DATASET_UNAVAILABLE', what);
        assert.equal((await s.paid('orchard-2026')).error, 'DATASET_UNAVAILABLE', what);
        assert.deepEqual(await s.ask('orchard-2026'), { unavailable: true }, what);
      }
      const said = log.mock.calls.map((c) => c.arguments.join(' '));
      log.mock.restore();
      assert.equal(said.length, 1, `${what}: ${said.join('\n')}`);
      assert.match(said[0], new RegExp(`orchard-2026.*j41-dispatcher datasets publish ${path.basename(h.dir)} --yes`));
      assert.equal((await s.quote('pears')).matchCount, 10);
      assert.equal((await s.paid('pears')).count, 10);
      assert.equal((await s.ask('pears')).total, 10);
      const repaired = await h.run();
      assert.equal(repaired.unchanged, true, repaired.message);
      assert.deepEqual(idsOf(await s.paid('orchard-2026')), [0, 3, 6, 9], `${what}, then repaired`);
      assert.deepEqual(idsOf(await s.ask('orchard-2026')), [0, 3, 6, 9]);
    }
  } finally {
    h.done();
  }
});

test('a file that can\'t be read for a moment: the publish stops, and what was published stays as it was', async (t) => {
  const h = harness([LABOUR, DATA_ENTRY]);
  try {
    assert.equal((await h.run()).ok, true);
    h.confirm();
    fs.writeFileSync(path.join(h.dir, 'data', 'orchard.json'), JSON.stringify({ items: apples(20) }));
    declare(h.dir, [{ ...ORCHARD, edition: 2 }, PEARS]);
    h.client.getUtxos = async () => { throw new Error('no coins'); };
    const files = [catalogPathFor(h.dir), path.join(h.dir, 'datasets', 'editions.json')];
    const before = files.map((f) => fs.readFileSync(f, 'utf8'));
    const { readFileSync } = fs;
    for (let nth = 1, isOver = false; !isOver; nth++) {
      let reads = 0;
      const mock = t.mock.method(fs, 'readFileSync', (f, ...more) => {
        if (files.includes(f) && ++reads === nth) throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE', syscall: 'open' });
        return readFileSync(f, ...more);
      });
      const r = await h.run();
      mock.mock.restore();
      isOver = reads < nth;
      assert.equal(r.ok, false);
      assert.match(r.message, isOver ? /no coins/ : /EMFILE.*Nothing was published|no coins/, `read ${nth}`);
      assert.deepEqual(files.map((f) => fs.readFileSync(f, 'utf8')), before, `read ${nth}`);
    }
  } finally {
    h.done();
  }
});

/** editions.json or catalog.json, broken for good: what is said of it, and how to break it. */
const BREAK = {
  EACCES: (file) => fs.chmodSync(file, 0),
  EISDIR: (file) => { fs.rmSync(file); fs.mkdirSync(file); },
  EIO: (file, t) => {
    const { readFileSync } = fs;
    const { ino } = fs.statSync(file);
    t.mock.method(fs, 'readFileSync', (f, ...more) => {
      if (f === file && fs.statSync(f).ino === ino) throw Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO', errno: -5, syscall: 'read' });
      return readFileSync(f, ...more);
    });
  },
  NOT_JSON: (file) => fs.truncateSync(file, 10),
};

test('editions.json or catalog.json is broken: it is named, a preview changes nothing, and a publish makes it again and keeps it', async (t) => {
  for (const name of ['editions.json', 'catalog.json']) {
    for (const [why, spoil] of Object.entries(BREAK)) {
      if (name === 'catalog.json' && why === 'NOT_JSON') continue; // it can be read: what it says doesn't count, as before
      for (const isChanged of [false, true]) {
        const h = harness([LABOUR, DATA_ENTRY]);
        const label = `${name} ${why} ${isChanged}`;
        try {
          assert.equal((await h.run()).ok, true);
          h.confirm();
          writeApples(h.dir, 13);
          declare(h.dir, [{ ...ORCHARD, edition: 2 }, PEARS]);
          assert.equal((await h.run()).ok, true);
          h.confirm();
          if (isChanged) declare(h.dir, [{ ...ORCHARD, edition: 2, price: { currency: 'VRSCTEST', amount: '0.0007' } }, PEARS]);
          const folder = path.join(h.dir, 'datasets');
          const file = path.join(folder, name);
          const names = () => fs.readdirSync(folder).sort();
          const before = names();
          spoil(file, t);
          const said = [];
          const preview = await buildLocalCatalog({ agentDir: h.dir, say: (line) => said.push(line) });
          assert.equal(preview.ok, true, `${label}: ${preview.message}`);
          assert.equal(said.length, 1, label);
          assert.ok(said[0].includes(file) && said[0].includes(`can't be read (${why})`) && /Publishing makes a new one/.test(said[0]), said[0]);
          assert.deepEqual(names(), before, label);
          const list = datasetsListLines(await runDatasetsList({ client: h.client, agentDir: h.dir }), { agentId: 'golden' }).join('\n');
          assert.ok(list.includes(said[0].slice(3).trim()) && /Publish: j41-dispatcher datasets publish golden --yes/.test(list), list);

          // It fails before anything is sent: everything is as it was.
          const { getUtxos } = h.client;
          if (isChanged) {
            h.client.getUtxos = async () => { throw new Error('no coins'); };
            assert.match((await h.run()).message, /no coins/, label);
            assert.deepEqual(names(), before, label);
            h.client.getUtxos = getUtxos;
          }
          const warned = [];
          const r = await h.run({ warn: (line) => warned.push(line) });
          t.mock.restoreAll();
          assert.equal(r.ok, true, `${label}: ${r.message}`);
          const kept = names().filter((n) => !before.includes(n));
          assert.equal(kept.length, 1, label);
          assert.ok(kept[0].startsWith(`${name}.unreadable-`), kept[0]);
          assert.ok(warned.length === 1 && warned[0].includes(file) && warned[0].includes(kept[0]), warned.join());
          assert.equal(publishedEditions(h.dir).get('orchard-2026').number, 2, label);
          assert.equal(validateCatalog(fs.readFileSync(catalogPathFor(h.dir))).ok, true, label);
          // What went off sale today isn't known, so nothing is deleted.
          assert.deepEqual(fs.readdirSync(path.join(folder, 'editions', 'orchard-2026')), ['1', '2'], label);
          if (isChanged) h.confirm();
          warned.length = 0;
          assert.deepEqual([(await h.run({ warn: (line) => warned.push(line) })).unchanged, warned], [true, []], `${label}: mended`);
        } finally {
          t.mock.restoreAll();
          h.done();
        }
      }
    }
  }
});

test('editions.json or catalog.json can\'t be read for a moment: nothing is made again, and the seller tries again', async (t) => {
  for (const name of ['editions.json', 'catalog.json']) {
    const h = harness([LABOUR, DATA_ENTRY]);
    try {
      assert.equal((await h.run()).ok, true);
      h.confirm();
      const file = path.join(h.dir, 'datasets', name);
      const before = fs.readFileSync(file, 'utf8');
      const { readFileSync } = fs;
      const mock = t.mock.method(fs, 'readFileSync', (f, ...more) => {
        if (f === file) throw Object.assign(new Error('EMFILE: too many open files, open'), { code: 'EMFILE', syscall: 'open', path: file });
        return readFileSync(f, ...more);
      });
      const r = await h.run();
      mock.mock.restore();
      assert.deepEqual([r.ok, r.code], [false, 'DATASETS_NOT_READ'], name);
      assert.ok(r.message.includes(`${file} can't be read at the moment (EMFILE)`) && r.message.endsWith('Nothing was published. Try again.'), r.message);
      assert.equal(fs.readFileSync(file, 'utf8'), before);
      assert.deepEqual(fs.readdirSync(path.dirname(file)).filter((n) => n.includes('unreadable')), []);
    } finally {
      h.done();
    }
  }
});

test('a broken editions.json and a full disk: it is back in its place, and nothing is published', async (t) => {
  const h = harness([LABOUR, DATA_ENTRY]);
  try {
    assert.equal((await h.run()).ok, true);
    h.confirm();
    const folder = path.join(h.dir, 'datasets');
    const before = fs.readdirSync(folder).sort();
    fs.chmodSync(path.join(folder, 'editions.json'), 0);
    const full = fullDiskFor(t, 'catalog.json');
    const r = await h.run();
    full.mock.restore();
    assert.deepEqual([r.code, fs.readdirSync(folder).sort()], ['CATALOG_NOT_WRITTEN', before]);
    assert.throws(() => fs.readFileSync(path.join(folder, 'editions.json')), { code: 'EACCES' });
  } finally {
    h.done();
  }
});

test('a copy whose rows or tree can\'t be read is made again from the seller\'s file; with another content there, it stays as it is', async (t) => {
  for (const name of ['rows.jsonl', 'tree.bin']) {
    const h = harness([LABOUR, DATA_ENTRY]);
    try {
      assert.equal((await h.run()).ok, true);
      h.confirm();
      const file = path.join(h.dir, 'datasets', 'editions', 'orchard-2026', '1', name);
      const whole = fs.readFileSync(file);
      fs.chmodSync(file, 0);
      writeApples(h.dir, 13);
      const other = await h.run();
      assert.deepEqual([other.ok, other.code], [false, 'DATASET_EDITION_CHANGED_FILE'], name);
      assert.throws(() => fs.readFileSync(file), { code: 'EACCES' });
      writeApples(h.dir, 12);
      const r = await h.run();
      assert.deepEqual([r.ok, r.unchanged], [true, true], r.message);
      assert.ok(fs.readFileSync(file).equals(whole), name);
      // Without the seller's file there is nothing to make it from: it is said which one can't be read.
      fs.rmSync(path.join(h.dir, 'data', 'orchard.json'));
      declare(h.dir, [{ ...ORCHARD, status: 'retired' }, PEARS]);
      const { read } = fs;
      const { ino } = fs.statSync(file);
      t.mock.method(fs, 'read', (fd, buffer, offset, length, position, done) => (fs.fstatSync(fd).ino === ino
        ? done(Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO', syscall: 'read' })) : read(fd, buffer, offset, length, position, done)));
      const gone = await h.run();
      t.mock.restoreAll();
      assert.deepEqual([gone.ok, gone.code], [false, 'DATASET_COPY_FAILED'], name);
      assert.ok(gone.message.includes('EIO') && gone.message.includes(file), gone.message);
    } finally {
      t.mock.restoreAll();
      h.done();
    }
  }
});

test('datasets list says what can\'t be read, and the rest', async () => {
  const h = harness([LABOUR, DATA_ENTRY]);
  try {
    assert.equal((await h.run()).ok, true);
    const lines = async () => datasetsListLines(await runDatasetsList({ client: h.client, agentDir: h.dir }), { agentId: 'golden' }).join('\n');
    const copy = path.join(h.dir, 'datasets', 'editions', 'orchard-2026');
    fs.chmodSync(copy, 0);
    const one = await lines();
    fs.chmodSync(copy, 0o700);
    assert.match(one, /orchard-2026: the copy of edition 1 can't be read \(EACCES\)/);
    assert.match(one, /pears .*edition 1.*30 rows/);
    const numbers = path.join(h.dir, 'datasets', 'editions.json');
    fs.chmodSync(numbers, 0);
    const none = await lines();
    fs.chmodSync(numbers, 0o600);
    assert.match(none, /editions\.json can't be read \(EACCES\)/);
    assert.match(none, /orchard-2026 .*12 rows/);
  } finally {
    h.done();
  }
});

test('a catalog from before editions serves none of its datasets, and says once what to do; the legacy dataset goes on', async (t) => {
  const h = harness([LABOUR, DATA_ENTRY], { datasets: [BY_CONTRACT] });
  try {
    assert.equal((await h.run()).ok, true);
    const s = await sellerAt(h.dir);
    const doc = JSON.parse(fs.readFileSync(catalogPathFor(h.dir)));
    delete doc.datasets[0].edition;
    delete doc.datasets[0].kind;
    fs.writeFileSync(catalogPathFor(h.dir), JSON.stringify(doc));
    const log = t.mock.method(console, 'error', () => {});
    for (let i = 0; i < 2; i++) {
      assert.equal(await s.quote('orchard-2026'), null);
      assert.equal(s.door.datasetCard(SELLER, 'orchard-2026'), null);
      assert.equal((await s.paid('orchard-2026')).error, 'DATASET_UNAVAILABLE');
      assert.deepEqual(await s.ask('orchard-2026'), { unavailable: true });
      assert.equal(sellsDataByContract(h.dir), false);
    }
    assert.equal(log.mock.callCount(), 1);
    assert.match(log.mock.calls[0].arguments[0], /before editions.*"edition" number.*j41-dispatcher datasets publish .* --yes/);
    assert.equal((await s.door.quote({ color: 'red' })).quote, true);
  } finally {
    h.done();
  }
});

test('a dataset without a price per row has no quote: the refusal says why, and nothing is counted', async () => {
  const whole = { ...ORCHARD, price: undefined, whole_price: { currency: 'VRSCTEST', amount: '25' } };
  const h = harness([LABOUR, DATA_ENTRY], { datasets: [whole, GUIDE], files: { 'orchard.json': apples(12) } });
  try {
    fs.writeFileSync(path.join(h.dir, 'data', 'guide.pdf'), 'a guide');
    assert.equal((await h.run()).ok, true);
    const s = await sellerAt(h.dir);
    for (const id of ['orchard-2026', 'guide']) {
      const r = await s.quote(id, []);
      assert.deepEqual([r.error, r.matchCount], ['DATASET_UNIT_PRICE', undefined]);
      assert.match(r.message, /no price per row/);
    }
    const card = s.door.datasetCard(SELLER, 'guide');
    assert.deepEqual([card.kind, card.wholePrice, card.pricing, card.edition.number], ['file', { currency: 'VRSCTEST', amount: '5' }, undefined, 1]);
    assert.deepEqual([card.fileName, card.mediaType, card.bytes], ['Apple guide.pdf', 'application/pdf', 7]);
    assert.doesNotMatch(JSON.stringify(card), /encrypt|seal/i);
    assert.doesNotMatch(card.note, /quote=1|returns the rows/, 'nothing about rows that it has not');
    assert.doesNotMatch(s.door.datasetCard(SELLER, 'orchard-2026').note, /per-row price/);
  } finally {
    h.done();
  }
});

test('which rows fit is decided by the SDK\'s shared rules, at the door and in a contract query alike', async () => {
  const char = (code) => String.fromCodePoint(code);
  const greek = (...codes) => codes.map(char).join('');
  // The word "road", in capitals and in small letters that end on the other sigma. The sign for kelvin looks like a K.
  const ROAD = greek(0x39f, 0x394, 0x39f, 0x3a3);
  const road = greek(0x3bf, 0x3b4, 0x3bf, 0x3c3);
  const rows = [{ id: 1, variety: ROAD }, { id: 2, variety: `5 ${char(0x212a)}` }, { id: 3, variety: 'Kelvin' }, { id: 4, variety: 7 }, { id: 5, color: 'purple' }];
  const h = harness([LABOUR, DATA_ENTRY], { datasets: [BY_CONTRACT], files: { 'orchard.json': rows } });
  try {
    assert.equal((await h.run()).ok, true);
    const s = await sellerAt(h.dir);
    for (const [where, q, ids] of [
      [[{ field: 'variety', op: 'contains', value: road }], undefined, [1]],
      [[{ field: 'variety', op: 'contains', value: 'k' }], undefined, [3]],
      [[], 'k', [3]],
      [[], 'purple', [5]],
    ]) {
      assert.equal((await s.quote('orchard-2026', where, q)).matchCount, ids.length, JSON.stringify([where, q]));
      assert.deepEqual(idsOf(await s.ask('orchard-2026', where, q)), ids, JSON.stringify([where, q]));
    }
  } finally {
    h.done();
  }
});

// ── editions, fix round 1 ───────────────────────────────────────────────────

const editionsIn = (dir, id = 'orchard-2026') => { try { return fs.readdirSync(path.join(dir, 'datasets', 'editions', id)).sort(); } catch { return []; } };
const keyFile = (dir) => path.join(dir, 'datasets', 'row-salt.key');
const at = (iso) => () => new Date(iso);
const writeApples = (dir, n) => fs.writeFileSync(path.join(dir, 'data', 'orchard.json'), JSON.stringify({ items: apples(n) }));
/** Everything in a folder, with its content, so that "nothing changed" is one comparison. */
const snapshotOf = (dir) => fs.readdirSync(dir, { recursive: true }).sort().map((name) => {
  const st = fs.lstatSync(path.join(dir, name));
  return [name, st.ino, st.isFile() ? sha256(fs.readFileSync(path.join(dir, name))) : '', st.isSymbolicLink() ? fs.readlinkSync(path.join(dir, name)) : ''];
});

test('each edition that was on sale stays for two days, also when the answer about its broadcast was lost', async () => {
  const h = harness([LABOUR, DATA_ENTRY], { datasets: [ORCHARD] });
  const broadcast = h.client.broadcast;
  const publish = (n, iso, { answerIsLost = false } = {}) => {
    writeApples(h.dir, 10 + n);
    declare(h.dir, [{ ...ORCHARD, edition: n }]);
    h.client.broadcast = async (hex) => { const r = await broadcast(hex); if (answerIsLost) throw new Error('socket hang up'); return r; };
    return h.run({ now: at(iso) });
  };
  try {
    assert.equal((await publish(1, '2026-12-16T12:00:00Z')).ok, true);
    h.confirm();
    assert.match((await publish(2, '2026-12-17T12:00:00Z', { answerIsLost: true })).message, /socket hang up/);
    h.confirm();
    const s = await sellerAt(h.dir);
    assert.equal((await s.quote('orchard-2026')).matchCount, 4, 'the door sells edition 2, of 12 apples');
    assert.equal((await publish(3, '2026-12-17T18:00:00Z')).ok, true);
    h.confirm();
    assert.deepEqual(editionsIn(h.dir), ['1', '2', '3']);
    assert.equal((await h.run({ now: at('2026-12-19T17:59:00Z') })).unchanged, true);
    assert.deepEqual(editionsIn(h.dir), ['2', '3']);
    await h.run({ now: at('2026-12-19T18:00:00Z') });
    assert.deepEqual(editionsIn(h.dir), ['3']);

    // The answer is lost again, and the same publish is run once more: the two days count from when 3 went off sale.
    await publish(4, '2026-12-20T12:00:00Z', { answerIsLost: true });
    h.confirm();
    assert.equal((await publish(4, '2026-12-22T11:59:00Z')).unchanged, true);
    assert.deepEqual(editionsIn(h.dir), ['3', '4']);
    await publish(4, '2026-12-22T12:00:00Z');
    assert.deepEqual(editionsIn(h.dir), ['4']);

    // Three in one afternoon: each keeps its own two days.
    for (const [n, hour] of [[5, 13], [6, 14], [7, 15]]) {
      assert.equal((await publish(n, `2026-12-22T${hour}:00:00Z`)).ok, true);
      h.confirm();
    }
    assert.deepEqual(editionsIn(h.dir), ['4', '5', '6', '7']);
    for (const [iso, left] of [['2026-12-24T13:00:00Z', ['5', '6', '7']], ['2026-12-24T14:59:00Z', ['6', '7']], ['2026-12-24T15:00:00Z', ['7']]]) {
      assert.equal((await publish(7, iso)).unchanged, true);
      assert.deepEqual(editionsIn(h.dir), left, iso);
    }
  } finally {
    h.done();
  }
});

test('a publish that was killed before its catalog was in place: the edition on sale until the next one still stays', async () => {
  const h = harness([LABOUR, DATA_ENTRY], { datasets: [ORCHARD] });
  try {
    assert.equal((await h.run({ now: at('2026-12-16T12:00:00Z') })).ok, true);
    h.confirm();
    const catalog = fs.readFileSync(catalogPathFor(h.dir));
    writeApples(h.dir, 13);
    declare(h.dir, [{ ...ORCHARD, edition: 2 }]);
    assert.equal((await h.run({ now: at('2026-12-17T12:00:00Z') })).ok, true);
    fs.writeFileSync(catalogPathFor(h.dir), catalog);
    assert.equal((await h.run({ now: at('2026-12-20T12:00:00Z') })).ok, true);
    assert.deepEqual(editionsIn(h.dir), ['1', '2']);
  } finally {
    h.done();
  }
});

// ── what an open sale, and one that may come back, still needs ─────────────

test('an update that never arrived: what the chain went on selling stays for two days from the one that does', async () => {
  for (const isAnother of [false, true]) {
    const h = harness([LABOUR, DATA_ENTRY], { datasets: [ORCHARD] });
    const numbers = () => fs.readdirSync(path.join(h.dir, 'datasets', 'editions', 'orchard-2026')).sort();
    const publish = async (n, iso, over = {}) => {
      writeApples(h.dir, 10 + n);
      declare(h.dir, [{ ...ORCHARD, edition: n, ...over }]);
      const r = await h.run({ now: () => new Date(iso) });
      assert.equal(r.ok, true, r.message);
      return r;
    };
    const priceThen = (iso) => recordsBefore(h.dir, 'orchard-2026', { now: () => new Date(iso) }).map((r) => r.edition.number).sort();
    try {
      await publish(1, '2026-12-16T12:00:00Z');
      h.confirm();
      await publish(2, '2026-12-17T12:00:00Z'); // it is sent, and no block ever has it
      const last = isAnother ? 3 : 2;
      assert.equal((await publish(last, '2026-12-19T12:00:00Z')).unchanged, false);
      const expected = isAnother ? ['1', '2', '3'] : ['1', '2'];
      assert.deepEqual(numbers(), expected, 'the chain sold edition 1 until a moment ago');
      assert.deepEqual(priceThen('2026-12-20T11:00:00Z'), isAnother ? [1, 2] : [1], 'and what a buyer signed then still counts');
      h.confirm();
      assert.equal((await publish(last, '2026-12-21T11:00:00Z')).unchanged, true);
      assert.deepEqual(numbers(), expected);
      await publish(last, '2026-12-21T12:00:00Z');
      assert.deepEqual(numbers(), [String(last)]);
      // When the last update did arrive, nothing that is over counts again.
      await publish(last, '2026-12-22T12:00:00Z', { price: { currency: 'VRSCTEST', amount: '0.0005' } });
      assert.deepEqual(priceThen('2026-12-22T12:00:01Z'), [last]);
      h.confirm();
      await publish(last + 1, '2026-12-25T12:00:00Z');
      assert.deepEqual(priceThen('2026-12-25T12:00:01Z'), [last]);
      assert.deepEqual(numbers(), [String(last), String(last + 1)]);
    } finally {
      h.done();
    }
  }
});

test('an update that never arrived doesn\'t bring back an edition that was over when it was sent', async () => {
  const h = harness([LABOUR, DATA_ENTRY], { datasets: [ORCHARD] });
  const publish = async (edition, iso) => {
    writeApples(h.dir, 10 + edition);
    declare(h.dir, [{ ...ORCHARD, edition }]);
    const r = await h.run({ now: at(iso) });
    assert.equal(r.ok, true, r.message);
  };
  try {
    await publish(1, '2026-12-16T12:00:00Z');
    h.confirm();
    await publish(2, '2026-12-17T12:00:00Z');
    h.confirm();
    await publish(3, '2026-12-18T18:00:00Z'); // no block ever has it
    await publish(4, '2026-12-18T20:00:00Z');
    h.confirm();
    assert.deepEqual(editionsIn(h.dir), ['1', '2', '3', '4']);
    await publish(4, '2026-12-19T12:00:00Z');
    assert.deepEqual(editionsIn(h.dir), ['2', '3', '4'], '1 went 48 hours ago');
    await publish(4, '2026-12-20T20:00:00Z');
    assert.deepEqual(editionsIn(h.dir), ['4']);
  } finally {
    h.done();
  }
});

test('an update that never arrived doesn\'t bring back a price that was over when it was sent', async () => {
  const h = harness([LABOUR, DATA_ENTRY], { datasets: [ORCHARD] });
  const publish = async (amount, iso) => {
    declare(h.dir, [{ ...ORCHARD, price: { currency: 'VRSCTEST', amount } }]);
    const r = await h.run({ now: at(iso) });
    assert.equal(r.ok, true, r.message);
  };
  const before = (iso) => recordsBefore(h.dir, 'orchard-2026', { now: at(iso) }).map((r) => r.pricing.amount);
  try {
    await publish('0.0001', '2026-12-16T12:00:00Z');
    h.confirm();
    await publish('0.0002', '2026-12-17T12:00:00Z');
    h.confirm();
    await publish('0.0003', '2026-12-18T18:00:00Z'); // no block ever has it
    await publish('0.0004', '2026-12-18T20:00:00Z');
    assert.deepEqual(before('2026-12-18T20:00:01Z'), ['0.0003', '0.0002'], '0.0001 went 32 hours ago');
    assert.deepEqual(before('2026-12-18T11:00:00Z').sort(), ['0.0001', '0.0002', '0.0003'], 'and an order from then is still known');
  } finally {
    h.done();
  }
});

test('an order that waited while the dispatcher was off is answered with what was on sale when the buyer hired', async (t) => {
  const HOUR = 3600 * 1000;
  const start = Date.now();
  const ago = (hours) => () => new Date(start - hours * HOUR);
  const priced = (amount, edition = 1) => ({ ...ORCHARD, edition, price: { currency: 'VRSCTEST', amount } });
  // What is on sale first, what comes 24.5 hours ago, and what comes while the order waits.
  for (const [what, datasets, ended] of [
    ['another edition', [priced('0.0001', 1), priced('0.0001', 2), priced('0.0001', 3)], 'edition_gone'],
    ['another price', [priced('0.0001'), priced('0.0002'), priced('0.0003')], 'terms_invalid'],
  ]) {
    const world = await createWorld(fs.mkdtempSync(path.join(os.tmpdir(), 'publish-order-')));
    const h = harness([LABOUR, DATA_ENTRY], { datasets: [ORCHARD] });
    t.after(async () => { await world.close(); fs.rmSync(path.dirname(world.agentDir), { recursive: true, force: true }); h.done(); });
    const publish = async (dataset, hours) => {
      writeApples(h.dir, 10 + dataset.edition);
      declare(h.dir, [dataset]);
      const r = await h.run({ now: ago(hours) });
      assert.equal(r.ok, true, r.message);
      h.confirm();
    };
    const order = (hours) => hire({ ...world, agentDir: h.dir }, { dataset: 'orchard-2026', change: (view) => { view.timestamps.created = ago(hours)().toISOString(); } });
    await publish(datasets[0], 30);
    const [inTime, late, unknown] = [await order(1), await order(0.2), await order(90)];
    unknown.view.timestamps = {};
    await publish(datasets[1], 24.5);
    const ahead = await order(-90); // by Junction41's clock
    await publish(datasets[2], 0);
    const seller = createSaleSeller({ ...world.options(), agentDir: () => h.dir, bus: {}, log: () => {} });
    for (const job of [inTime, late, unknown, ahead]) seller.offer(world.agent, job.view);
    await seller.idle();
    assert.equal(inTime.view.sale.stage, 'sealed', `${what}: ${inTime.view.sale.declineReason} ${inTime.view.sale.declineNote}`);
    assert.equal((await openSale(inTime)).manifest.edition, 1);
    assert.equal(ahead.view.sale.stage, 'sealed', `${what}: ${ahead.view.sale.declineReason}`);
    for (const job of [late, unknown]) assert.equal(job.view.sale.declineReason, ended, `${what}: 24 hours are over when the buyer hires, or it isn't known when that was`);
  }
});

test('two more editions are published while a sale of the first one waits: the buyer gets the first one', async (t) => {
  const world = await createWorld(fs.mkdtempSync(path.join(os.tmpdir(), 'publish-sale-')));
  const h = harness([LABOUR, DATA_ENTRY], { datasets: [ORCHARD] });
  t.after(async () => { await world.close(); fs.rmSync(path.dirname(world.agentDir), { recursive: true, force: true }); h.done(); });
  const publish = async (n, later) => {
    writeApples(h.dir, 10 + n);
    declare(h.dir, [{ ...ORCHARD, edition: n }]);
    const r = await h.run({ now: () => new Date(Date.now() + later) });
    assert.equal(r.ok, true, r.message);
    h.confirm();
  };
  await publish(1, 0);
  const job = await hire({ ...world, agentDir: h.dir }, { dataset: 'orchard-2026' });
  let wake = null;
  const seller = createSaleSeller({
    ...world.options(), agentDir: () => h.dir, bus: { emitEvent: () => {} }, log: () => {},
    sleep: () => new Promise((resolve) => { wake = resolve; }),
  });
  world.chain.down = true; // whether the key is the buyer's can't be checked now
  seller.offer(world.agent, job.view);
  await seller.idle();
  await publish(2, 60_000);
  await publish(3, 25 * 3600 * 1000);
  assert.deepEqual(fs.readdirSync(path.join(h.dir, 'datasets', 'editions', 'orchard-2026')).sort(), ['1', '2', '3']);
  world.chain.down = false;
  wake();
  await new Promise(setImmediate);
  await seller.idle();
  assert.equal(job.view.sale.stage, 'sealed');
  const { content, manifest } = await openSale(job);
  assert.equal(manifest.edition, 1);
  assert.equal(Buffer.from(content).toString().trim().split('\n').length, 11);
});

test('an edition goes with its last sale: not while one is open, not for 8 days after it, and then', async () => {
  const h = harness([LABOUR, DATA_ENTRY], { datasets: [ORCHARD] });
  const DAY = 24 * 3600 * 1000;
  const numbers = () => fs.readdirSync(path.join(h.dir, 'datasets', 'editions', 'orchard-2026')).map(Number).sort();
  const publish = async (n, at) => {
    writeApples(h.dir, 10 + n);
    declare(h.dir, [{ ...ORCHARD, edition: n }]);
    const r = await h.run({ now: () => new Date(at) });
    assert.equal(r.ok, true, r.message);
    h.confirm();
  };
  const sales = path.join(h.dir, 'datasets', 'sales');
  const note = (edition, step, at) => {
    const jobId = crypto.randomUUID();
    fs.mkdirSync(sales, { recursive: true });
    fs.writeFileSync(path.join(sales, `${jobId}.json`), JSON.stringify({ v: 1, jobId, agentId: 'a', step, at: new Date(at).toISOString(), dataset: 'orchard-2026', edition }));
    return path.join(sales, `${jobId}.json`);
  };
  const from = Date.parse('2026-12-01T12:00:00Z');
  try {
    await publish(1, from);
    const open = note(1, 'checked', from);
    await publish(2, from + DAY);
    note(2, 'posted', from + 2 * DAY);
    await publish(3, from + 4 * DAY);
    await publish(4, from + 9 * DAY);
    assert.deepEqual(numbers(), [1, 2, 3, 4], '1 has an open sale, 2 was sold 7 days ago, and 3 went off sale just now');
    fs.rmSync(open);
    await publish(5, from + 11 * DAY);
    assert.deepEqual(numbers(), [4, 5], '9 days after the last sale of 2');

    // What the sales need can't be read: everything stays.
    const damaged = note(4, 'posted', from + 11 * DAY);
    fs.writeFileSync(damaged, '{"v":1');
    fs.utimesSync(damaged, new Date(from + 11 * DAY), new Date(from + 11 * DAY));
    await publish(6, from + 13 * DAY);
    assert.deepEqual(numbers(), [4, 5, 6]);
    assert.equal(fs.existsSync(keyFile(h.dir)), true);
  } finally {
    h.done();
  }
});

test('a number stays taken when the dataset was listed and taken off, and both answers were lost', async () => {
  const h = harness([LABOUR, DATA_ENTRY], { datasets: [PEARS] });
  const broadcast = h.client.broadcast;
  try {
    assert.equal((await h.run()).ok, true);
    h.confirm();
    h.client.broadcast = async (hex) => { await broadcast(hex); throw new Error('socket hang up'); };
    for (const datasets of [[ORCHARD, PEARS], [PEARS]]) {
      declare(h.dir, datasets);
      assert.match((await h.run()).message, /socket hang up/);
      h.confirm();
    }
    writeApples(h.dir, 13);
    declare(h.dir, [ORCHARD, PEARS]);
    assert.equal((await h.run()).code, 'DATASET_EDITION_CHANGED_FILE');
  } finally {
    h.done();
  }
});

test('the last copy of a dataset that was taken off is deleted after two days, and the dataset can come back', async () => {
  const h = harness([LABOUR, DATA_ENTRY]);
  try {
    assert.equal((await h.run({ now: at('2026-12-16T12:00:00Z') })).ok, true);
    h.confirm();
    declare(h.dir, [PEARS]);
    assert.equal((await h.run({ now: at('2026-12-20T12:00:00Z') })).ok, true);
    h.confirm();
    await h.run({ now: at('2026-12-22T11:59:00Z') });
    assert.deepEqual(editionsIn(h.dir), ['1']);
    await h.run({ now: at('2026-12-22T12:00:00Z') });
    assert.deepEqual(editionsIn(h.dir), []);
    assert.deepEqual(editionsIn(h.dir, 'pears'), ['1']);
    declare(h.dir, [ORCHARD, PEARS]);
    const back = await h.run({ now: at('2026-12-23T12:00:00Z') });
    assert.equal(back.ok, true, back.message);
    assert.equal(recordsOf(h.dir)[0].edition.date, '2026-12-16');
    // It is on sale again until the next publish, so its day counts from that one.
    h.confirm();
    writeApples(h.dir, 13);
    declare(h.dir, [{ ...ORCHARD, edition: 2 }, PEARS]);
    assert.equal((await h.run({ now: at('2026-12-25T12:00:00Z') })).ok, true);
    assert.deepEqual(editionsIn(h.dir), ['1', '2']);
  } finally {
    h.done();
  }
});

test('a dataset that is taken off and comes back with the next number within the day: the edition from before keeps its time', async () => {
  const h = harness([LABOUR, DATA_ENTRY]);
  const publish = async (iso, ...datasets) => { declare(h.dir, datasets); const r = await h.run({ now: at(iso) }); assert.equal(r.ok, true, r.message); h.confirm(); };
  try {
    await publish('2026-12-16T12:00:00Z', ORCHARD, PEARS);
    await publish('2026-12-20T12:00:00Z', PEARS);
    writeApples(h.dir, 13);
    const next = [{ ...ORCHARD, edition: 2 }, PEARS];
    await publish('2026-12-20T13:00:00Z', ...next);
    assert.deepEqual(editionsIn(h.dir), ['1', '2']);
    await publish('2026-12-22T11:59:00Z', ...next);
    assert.deepEqual(editionsIn(h.dir), ['1', '2']);
    await publish('2026-12-22T12:00:00Z', ...next);
    assert.deepEqual(editionsIn(h.dir), ['2']);
  } finally {
    h.done();
  }
});

test('a broken editions.json or catalog.json: for 48 hours after it was put aside nothing is deleted, also when the publish that did it was killed', async (t) => {
  for (const name of ['editions.json', 'catalog.json']) {
    for (const isKilled of [false, true]) {
      const label = `${name}${isKilled ? ', killed' : ''}`;
      const h = harness([LABOUR, DATA_ENTRY], { datasets: [ORCHARD] });
      const publish = async (n, iso) => {
        writeApples(h.dir, 10 + n);
        declare(h.dir, [{ ...ORCHARD, edition: n }]);
        const r = await h.run({ now: at(iso) });
        assert.equal(r.ok, true, `${label}: ${r.message}`);
        h.confirm();
      };
      try {
        await publish(1, '2026-12-16T12:00:00Z');
        await publish(2, '2026-12-17T13:00:00Z'); // edition 1 can be ordered, and looked at, until the 19th at 13:00
        const file = path.join(h.dir, 'datasets', name);
        BREAK[name === 'editions.json' ? 'NOT_JSON' : 'EISDIR'](file);
        if (isKilled) {
          // After the broken file was put aside, and before the new ones were there.
          const { renameSync } = fs;
          t.mock.method(fs, 'renameSync', (from, to) => { renameSync(from, to); if (to.includes('.unreadable-')) throw new Error('killed'); });
          writeApples(h.dir, 13);
          declare(h.dir, [{ ...ORCHARD, edition: 3 }]);
          const aside = `${file}.unreadable-2026-12-17T15-00-00-000Z`;
          assert.equal((await h.run({ now: at('2026-12-17T15:00:00Z') })).ok, false, label);
          t.mock.restoreAll();
          if (fs.existsSync(file)) fs.renameSync(file, aside);
          assert.ok(fs.existsSync(aside), label);
        }
        await publish(3, '2026-12-17T15:00:00Z');
        await publish(4, '2026-12-17T16:00:00Z');
        assert.deepEqual(editionsIn(h.dir), ['1', '2', '3', '4'], label);
        await publish(5, '2026-12-19T14:59:00Z');
        assert.deepEqual(editionsIn(h.dir), ['1', '2', '3', '4', '5'], label);
        await publish(5, '2026-12-19T15:00:00Z');
        assert.deepEqual(editionsIn(h.dir), ['3', '4', '5'], `${label}: what went off sale since is known`);
      } finally {
        t.mock.restoreAll();
        h.done();
      }
    }
  }
});

test('what a killed publish left is deleted after a day, and a broken file that was put aside after a month', async () => {
  const h = harness([LABOUR, DATA_ENTRY], { datasets: [ORCHARD] });
  const now = Date.parse('2026-12-20T12:00:00Z');
  const DAY = 24 * 3600 * 1000;
  const folder = path.join(h.dir, 'datasets');
  const put = (name, days) => { fs.writeFileSync(path.join(folder, name), 'x'); fs.utimesSync(path.join(folder, name), new Date(now - days * DAY), new Date(now - days * DAY)); return name; };
  const aside = (name, days) => put(`${name}.unreadable-${new Date(now - days * DAY).toISOString().replace(/[:.]/g, '-')}`, 400);
  try {
    assert.equal((await h.run({ now: () => new Date(now - 40 * DAY) })).ok, true);
    h.confirm();
    const stay = [
      put('catalog.json.12.0a1b2c3d.tmp', 0.9), aside('editions.json', 29), aside('catalog.json', 3),
      // Nobody but the seller knows what these are.
      put('catalog.json.old', 400), put('notes.tmp', 400), put('catalog.json.tmp', 400), put('row-salt.key.old-2026-01-01', 400), put('my.json.12.0a1b2c3d.tmp', 400), put('editions.json.unreadable-x', 400),
    ];
    fs.mkdirSync(path.join(folder, 'catalog.json.unreadable-2026-01-01T00-00-00-000Z')); // no file was there: somebody's own
    stay.push('catalog.json.unreadable-2026-01-01T00-00-00-000Z');
    const go = [put('catalog.json.12.0a1b2c3e.tmp', 1.1), put('editions.json.7.00000000.tmp', 30), put('published.json.99999.ffffffff.tmp', 2), aside('editions.json', 31), aside('catalog.json', 300)];
    const before = fs.readdirSync(folder);
    assert.equal((await h.run({ now: () => new Date(now) })).unchanged, true);
    assert.deepEqual(before.filter((name) => !fs.existsSync(path.join(folder, name))).sort(), go.sort());
    for (const name of stay) assert.ok(fs.existsSync(path.join(folder, name)), name);
  } finally {
    h.done();
  }
});

test('a lost row-salt.key: nothing is copied, no key is made and no link touched; the way back and the way on are named', async () => {
  const h = harness([LABOUR, DATA_ENTRY], { datasets: [ORCHARD, GUIDE], files: { 'orchard.json': apples(12) } });
  fs.writeFileSync(path.join(h.dir, 'data', 'guide.pdf'), 'a guide');
  const key = keyFile(h.dir);
  const refused = async (code, how) => {
    const before = snapshotOf(path.join(h.dir, 'datasets'));
    h.calls.length = 0;
    for (const r of [await h.run(), await buildLocalCatalog({ agentDir: h.dir, forPublish: true })]) {
      assert.deepEqual([r.ok, r.code], [false, code], how);
      assert.ok(r.message.includes(key), how);
      assert.match(r.message, new RegExp(`backup.*higher "edition".*j41-dispatcher datasets publish ${path.basename(h.dir)} --new-row-key --yes.*sales .* will fail`), how);
      assert.doesNotMatch(r.message, /\.\./, how);
    }
    assert.deepEqual(h.calls, [], how);
    assert.deepEqual(snapshotOf(path.join(h.dir, 'datasets')), before, how);
  };
  try {
    assert.equal((await h.run()).ok, true);
    h.confirm();
    const bytes = fs.readFileSync(key);
    const damaged = async () => { fs.writeFileSync(key, 'short'); await refused('DATASET_ROW_KEY_DAMAGED', 'too short'); fs.rmSync(key); };
    await damaged();
    await refused('DATASET_ROW_KEY_MISSING', 'gone');
    fs.symlinkSync(path.join(h.dir, 'not-mounted', 'row-salt.key'), key);
    await refused('DATASET_ROW_KEY_MISSING', 'a link to nothing');
    fs.rmSync(key);
    // A raised number alone doesn't replace it.
    writeApples(h.dir, 13);
    declare(h.dir, [{ ...ORCHARD, edition: 2 }, GUIDE]);
    await refused('DATASET_ROW_KEY_MISSING', 'another edition');
    // Nor is it forgotten when the rows are taken off: sales of them may still be open.
    fs.writeFileSync(key, bytes);
    declare(h.dir, [GUIDE]);
    assert.equal((await h.run()).ok, true);
    h.confirm();
    fs.rmSync(key);
    await refused('DATASET_ROW_KEY_MISSING', 'only a file is listed now');
    fs.writeFileSync(key, bytes);
    assert.equal((await h.run()).unchanged, true);
    assert.ok(fs.readFileSync(key).equals(bytes));
  } finally {
    h.done();
  }
});

test('a seller who published no rows yet gets a key without being asked', async () => {
  const h = harness([LABOUR], { datasets: [GUIDE], files: {} });
  fs.writeFileSync(path.join(h.dir, 'data', 'guide.pdf'), 'a guide');
  try {
    assert.equal((await h.run()).ok, true);
    h.confirm();
    fs.rmSync(keyFile(h.dir));
    assert.equal((await h.run()).ok, true);
    assert.equal(fs.readFileSync(keyFile(h.dir)).length, 32);
  } finally {
    h.done();
  }
});

test('--new-row-key: only for a key that is gone or damaged, and only when every published rows dataset has a higher number', async () => {
  const h = harness([LABOUR, DATA_ENTRY]);
  const key = keyFile(h.dir);
  const keys = () => fs.readdirSync(path.dirname(key)).filter((name) => name.startsWith('row-salt')).sort();
  try {
    assert.equal((await h.run()).ok, true);
    h.confirm();
    const first = fs.readFileSync(key);
    const roots = recordsOf(h.dir).map((d) => d.edition.rowsRoot);
    const present = await h.run({ newRowKey: true });
    assert.equal(present.code, 'DATASET_ROW_KEY_PRESENT');
    assert.match(present.message, /row-salt\.key.*without --new-row-key/);
    assert.ok(fs.readFileSync(key).equals(first));

    fs.writeFileSync(key, 'short');
    writeApples(h.dir, 13);
    declare(h.dir, [{ ...ORCHARD, edition: 2 }, PEARS]);
    h.calls.length = 0;
    const tooSoon = await h.run({ newRowKey: true });
    assert.equal(tooSoon.code, 'DATASET_ROW_KEY');
    assert.match(tooSoon.message, /"pears".*"edition": 2/);
    assert.doesNotMatch(tooSoon.message, /"orchard-2026"/);
    assert.deepEqual([fs.readFileSync(key, 'utf8'), keys().length, h.calls], ['short', 1, []], 'no key is made');

    declare(h.dir, [{ ...ORCHARD, edition: 2 }, { ...PEARS, edition: 2 }]);
    const before = snapshotOf(path.join(h.dir, 'datasets'));
    const preview = await buildLocalCatalog({ agentDir: h.dir, forPublish: true, newRowKey: true });
    assert.equal(preview.ok, true, preview.message);
    assert.deepEqual([preview.hash, preview.newRowKey, preview.datasets.map((d) => [d.id, d.edition])], [undefined, key, [['orchard-2026', 2], ['pears', 2]]]);
    assert.deepEqual(snapshotOf(path.join(h.dir, 'datasets')), before, 'a preview only says what would be done');

    const said = [];
    const r = await h.run({ newRowKey: true, say: (line) => said.push(line) });
    assert.equal(r.ok, true, r.message);
    h.confirm();
    const made = fs.readFileSync(key);
    assert.deepEqual([made.length, fs.statSync(key).mode & 0o777], [32, 0o600]);
    assert.equal(keys().length, 2);
    const kept = keys().find((name) => name !== 'row-salt.key');
    assert.equal(fs.readFileSync(path.join(path.dirname(key), kept), 'utf8'), 'short', 'the damaged one is kept');
    assert.equal(said.length, 1);
    assert.ok(said[0].includes(key) && said[0].includes(kept), said[0]);
    assert.match(said[0], /Save a copy/);
    for (const d of recordsOf(h.dir)) assert.ok(!roots.includes(d.edition.rowsRoot));
    assert.equal((await (await sellerAt(h.dir)).paid('pears')).count, 10);

    // Once it is there it is the key, also after a publish that went wrong further on.
    assert.equal((await h.run({ newRowKey: true })).code, 'DATASET_ROW_KEY_PRESENT');
    assert.equal((await h.run()).unchanged, true);
    assert.ok(fs.readFileSync(key).equals(made));
  } finally {
    h.done();
  }
});

test('--new-row-key names what works for each dataset: a higher number, another id after the last number, or out when its file is gone', async () => {
  const last = 2147483647;
  const FIGS = { ...PEARS, id: 'figs', file: 'data/figs.jsonl' };
  const h = harness([LABOUR, DATA_ENTRY], { datasets: [ORCHARD, { ...PEARS, edition: last }, FIGS, GUIDE], files: { 'orchard.json': apples(12), 'pears.jsonl': apples(3), 'figs.jsonl': apples(3) } });
  fs.writeFileSync(path.join(h.dir, 'data', 'guide.pdf'), 'a guide');
  const attempt = async (...datasets) => {
    declare(h.dir, datasets);
    const [r, preview] = [await h.run({ newRowKey: true }), await buildLocalCatalog({ agentDir: h.dir, forPublish: true, newRowKey: true })];
    assert.deepEqual([preview.ok, preview.code, preview.message], [r.ok, r.code, r.message], 'a preview says the same');
    return r;
  };
  const retired = (d) => ({ ...d, status: 'retired' });
  try {
    const first = await h.run();
    assert.equal(first.ok, true, first.message);
    h.confirm();
    declare(h.dir, [{ ...PEARS, edition: last, fields: [] }]);
    const listed = datasetsListLines(await runDatasetsList({ client: h.client, agentDir: h.dir }), { agentId: 'golden' }).join('\n');
    assert.match(listed, /its fields changed since edition 2147483647 was published. To sell the new content, publish it under another id/);
    h.calls.length = 0;
    fs.rmSync(keyFile(h.dir));
    for (const name of ['figs.jsonl', 'guide.pdf']) fs.rmSync(path.join(h.dir, 'data', name));
    const all = await attempt(ORCHARD, { ...PEARS, edition: last }, retired(FIGS), retired(GUIDE));
    assert.equal(all.code, 'DATASET_ROW_KEY');
    assert.match(all.message, /"orchard-2026" to "edition": 2, or take it out; publish "pears" under another id.*2147483647 is the highest.*; take "figs" out.*its file is gone/);
    assert.doesNotMatch(all.message, /guide|2147483648/, 'a file needs no key, and no number is beyond the last');
    // Whatever number the one without a file has, only one thing works, and then the rest goes through.
    for (const edition of [1, 2]) {
      const gone = await attempt({ ...ORCHARD, edition: 2 }, retired({ ...FIGS, edition }), retired(GUIDE));
      assert.equal(gone.code, 'DATASET_ROW_KEY');
      assert.match(gone.message, /take "figs" out/);
      assert.doesNotMatch(gone.message, /"edition"|Put the file back|orchard/);
    }
    assert.deepEqual([h.calls, fs.existsSync(keyFile(h.dir))], [[], false]);
    declare(h.dir, [{ ...ORCHARD, edition: 2 }, retired(GUIDE), { ...PEARS, id: 'pears-2' }]);
    const r = await h.run({ newRowKey: true });
    assert.equal(r.ok, true, r.message);
  } finally {
    h.done();
  }
});

test('--new-row-key and a dataset on sale whose file is only not there now: it is to be put back, not taken out', async () => {
  const h = harness([LABOUR, DATA_ENTRY]);
  const attempt = async (...datasets) => {
    declare(h.dir, datasets);
    const r = await h.run({ newRowKey: true });
    assert.equal(r.code, 'DATASET_ROW_KEY');
    return r.message;
  };
  const last = { ...PEARS, edition: 2147483647 };
  try {
    declare(h.dir, [ORCHARD, last]);
    const first = await h.run();
    assert.equal(first.ok, true, first.message);
    h.confirm();
    fs.rmSync(keyFile(h.dir));
    for (const name of ['orchard.json', 'pears.jsonl']) fs.rmSync(path.join(h.dir, 'data', name));
    const message = await attempt(ORCHARD, last);
    assert.match(message, /put the file of "orchard-2026" back and set "edition": 2, or take it out;/);
    assert.match(message, /put the file of "pears" back and publish "pears" under another id, .* or take it out\. Nothing was published\.$/);
    assert.match(await attempt({ ...ORCHARD, status: 'retired' }), /take "orchard-2026" out, because its file is gone/);
    assert.match(await attempt({ ...ORCHARD, edition: 2 }), /: put the file of "orchard-2026" back, or take it out\. Nothing/, 'its number is high enough');
    // As the answer says.
    writeApples(h.dir, 12);
    declare(h.dir, [{ ...ORCHARD, edition: 2 }]);
    const done = await h.run({ newRowKey: true });
    assert.equal(done.ok, true, done.message);
  } finally {
    h.done();
  }
});

test('--new-row-key puts a link to nothing aside, and what it points to stays as it is', async () => {
  const h = harness([LABOUR, DATA_ENTRY], { datasets: [ORCHARD] });
  const key = keyFile(h.dir);
  try {
    assert.equal((await h.run()).ok, true);
    h.confirm();
    fs.rmSync(key);
    const target = path.join(h.dir, 'usb-stick.key');
    fs.symlinkSync(target, key);
    declare(h.dir, [{ ...ORCHARD, edition: 2 }]);
    assert.equal((await h.run({ newRowKey: true })).ok, true);
    assert.equal(fs.lstatSync(key).isFile(), true);
    assert.equal(fs.existsSync(target), false);
    const kept = fs.readdirSync(path.dirname(key)).filter((name) => /^row-salt\.key\../.test(name));
    assert.deepEqual(kept.map((name) => fs.readlinkSync(path.join(path.dirname(key), name))), [target]);
  } finally {
    h.done();
  }
});

test('a key that is there but cannot be read is never replaced: it may be good', async () => {
  const h = harness([LABOUR, DATA_ENTRY], { datasets: [ORCHARD] });
  const key = keyFile(h.dir);
  try {
    fs.mkdirSync(key, { recursive: true });
    for (const newRowKey of [false, true]) {
      const r = await h.run({ newRowKey });
      assert.equal(r.code, 'DATASET_ROW_KEY_UNREADABLE');
      assert.ok(r.message.includes(key));
      assert.doesNotMatch(r.message, /\.\.|--new-row-key/);
    }
    assert.deepEqual(fs.readdirSync(path.dirname(key)).filter((name) => name.startsWith('row-salt')), ['row-salt.key']);
  } finally {
    h.done();
  }
});

test('datasets publish --new-row-key as it is typed: without --yes it says what would be done and changes nothing, with it the key is made', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'datasets-home-'));
  const dir = path.join(home, '.j41', 'dispatcher', 'agents', 'orchard-1');
  // The real command; only Junction41 is a stand-in, and it has no answer.
  const stub = path.join(home, 'stub.js');
  fs.writeFileSync(stub, `
    const Module = require('node:module');
    const load = Module._load;
    const J41Agent = class { async authenticate() {} stop() {} client = { getIdentityRaw: async () => { throw new Error('Junction41 is away'); } }; };
    Module._load = function stubbed(name, ...rest) {
      const real = load.call(this, name, ...rest);
      return name === '@junction41/sovagent-sdk/dist/index.js' ? { ...real, J41Agent } : real;
    };
  `);
  const { NODE_ENV: _testEnv, ...env } = process.env;
  const run = (...args) => {
    const r = spawnSync(process.execPath, ['-r', stub, path.join(__dirname, '..', 'src', 'cli.js'), 'datasets', 'publish', 'orchard-1', ...args], { env: { ...env, HOME: home, J41_API_URL: 'http://127.0.0.1:9' }, encoding: 'utf8', timeout: 45000 });
    return { status: r.status, text: `${r.stdout}${r.stderr}` };
  };
  try {
    const made = agentDirWith([ORCHARD], { files: { 'orchard.json': apples(12) } });
    fs.cpSync(made, dir, { recursive: true });
    fs.rmSync(made, { recursive: true });
    const first = run();
    assert.equal(first.status, 0, first.text);
    assert.match(first.text, /catalog sha256 [0-9a-f]{64}/);
    const present = run('--new-row-key');
    assert.equal(present.status, 1);
    assert.match(present.text, /DATASET_ROW_KEY_PRESENT/);
    fs.writeFileSync(keyFile(dir), 'short');
    const before = snapshotOf(path.join(dir, 'datasets'));
    const preview = run('--new-row-key');
    assert.equal(preview.status, 0, preview.text);
    assert.match(preview.text, /orchard-2026 .*edition 1/);
    assert.match(preview.text, /would make a new .*row-salt\.key/);
    assert.doesNotMatch(preview.text, /undefined|null/);
    assert.deepEqual(snapshotOf(path.join(dir, 'datasets')), before);

    const key = testKey();
    fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({ wif: key.wif, address: key.address, identity: 'orchard.agentplatform@', iAddress: SELLER, kind: 'data' }), { mode: 0o600 });
    const sent = run('--new-row-key', '--yes');
    assert.equal(sent.status, 1);
    assert.match(sent.text, /Made a new .*row-salt\.key\. Save a copy of it beside keys\.json\. What was there is kept as row-salt\.key\.old-/);
    assert.match(sent.text, /was not published: Junction41 is away/);
    assert.equal(fs.readFileSync(keyFile(dir)).length, 32);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a retired dataset whose file is gone is published from its copy; one on sale is refused, with the two ways on', async () => {
  const h = harness([LABOUR, DATA_ENTRY]);
  const orchard = path.join(h.dir, 'data', 'orchard.json');
  const attempt = async (...datasets) => {
    declare(h.dir, datasets);
    const said = [];
    const r = await h.run({ say: (line) => said.push(line) });
    if (r.ok) h.confirm();
    return { ...r, said };
  };
  const note = async () => datasetsListLines(await runDatasetsList({ client: h.client, agentDir: h.dir }), { agentId: 'golden' }).join('\n');
  try {
    // Never published: there is no copy to fall back on.
    const content = fs.readFileSync(orchard);
    fs.rmSync(orchard);
    const first = await attempt({ ...ORCHARD, status: 'retired' }, PEARS);
    assert.equal(first.code, 'DATASET_FILE_MISSING');
    assert.match(first.message, /"orchard-2026".*Put the file back, or take the dataset out of agent-config\.json/);
    fs.writeFileSync(orchard, content);
    assert.equal((await attempt(ORCHARD, PEARS)).ok, true);
    const was = recordsOf(h.dir)[0].edition;

    fs.rmSync(orchard);
    for (const edition of [1, 2]) {
      const active = await attempt({ ...ORCHARD, edition }, PEARS);
      assert.equal(active.code, 'DATASET_FILE_MISSING');
      assert.match(active.message, /"orchard-2026".*orchard\.json.*Put the file back, or .*"status": "retired".*"edition": 1\b/);
    }
    const raised = await attempt({ ...ORCHARD, edition: 2, status: 'retired' }, PEARS);
    assert.deepEqual([raised.code, raised.said], ['DATASET_FILE_MISSING', []]);
    assert.match(raised.message, /"edition": 1\b/);
    const copy = snapshotOf(path.join(h.dir, 'datasets', 'editions'));
    const retired = await attempt({ ...ORCHARD, status: 'retired' }, PEARS);
    assert.equal(retired.ok, true, retired.message);
    assert.deepEqual(snapshotOf(path.join(h.dir, 'datasets', 'editions')), copy, 'the copy stays as it is');
    assert.equal(retired.said.length, 1);
    assert.match(retired.said[0], /"orchard-2026".*copy of edition 1/);
    assert.deepEqual([recordsOf(h.dir)[0].status, recordsOf(h.dir)[0].edition, recordsOf(h.dir)[0].rows], ['retired', was, 12]);
    const listed = await note();
    assert.doesNotMatch(listed, /orchard-2026: /);
    assert.match(listed, /Catalog of these files/);
    assert.equal((await attempt({ ...ORCHARD, status: 'retired', fields: [] }, PEARS)).code, 'DATASET_EDITION_CHANGED_FILE');

    // Another dataset's next edition is not held up by it.
    fs.writeFileSync(path.join(h.dir, 'data', 'pears.jsonl'), jsonl(apples(31)));
    assert.equal((await attempt({ ...ORCHARD, status: 'retired' }, { ...PEARS, edition: 2 })).ok, true);

    // A copy that isn't whole is not published, also when only its content says so.
    const rows = path.join(h.dir, 'datasets', 'editions', 'orchard-2026', '1', 'rows.jsonl');
    const good = fs.readFileSync(rows);
    for (const bad of [Buffer.from(good).fill('x', 5, 6), good.subarray(1)]) {
      fs.writeFileSync(rows, bad);
      const r = await attempt({ ...ORCHARD, status: 'retired' }, { ...PEARS, edition: 2 });
      assert.equal(r.code, 'DATASET_FILE_MISSING');
      assert.match(r.message, /Put the file back, or take the dataset out of agent-config\.json/);
    }
    assert.match(await note(), /orchard-2026: its file .* does not exist/);
  } finally {
    h.done();
  }
});

test('a lock that a stopped publish left can be found: its file is named, with whose it is and when to delete it', async () => {
  const h = harness([LABOUR, DATA_ENTRY]);
  const lock = path.join(h.dir, 'datasets', '.publish.lock');
  try {
    // After a restart of the computer the number in it belongs to another program, here this one.
    fs.mkdirSync(path.dirname(lock), { recursive: true });
    fs.writeFileSync(lock, `${process.pid}:${Date.now() - 86400000}:abcd`);
    const r = await h.run({ lockTimeoutMs: 100 });
    assert.equal(r.code, 'DATASETS_PUBLISH_BUSY');
    assert.ok(r.message.includes(lock));
    assert.match(r.message, new RegExp(`process ${process.pid}\\b.*no other datasets publish.*delete`, 'i'));
    fs.rmSync(lock);
    assert.equal((await h.run()).ok, true);
  } finally {
    h.done();
  }
});

test('a preview waits for a publish that runs, and many previews at once all come out', async () => {
  const h = harness([LABOUR, DATA_ENTRY]);
  try {
    let release;
    const gate = new Promise((r) => { release = r; });
    const getIdentityRaw = h.client.getIdentityRaw;
    let reading;
    const reads = new Promise((r) => { reading = r; });
    h.client.getIdentityRaw = async () => { reading(); await gate; return getIdentityRaw(); };
    const publishing = h.run();
    await reads;
    const early = await buildLocalCatalog({ agentDir: h.dir, lockTimeoutMs: 100 });
    assert.equal(early.code, 'DATASETS_PUBLISH_BUSY');
    const waiting = buildLocalCatalog({ agentDir: h.dir, lockTimeoutMs: 30000 });
    release();
    const published = await publishing;
    assert.equal(published.ok, true, published.message);
    assert.equal((await waiting).hash, published.hash);
    fs.rmSync(path.join(h.dir, 'datasets', 'editions'), { recursive: true });
    const many = await Promise.all(Array.from({ length: 6 }, () => buildLocalCatalog({ agentDir: h.dir, lockTimeoutMs: 30000 })));
    assert.deepEqual(many.map((r) => r.hash || r.message), Array(6).fill(published.hash));
  } finally {
    h.done();
  }
});

/** No space for a file whose path has this in it. */
function fullDiskFor(t, name) {
  const write = fs.writeFileSync;
  return t.mock.method(fs, 'writeFileSync', (file, ...rest) => {
    if (typeof file === 'string' && file.includes(name)) { write(file, ''); throw Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' }); }
    return write(file, ...rest);
  });
}

test('a full disk after the update was sent: the txid is said, what could not be written, and what repairs it', async (t) => {
  const h = harness([LABOUR, DATA_ENTRY]);
  const record = path.join(h.dir, 'datasets', 'published.json');
  try {
    const full = fullDiskFor(t, 'published.json');
    const r = await h.run();
    const txid = '01'.repeat(32);
    assert.deepEqual([r.ok, r.txid], [false, txid]);
    assert.notEqual(r.code, 'ENOSPC');
    assert.ok(r.message.includes(txid) && r.message.includes(record), r.message);
    assert.match(r.message, /was sent.*no space left.*again/);
    assert.doesNotMatch(r.message, /not published|nothing was/i);
    assert.equal(h.calls.at(-1), `refresh:${SELLER}`, 'Junction41 is told all the same');
    h.confirm();
    const again = await h.run();
    assert.equal(again.ok, false);
    assert.doesNotMatch(again.message, /was sent/);
    assert.match(again.message, /the chain names this catalog.*no space left/i);
    full.mock.restore();
    assert.equal((await h.run()).unchanged, true);
    assert.equal(JSON.parse(fs.readFileSync(record, 'utf8')).hash, r.hash);
    assert.deepEqual(fs.readdirSync(path.dirname(record)).filter((name) => name.endsWith('.tmp')), []);
  } finally {
    h.done();
  }
});

test('a full disk before anything is sent: nothing is published, and the catalog and the numbers are as before', async (t) => {
  const h = harness([LABOUR, DATA_ENTRY]);
  const records = () => snapshotOf(path.join(h.dir, 'datasets')).filter(([name]) => !name.startsWith('editions/')).map(([name, , hash]) => [name, hash]);
  try {
    assert.equal((await h.run()).ok, true);
    h.confirm();
    for (const name of ['catalog.json', 'editions.json']) {
      writeApples(h.dir, 13);
      declare(h.dir, [{ ...ORCHARD, edition: 2 }, PEARS]);
      assert.equal((await buildLocalCatalog({ agentDir: h.dir })).ok, true);
      const before = records();
      const full = fullDiskFor(t, name);
      h.calls.length = 0;
      const r = await h.run();
      full.mock.restore();
      assert.equal(r.ok, false);
      assert.match(r.message, /no space left.*Nothing was published/, name);
      assert.deepEqual(h.calls, [], name);
      assert.deepEqual(records(), before, name);
      // The number is still free for another file.
      writeApples(h.dir, 14);
      assert.equal((await buildLocalCatalog({ agentDir: h.dir })).ok, true, name);
    }
  } finally {
    h.done();
  }
});

// ── Junction41's word before anything goes on chain ─────────────────────────

const FAULTS = [
  { code: 'EDITION_LOWERED', datasetId: 'orchard-2026', edition: 1, useEdition: 6, message: 'dataset orchard-2026 has edition 1, edition 5 was published before; use edition 6' },
  { code: 'EDITION_CHANGED', datasetId: 'pears', edition: 1, useEdition: 2, message: 'dataset pears edition 1 was published before with different rowsRoot; use edition 2' },
];

test('a catalog that Junction41 would refuse: every dataset is named with its number, nothing is sent and no number is used up', async () => {
  const h = harness([LABOUR, DATA_ENTRY]);
  const warned = [];
  const run = () => h.run({ warn: (line) => warned.push(line) });
  const own = () => ['catalog.json', 'editions.json', 'published.json'].map((name) => { try { return fs.readFileSync(path.join(h.dir, 'datasets', name), 'utf8'); } catch { return null; } });
  try {
    h.state.check = () => ({ ok: false, refusals: FAULTS });
    const r = await run();
    assert.deepEqual([r.ok, r.code, r.refusals], [false, 'CATALOG_WOULD_BE_REFUSED', FAULTS]);
    assert.match(r.message, /Nothing was sent.*agent-config\.json/s);
    assert.match(r.message, /\n {2}"orchard-2026": set "edition": 6 \(.*edition 5 was published before.*\)\n {2}"pears": set "edition": 2 \(.*different rowsRoot.*\)\n/);
    assert.match(r.message, /newer copy of .*datasets.*row-salt\.key.*editions\.json/);
    assert.deepEqual([h.calls, warned, own()], [[], [], [null, null, null]]);

    // The numbers it named, and the publish goes through. They weren't taken before.
    h.state.check = null;
    declare(h.dir, [{ ...ORCHARD, edition: 6 }, { ...PEARS, edition: 2 }]);
    const done = await run();
    assert.equal(done.ok, true, done.message);
    const asked = h.state.checks.at(-1);
    assert.ok(asked.bytes.equals(fs.readFileSync(catalogPathFor(h.dir))), 'it was asked about the very bytes that are served');
    assert.equal(asked.calls, 0, 'before the identity was read');
    assert.ok(asked.opts.timeoutMs > 0 && asked.opts.timeoutMs <= 30_000);
    h.confirm();

    // A refusal of a later one leaves what is published as it is.
    const before = own();
    writeApples(h.dir, 13);
    declare(h.dir, [{ ...ORCHARD, edition: 7 }, { ...PEARS, edition: 2 }]);
    h.state.check = () => ({ ok: false, refusals: FAULTS });
    h.calls.length = 0;
    assert.equal((await run()).code, 'CATALOG_WOULD_BE_REFUSED');
    assert.deepEqual([own(), h.calls, warned], [before, [], []]);
  } finally {
    h.done();
  }
});

test('refusals that name no dataset or no number are said too, and their text cannot write to the terminal', async () => {
  const ask = async (refusals) => (await askJunction41({ bytes: Buffer.from('{}'), signIn: async () => ({ checkMyDatasetCatalog: async () => ({ ok: false, refusals }) }) })).refused.message;
  const last = await ask([{ code: 'EDITION_CHANGED', datasetId: 'a', edition: 2147483647, message: 'publish it under another dataset id' }]);
  assert.match(last, /\n {2}"a": publish it under another dataset id\n/);
  const other = await ask([{ code: 'BAD_RECORD', message: 'datasets[0] title\u001b[2J' }]);
  assert.match(other, /nothing was published\.\n {2}BAD_RECORD: datasets\[0\] title\?\[2J$/, 'nothing is said of agent-config.json: it need not be there');
  assert.doesNotMatch(other, /row-salt/, 'another folder would not help');
  assert.doesNotMatch(await ask([{ code: 'X', datasetId: 'a\u001b', useEdition: '6\u001b', message: '\u001b' }]), /\u001b/);
  assert.doesNotMatch(await ask([{ code: 'X\u001b', message: '' }]), /\u001b/);
  for (const none of [[], undefined, 'x', [null, 7]]) assert.match(await ask(none), /gave no reason/, JSON.stringify(none));
});

test('a retired dataset without its file can\'t have the number that Junction41 wants: what works is said in its place', async () => {
  const h = harness([LABOUR, DATA_ENTRY]);
  try {
    assert.equal((await h.run()).ok, true);
    h.confirm();
    fs.rmSync(path.join(h.dir, 'data', 'orchard.json'));
    declare(h.dir, [{ ...ORCHARD, status: 'retired' }, { ...PEARS, title: 'New' }]);
    h.state.check = () => ({ ok: false, refusals: FAULTS });
    const r = await h.run();
    assert.equal(r.code, 'CATALOG_WOULD_BE_REFUSED');
    assert.match(r.message, /\n {2}"orchard-2026": take it out, or put its file back and set "edition": 6 \(.*\n {2}"pears": set "edition": 2 \(/);
    h.state.check = () => ({ ok: false, refusals: [{ code: 'EDITION_CHANGED', datasetId: 'orchard-2026', message: 'publish it under another dataset id' }] });
    assert.match((await h.run()).message, /\n {2}"orchard-2026": take it out, or put its file back \(publish it under another dataset id\)\n/);
  } finally {
    h.done();
  }
});

test('an answer of Junction41 fills a screen at most, and can\'t break the publish or turn the text around', async () => {
  const ask = async (refusals) => (await askJunction41({ bytes: Buffer.from('{}'), signIn: async () => ({ checkMyDatasetCatalog: async () => ({ ok: false, refusals }) }) })).refused.message;
  const many = await ask(Array.from({ length: 200_000 }, (_, i) => ({ code: 'X', datasetId: `d${i}`, message: 'no' })));
  assert.ok(many.split('\n').length <= 24, `${many.split('\n').length} lines`);
  assert.match(many, /\n {2}"d19": no\n {2}and 199980 more\n/);
  assert.doesNotMatch(await ask(Array.from({ length: 20 }, (_, i) => ({ code: 'X', datasetId: `d${i}`, message: 'no' }))), /more/);
  for (const mark of ['\u202e', '\u202a', '\u2066', '\u2069', '\u200e', '\u200f', '\u061c']) {
    assert.match(await ask([{ code: 'X', datasetId: `a${mark}`, message: `say${mark}hi` }]), /"a\?": say\?hi/, JSON.stringify(mark));
  }
  for (const odd of [{ toString: 1 }, { toString: null, valueOf: null }, [[{ toString: 1 }]], Object.create(null)]) {
    assert.match(await ask([{ code: odd, message: odd }, { code: 'X', datasetId: 'a', message: odd }]), /"a": /);
  }
});

test('what Junction41 says of the catalog in a list can\'t write to the terminal either', async () => {
  const h = harness([LABOUR, DATA_ENTRY]);
  try {
    h.state.j41 = { state: 'refused\u001b[2J', lastError: `x\n\u202e${'y'.repeat(5000)}`, verifiedHash: '\u001b', count: '\n', nextAttemptAt: '\n\n' };
    const away = async () => { throw new Error('away\n\u001b[2J'); };
    for (const client of [h.client, { ...h.client, getMyDatasetCatalog: away }]) {
      const lines = datasetsListLines(await runDatasetsList({ client, agentDir: h.dir }), { agentId: 'golden' });
      assert.ok(lines.some((line) => /Junction41: (refused|could not be asked)/.test(line)));
      for (const line of lines) {
        assert.doesNotMatch(line, /[\n\u001b\u202e]/);
        assert.ok(line.length < 1000, line.slice(0, 100));
      }
    }
  } finally {
    h.done();
  }
});

test('without an answer the publish goes on as before, and one line says that nobody checked', async () => {
  const h = harness([LABOUR, DATA_ENTRY], { datasets: [ORCHARD] });
  const refuse = (message, over) => () => { throw Object.assign(new Error(message), over); };
  const cases = [
    ['an older Junction41', refuse('Endpoint not found', { statusCode: 404 }), /this Junction41 has no such check yet/],
    ['away', refuse('fetch failed\u001b'), /fetch failed\?/],
    ['too many requests', refuse('Too many requests, please slow down', { statusCode: 429 }), /Too many requests/],
    ['an answer that says nothing', () => ({ status: 'fine' }), /could not be read/],
    ['no answer at all', () => new Promise(() => {}), /no answer within 0\.05 s/],
  ];
  try {
    for (const [i, [label, check, why]] of cases.entries()) {
      writeApples(h.dir, 12 + i);
      declare(h.dir, [{ ...ORCHARD, edition: i + 1 }]);
      h.state.check = check;
      const warned = [];
      h.calls.length = 0;
      const r = await h.run({ warn: (line) => { warned.push(line); assert.deepEqual(h.calls, [], `${label}: said before anything is sent`); }, checkTimeoutMs: 50 });
      assert.equal(r.ok, true, `${label}: ${r.message}`);
      assert.equal(warned.length, 1, label);
      assert.match(warned[0], why, label);
      assert.doesNotMatch(warned[0], /[\n\u001b]/, label);
      h.confirm();
    }
  } finally {
    h.done();
  }
});

test('the preview asks as well, as it is typed: refused, not registered, no answer, accepted', async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'datasets-home-'));
  const dir = path.join(home, '.j41', 'dispatcher', 'agents', 'orchard-1');
  // The real command. Junction41 is a stand-in that answers what is in answer.json; for "never", its sign-in never ends.
  const stub = path.join(home, 'stub.js');
  const answer = path.join(home, 'answer.json');
  fs.writeFileSync(stub, `
    const fs = require('node:fs');
    const Module = require('node:module');
    const load = Module._load;
    const said = () => JSON.parse(fs.readFileSync(${JSON.stringify(answer)}, 'utf8'));
    const J41Agent = class {
      async authenticate() { if (said() === 'never') await new Promise(() => { setInterval(() => {}, 1000); }); }
      stop() {}
      client = { checkMyDatasetCatalog: async (bytes) => ({ ...said(), bytes: bytes.length }), getIdentityRaw: async () => { throw new Error('the chain was asked'); } };
    };
    Module._load = function stubbed(name, ...rest) {
      const real = load.call(this, name, ...rest);
      if (name === './datasets-cli') return { ...real, askJunction41: (o) => real.askJunction41({ timeoutMs: 200, ...o }) };
      return name === '@junction41/sovagent-sdk/dist/index.js' ? { ...real, J41Agent } : real;
    };
  `);
  const { NODE_ENV: _testEnv, ...env } = process.env;
  const run = (say, ...args) => {
    fs.writeFileSync(answer, JSON.stringify(say));
    const r = spawnSync(process.execPath, ['-r', stub, path.join(__dirname, '..', 'src', 'cli.js'), 'datasets', 'publish', 'orchard-1', ...args], { env: { ...env, HOME: home, J41_API_URL: 'http://127.0.0.1:9' }, encoding: 'utf8', timeout: 45000 });
    return { status: r.status, text: `${r.stdout}${r.stderr}` };
  };
  try {
    const made = agentDirWith([ORCHARD], { files: { 'orchard.json': apples(12) } });
    fs.cpSync(made, dir, { recursive: true });
    fs.rmSync(made, { recursive: true });
    const nobody = run({ ok: true });
    assert.equal(nobody.status, 0, nobody.text);
    assert.match(nobody.text, /catalog sha256 [0-9a-f]{64}/);
    assert.match(nobody.text, /could not check.*not registered/);

    const key = testKey();
    fs.writeFileSync(path.join(dir, 'keys.json'), JSON.stringify({ wif: key.wif, address: key.address, identity: 'orchard.agentplatform@', iAddress: SELLER, kind: 'data' }), { mode: 0o600 });
    const fine = run({ ok: true });
    assert.equal(fine.status, 0, fine.text);
    assert.match(fine.text, /Junction41 would accept it/);
    assert.doesNotMatch(fine.text, /could not check/);
    for (const args of [[], ['--yes']]) {
      const refused = run({ ok: false, refusals: FAULTS.slice(0, 1) }, ...args);
      assert.equal(refused.status, 1, refused.text);
      assert.match(refused.text, /CATALOG_WOULD_BE_REFUSED.*"orchard-2026": set "edition": 6/s);
      assert.doesNotMatch(refused.text, /the chain was asked/);
    }
    const never = run('never');
    assert.equal(never.status, 0, never.text);
    assert.match(never.text, /could not check.*no answer within 0\.2 s/);
    // A publish says it as well, and goes on.
    const unread = run({ ok: 'maybe' }, '--yes');
    assert.match(unread.text, /could not check.*could not be read.*the chain was asked/s);

    // Published once, and then retired and its file deleted.
    fs.writeFileSync(catalogPathFor(dir), (await buildLocalCatalog({ agentDir: dir })).bytes);
    declare(dir, [{ ...ORCHARD, status: 'retired' }]);
    fs.rmSync(path.join(dir, 'data', 'orchard.json'));
    for (const args of [[], ['--yes']]) {
      const gone = run({ ok: false, refusals: FAULTS.slice(0, 1) }, ...args);
      assert.match(gone.text, /"orchard-2026": take it out, or put its file back and set "edition": 6/);
    }
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
