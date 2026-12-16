'use strict';
/**
 * Stage 2A Task 7: one door serves every data agent's datasets (design 2026-12-15 §3.5, §3.7).
 *   GET /j41/datasets/<i-address>/catalog.json   the exact published catalog bytes (never re-serialized)
 *   GET /j41/datasets/<i-address>/<datasetId>    the public card; ?quote=1&terms=<base64url canonical v2> a count and a
 *                                                price; Authorization: Bearer the paid rows, 100 a page
 *   GET /j41/datasets/orchard-apples.json        the legacy `default` dataset, answering as before stage 2A
 * Real HTTP on an ephemeral port; the job read is stubbed; nothing touches a network.
 */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { canonicalize } = require('json-canonicalize');
const { startWebhookServer, setOrchardDoor } = require('../src/webhook-server');
const { createOrchardDoor } = require('../src/dataset-door');
const { catalogPathFor } = require('../src/data-setup');
const { buildLocalCatalog } = require('../src/datasets-cli');

const TEMPLATE = path.join(__dirname, '../templates/orchard-apples.json');
const SECRET = 'door-many-secret';
const IA = 'iGo1denSe11erAAAAAAAAAAAAAAAAAAAA';
const IB = 'iBramSe11erBBBBBBBBBBBBBBBBBBBBBB';
const BUYER = 'russethire.agentplatform@';
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

const FIELDS = [
  { name: 'color', type: 'enum', values: ['red', 'green', 'yellow'] },
  { name: 'variety', type: 'string' },
  { name: 'weight_g', type: 'number' },
  { name: 'organic', type: 'boolean' },
];

function apples(n) {
  const colors = ['red', 'green', 'yellow'];
  return Array.from({ length: n }, (_, i) => ({
    id: i, color: colors[i % 3], variety: i % 2 ? `Crisp ${i}` : `Sweet ${i}`, weight_g: 100 + i, organic: i % 4 === 0,
  }));
}

const jsonl = (rows) => `${rows.map((r) => JSON.stringify(r)).join('\n')}\n`;

/**
 * An agent directory as `datasets publish` leaves it: agent-config.json with its `datasets`, the data files, the copies
 * of their editions, and the published catalog at catalogPathFor(agentDir). publish() is the seller's next publish: the
 * new rows or keys of some datasets, each as its next edition.
 */
async function makeAgent(root, name, datasets, { catalogBytes, only } = {}) {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, 'data'), { recursive: true });
  const config = { datasets: [] };
  const write = (file, rows) => fs.writeFileSync(path.join(dir, file), file.endsWith('.jsonl') ? jsonl(rows) : JSON.stringify({ items: rows }));
  for (const d of datasets) {
    const file = path.join('data', d.fileName || `${d.id}.json`);
    write(file, d.rows);
    config.datasets.push({ id: d.id, file, title: `Dataset ${d.id}`, description: `About ${d.id}.`, edition: 1, fields: FIELDS, price: { currency: 'VRSCTEST', amount: d.amount || '0.0001' } });
  }
  async function publish(changes = {}) {
    for (const d of config.datasets.filter((x) => changes[x.id])) {
      const { rows, ...keys } = changes[d.id];
      if (rows) write(d.file, rows);
      Object.assign(d, { edition: d.edition + 1 }, keys);
    }
    fs.writeFileSync(path.join(dir, 'agent-config.json'), JSON.stringify(config));
    const built = await buildLocalCatalog({ agentDir: dir, agentConfig: only ? { datasets: config.datasets.filter((d) => only.includes(d.id)) } : config });
    assert.equal(built.ok, true, built.message);
    fs.mkdirSync(path.dirname(catalogPathFor(dir)), { recursive: true });
    fs.writeFileSync(`${catalogPathFor(dir)}.new`, built.bytes);
    fs.renameSync(`${catalogPathFor(dir)}.new`, catalogPathFor(dir));
    return built.bytes;
  }
  let bytes = await publish();
  if (catalogBytes) {
    bytes = catalogBytes;
    fs.writeFileSync(catalogPathFor(dir), bytes);
  }
  return { dir, bytes, publish };
}

function v2Job(id, { seller, dataset, where = [], q, amount, verified = true, buyer = BUYER, currency = 'VRSCTEST' }) {
  const terms = { v: 2, dataset, where };
  if (q) terms.q = q;
  const canonical = canonicalize(terms);
  return {
    id, sellerVerusId: seller, buyerVerusId: buyer, amount, currency, payment: { verified },
    reviewWindowExpiresAt: new Date(Date.now() + 600_000).toISOString(),
    datasetTerms: { v: 2, termsVersion: 2, datasetId: dataset, where, ...(q ? { q } : {}), canonical, hash: sha256(Buffer.from(canonical, 'utf8')) },
  };
}

function serve(door) {
  setOrchardDoor(door);
  const server = startWebhookServer(0, new Map(), () => {});
  return new Promise((resolve) => {
    const done = () => resolve({ port: server.address().port, close: () => new Promise((r) => server.close(r)) });
    if (server.listening) done(); else server.once('listening', done);
  });
}

function request(port, p, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({
      host: '127.0.0.1', port, path: p, method,
      headers: { ...(data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {}), ...headers },
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(raw.toString('utf8')); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: res.headers, raw, text: raw.toString('utf8'), json });
      });
    });
    req.on('error', reject);
    if (data) req.end(data); else req.end();
  });
}

// The open's Ts must be within five minutes of the door's clock (final fix wave, I-2).
const nowTs = () => Math.floor(Date.now() / 1000);
const OPEN_SIG = (jobId, ts = nowTs()) => `ok:J41-DATA-OPEN|Job:${jobId}|Ts:${ts}|Buyer:${BUYER}:Rbuyer`;
async function open(port, jobId) {
  const ts = nowTs();
  const r = await request(port, '/j41/datasets/open', { method: 'POST', body: { jobId, timestamp: ts, signature: OPEN_SIG(jobId, ts), address: 'Rbuyer', buyer: BUYER } });
  assert.equal(r.status, 200, `open ${jobId}: ${r.text}`);
  return r.json.token;
}

const b64 = (text) => Buffer.from(text, 'utf8').toString('base64url');
const quotePath = (seller, id, terms) => `/j41/datasets/${seller}/${id}?quote=1&terms=${b64(canonicalize(terms))}`;

/** A door over two data agents, A (two datasets: a JSON document and a line-per-object file) and B (one). */
async function fixture(jobs, opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'door-many-'));
  const a = await makeAgent(root, 'agent-a', [
    { id: 'orchard-2026', rows: apples(12), amount: '0.0001' },
    { id: 'pears', rows: apples(250), jsonl: true, fileName: 'pears.jsonl', amount: '0.0002' },
    ...(opts.extraA || []),
  ], opts.catalogA);
  const b = await makeAgent(root, 'agent-b', [{ id: 'orchard-2026', rows: apples(3), amount: '0.0005' }]);
  const getJobCalls = [];
  const keysCalls = [];
  const door = createOrchardDoor({
    docPath: TEMPLATE,
    unitPrice: opts.getUnitPrice ? undefined : '0.0001',
    getUnitPrice: opts.getUnitPrice,
    scanGate: opts.scanGate,
    countCache: opts.countCache,
    maxBytes: opts.maxBytes,
    secret: SECRET,
    verifyMessage: (message, address, signature) => signature === `ok:${message}:${address}`,
    getJob: async (jobId, o) => {
      getJobCalls.push([jobId, o && o.seller]);
      const job = jobs[jobId] || null;
      // sellerAware: as the dispatcher reads it, a job is not found through another seller's data agent.
      if (opts.sellerAware && job && o && o.seller && job.sellerVerusId !== o.seller) return null;
      return job;
    },
    sellers: () => [{ iAddress: IA, agentDir: a.dir }, { iAddress: IB, agentDir: b.dir }],
    identityAddresses: async (id) => {
      keysCalls.push(id);
      const known = opts.buyerKeys || { [BUYER]: ['Rbuyer'] };
      return Object.prototype.hasOwnProperty.call(known, id) ? known[id] : [];
    },
    ...(opts.now ? { now: opts.now } : {}),
  });
  return { root, a, b, door, getJobCalls, keysCalls, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('catalog.json serves the exact published bytes', async () => {
  // A catalog written by another tool: pretty-printed, escaped and unescaped non-ASCII, a trailing newline. Valid, so
  // Junction41 accepts it, and the hash on chain is over THESE bytes: the door must never re-serialize them.
  const text = `{\n  "v": 1,\n  "datasets": [ {"datasetId":"orchard-2026","title":"Pomme \\u00e9t\u00e9 \u{1F34E}","description":"",
    "kind": "rows", "rows": 12, "bytes": 0, "fields": [], "pricing": {"currency":"VRSCTEST","amount":"0.0001"},
    "edition": {"number": 1, "date": "2026-12-16", "sha256": "${'ab'.repeat(32)}", "rowsRoot": "${'cd'.repeat(32)}"}, "status":"active"} ]\n}\n`;
  const catalogBytes = Buffer.from(text, 'utf8');
  assert.equal(require('../src/dataset-catalog').validateCatalog(catalogBytes).ok, true, 'the fixture is a valid catalog');
  const f = await fixture({}, { catalogA: { catalogBytes } });
  const { port, close } = await serve(f.door);
  try {
    const r = await request(port, `/j41/datasets/${IA}/catalog.json`);
    assert.equal(r.status, 200);
    assert.equal(Buffer.compare(r.raw, catalogBytes), 0, 'byte for byte');
    assert.equal(sha256(r.raw), sha256(catalogBytes));
    assert.match(r.headers['content-type'], /^application\/json/);
    assert.equal(r.headers['cache-control'], 'no-store', 'never a stale catalog from a cache after a publish');
    assert.equal(Number(r.headers['content-length']), catalogBytes.length);

    // A publish replaces the file: the next request serves the new bytes (no stale copy in the door).
    const next = await f.a.publish({ 'orchard-2026': { title: 'Renamed' } });
    const r2 = await request(port, `/j41/datasets/${IA}/catalog.json`);
    assert.equal(Buffer.compare(r2.raw, next), 0);

    // B's catalog is B's.
    const rb = await request(port, `/j41/datasets/${IB}/catalog.json`);
    assert.equal(Buffer.compare(rb.raw, f.b.bytes), 0);
  } finally {
    await close();
    f.cleanup();
  }
});

test('quote and paid rows per dataset', async () => {
  const jobs = {
    'job-o': v2Job('job-o', { seller: IA, dataset: 'orchard-2026', where: [{ field: 'color', op: 'eq', value: 'red' }], amount: '0.0004' }),
    'job-p': v2Job('job-p', { seller: IA, dataset: 'pears', where: [], amount: '0.05' }),
  };
  const f = await fixture(jobs);
  const { port, close } = await serve(f.door);
  try {
    // Quotes: each dataset at its own per-row price, never a row.
    const qo = await request(port, quotePath(IA, 'orchard-2026', { v: 2, dataset: 'orchard-2026', where: [{ field: 'color', op: 'eq', value: 'red' }] }));
    assert.equal(qo.status, 200, qo.text);
    assert.deepEqual(qo.json, { quote: true, dataset: 'orchard-2026', unit: 'row', unitPrice: '0.00010000', currency: 'VRSCTEST', matchCount: 4, units: 4, amount: '0.00040000' });
    const qp = await request(port, quotePath(IA, 'pears', { v: 2, dataset: 'pears', where: [] }));
    assert.equal(qp.json.matchCount, 250);
    assert.equal(qp.json.unitPrice, '0.00020000');
    assert.equal(qp.json.amount, '0.05000000');
    assert.equal(qp.json.items, undefined);
    assert.ok(qp.raw.length <= 4096, "Junction41's dataset-result route reads at most 4096 bytes");

    // Paid rows: the bearer from the unchanged open route, rows at the dataset's own path.
    const tokenO = await open(port, 'job-o');
    const ro = await request(port, `/j41/datasets/${IA}/orchard-2026`, { headers: { Authorization: `Bearer ${tokenO}` } });
    assert.equal(ro.status, 200, ro.text);
    assert.equal(ro.json.dataset, 'orchard-2026');
    assert.equal(ro.json.count, 4);
    assert.deepEqual(ro.json.items.map((r) => r.id), [0, 3, 6, 9]);
    assert.equal(ro.json.amount, '0.00040000');
    assert.equal(ro.json.currency, 'VRSCTEST');

    // The line-per-object dataset streams, 100 a page.
    const tokenP = await open(port, 'job-p');
    const p1 = await request(port, `/j41/datasets/${IA}/pears`, { headers: { Authorization: `Bearer ${tokenP}` } });
    assert.equal(p1.json.count, 250);
    assert.equal(p1.json.items.length, 100);
    assert.equal(p1.json.nextOffset, 100);
    const p3 = await request(port, `/j41/datasets/${IA}/pears?offset=200`, { headers: { Authorization: `Bearer ${tokenP}` } });
    assert.equal(p3.json.items.length, 50);
    assert.equal(p3.json.items[0].id, 200);
    assert.equal(p3.json.nextOffset, null);

    // A bearer is good for its own dataset only.
    const cross = await request(port, `/j41/datasets/${IA}/pears`, { headers: { Authorization: `Bearer ${tokenO}` } });
    assert.equal(cross.json.items, undefined);
    assert.equal(cross.text.includes('"Sweet 0"'), false);

    // The public card names the dataset and the --dataset flag, and holds no row.
    const card = await request(port, `/j41/datasets/${IA}/orchard-2026`);
    assert.equal(card.status, 200);
    assert.equal(card.json.dataset, 'orchard-2026');
    assert.equal(card.json.seller, IA);
    assert.match(card.json.hire, /--dataset orchard-2026/);
    assert.equal(card.json.items, undefined);
    assert.equal(card.text.includes('Sweet 0'), false);
    assert.equal((await request(port, `/j41/datasets/${IA}/no-such-set`)).status, 404);
  } finally {
    await close();
    f.cleanup();
  }
});

test("a v2 job's terms filter the paid rows", async () => {
  const where = [{ field: 'color', op: 'in', value: ['red', 'yellow'] }, { field: 'weight_g', op: 'gte', value: 105 }];
  const jobs = {
    'job-f': v2Job('job-f', { seller: IA, dataset: 'orchard-2026', where, q: 'crisp', amount: '0.01' }),
    // The goldens' canonical text and hash, exactly as Junction41 stores them (terms_canonical, terms_hash).
    'job-g': {
      ...v2Job('job-g', { seller: IA, dataset: 'orchard-2026', where: [{ field: 'color', op: 'eq', value: 'red' }], amount: '0.01' }),
    },
  };
  const golden = jobs['job-g'].datasetTerms;
  assert.equal(golden.canonical, '{"dataset":"orchard-2026","v":2,"where":[{"field":"color","op":"eq","value":"red"}]}');
  assert.equal(golden.hash, 'b8d99c07c000ec67ccfcfb1956c2ded2d5150ea026afac3f6fe9b9230c507d28');
  let clock = Date.now();
  const f = await fixture(jobs, { now: () => clock });
  const { port, close } = await serve(f.door);
  try {
    const token = await open(port, 'job-f');
    const r = await request(port, `/j41/datasets/${IA}/orchard-2026`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(r.status, 200, r.text);
    // apples(12): ids with color red|yellow (i%3 != 1), weight >= 105 (i >= 5), variety "Crisp" (odd i).
    assert.deepEqual(r.json.items.map((x) => x.id), [5, 9, 11]);
    for (const row of r.json.items) {
      assert.ok(['red', 'yellow'].includes(row.color) && row.weight_g >= 105 && /crisp/i.test(row.variety));
    }
    // terms= on the rows request must be the job's own terms: another question gets the card, never rows.
    const other = await request(port, `/j41/datasets/${IA}/orchard-2026?terms=${b64(canonicalize({ v: 2, dataset: 'orchard-2026', where: [] }))}`,
      { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(other.json.items, undefined);
    const same = await request(port, `/j41/datasets/${IA}/orchard-2026?terms=${b64(jobs['job-f'].datasetTerms.canonical)}`,
      { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(same.json.count, 3);

    const tokenG = await open(port, 'job-g');
    const g = await request(port, `/j41/datasets/${IA}/orchard-2026`, { headers: { Authorization: `Bearer ${tokenG}` } });
    assert.deepEqual(g.json.items.map((x) => x.id), [0, 3, 6, 9]);

    // Terms whose hash is not the sha256 of their canonical text are not served (fail closed). The job is read
    // again once its kept view (30 s, final fix wave I-1 a) is old.
    jobs['job-f'] = { ...jobs['job-f'], datasetTerms: { ...jobs['job-f'].datasetTerms, hash: 'f'.repeat(64) } };
    clock += 30_000;
    const tampered = await request(port, `/j41/datasets/${IA}/orchard-2026`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(tampered.json.items, undefined);

    // A quote whose terms Junction41 would refuse is refused, with no count.
    const bad = await request(port, quotePath(IA, 'orchard-2026', { v: 2, dataset: 'orchard-2026', where: [{ field: 'variety', op: 'gte', value: 'a' }] }));
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error, 'DATASET_TERMS');
    assert.equal(bad.json.matchCount, undefined);
    const none = await request(port, `/j41/datasets/${IA}/orchard-2026?quote=1`);
    assert.equal(none.status, 400);
    const garbage = await request(port, `/j41/datasets/${IA}/orchard-2026?quote=1&terms=%%%`);
    assert.equal(garbage.status, 400);
    const otherSet = await request(port, quotePath(IA, 'orchard-2026', { v: 2, dataset: 'pears', where: [] }));
    assert.equal(otherSet.status, 400, 'terms naming another dataset');
  } finally {
    await close();
    f.cleanup();
  }
});

test('legacy door: the default dataset answers at orchard-apples.json exactly as before stage 2A', async () => {
  // Captured from the door at 911b448 (before this task) with the same template, price and job.
  const BEFORE = {
    card: '{"hire":"j41-dispatcher hire <buyer> pippinapples.agentplatform@ --amount <quoted price> --color <color> --kind <kind> --taste <taste> --q <text> --pay --yes","note":"A GET without quote=1 returns this card and no rows. quote=1 counts the rows that match --color, --kind, --taste, and --q, and returns that count times the per-row price. It still returns no rows. A question with no rows is not a hire. hire --amount must be that price. The seller accepts, the buyer pays, and data-open returns the rows after the review window is set. Later pages are rows already paid for. complete ends the bearer."}',
    quoteRedSweet: '{"quote":true,"unit":"row","unitPrice":"0.00010000","matchCount":2,"units":2,"amount":"0.00020000"}',
    quoteAll: '{"quote":true,"unit":"row","unitPrice":"0.00010000","matchCount":10,"units":10,"amount":"0.00100000"}',
    quoteQ: '{"quote":true,"unit":"row","unitPrice":"0.00010000","matchCount":1,"units":1,"amount":"0.00010000"}',
    rows: '{"dataset":"orchardapples","count":2,"items":[{"kind":"Red Delicious","color":"red","taste":"sweet"},{"kind":"Fuji","color":"red","taste":"sweet"}],"offset":0,"nextOffset":null,"truncated":false,"unit":"row","unitPrice":"0.00010000","units":2,"amount":"0.00020000"}',
  };
  const jobs = {
    'job-1': {
      id: 'job-1', buyerVerusId: BUYER, amount: '0.0002', payment: { verified: true },
      reviewWindowExpiresAt: new Date(Date.now() + 600_000).toISOString(),
      datasetTerms: { v: 1, color: 'red', taste: 'sweet', canonical: '{"color":"red","taste":"sweet","v":1}', hash: '6c1c0f1cf3f0a8f2c1d3a1f2e0d4c5b6a7980f1e2d3c4b5a69788796a5b4c3d2' },
    },
    // A v2 hire may name `default` with a question only (its declared fields are none): the legacy route serves it.
    'job-d': v2Job('job-d', { seller: IA, dataset: 'default', where: [], q: 'crisp', amount: '0.0001' }),
    // A catalog dataset's job is never served at the legacy path.
    'job-c': v2Job('job-c', { seller: IA, dataset: 'orchard-2026', where: [], amount: '0.01' }),
  };
  const f = await fixture(jobs);
  const { port, close } = await serve(f.door);
  try {
    const LEGACY = '/j41/datasets/orchard-apples.json';
    const card = await request(port, LEGACY);
    assert.equal(card.text, BEFORE.card);
    assert.equal(card.headers['cache-control'], 'private, no-store');
    assert.equal((await request(port, `${LEGACY}?quote=1&color=red&taste=sweet`)).text, BEFORE.quoteRedSweet);
    assert.equal((await request(port, `${LEGACY}?quote=1`)).text, BEFORE.quoteAll);
    assert.equal((await request(port, `${LEGACY}?quote=1&q=crisp`)).text, BEFORE.quoteQ);
    const token = await open(port, 'job-1');
    assert.equal((await request(port, LEGACY, { headers: { Authorization: `Bearer ${token}` } })).text, BEFORE.rows);
    assert.equal((await request(port, LEGACY, { headers: { Authorization: 'Bearer nope' } })).text, BEFORE.card);

    const tokenD = await open(port, 'job-d');
    const d = await request(port, LEGACY, { headers: { Authorization: `Bearer ${tokenD}` } });
    assert.deepEqual(d.json.items.map((r) => r.kind), ['Honeycrisp']);

    const tokenC = await open(port, 'job-c');
    const c = await request(port, LEGACY, { headers: { Authorization: `Bearer ${tokenC}` } });
    assert.equal(c.text, BEFORE.card, 'a catalog job at the legacy path gets the card, no rows');
  } finally {
    await close();
    f.cleanup();
  }
});

test('legacy door: a v2 job naming `default` is served by its question only, at the legacy price; conditions or no filter are refused, never all rows', async () => {
  // Task 8 fix round 1 (investigation). Junction41 accepts v2 terms naming `default` against its entry, whose fields
  // are none (migration 136's legacy entry; `datasets publish` reserves the id), so a question is its only filter.
  const jobs = {
    'job-q': v2Job('job-q', { seller: IA, dataset: 'default', where: [], q: 'tart', amount: '0.0005' }),
    'job-short': v2Job('job-short', { seller: IA, dataset: 'default', where: [], q: 'tart', amount: '0.0001' }),
    'job-where': v2Job('job-where', { seller: IA, dataset: 'default', where: [{ field: 'color', op: 'eq', value: 'red' }], amount: '1' }),
    'job-whole': v2Job('job-whole', { seller: IA, dataset: 'default', where: [], amount: '1' }),
  };
  const f = await fixture(jobs);
  const { port, close } = await serve(f.door);
  try {
    const LEGACY = '/j41/datasets/orchard-apples.json';
    const get = async (jobId) => request(port, LEGACY, { headers: { Authorization: `Bearer ${await open(port, jobId)}` } });

    // Its question filters the rows (the legacy filter: kind, color and taste), at the legacy per-row price.
    const q = await get('job-q');
    assert.equal(q.status, 200, q.text);
    assert.deepEqual(q.json.items.map((r) => r.kind), ['Granny Smith', 'Honeycrisp', 'McIntosh', 'Pink Lady', 'Braeburn']);
    assert.ok(q.json.items.every((r) => /tart/.test(r.taste)));
    assert.deepEqual([q.json.count, q.json.unitPrice, q.json.amount], [5, '0.00010000', '0.00050000']);

    // A payment short of the question's rows gets none.
    const short = await get('job-short');
    assert.equal(short.status, 402, short.text);
    assert.equal(short.json.error, 'PAYMENT_SHORT');
    assert.equal(short.json.items, undefined);

    // Conditions on `default`: it declares no fields at this door, so nothing can apply them. Refused, no rows.
    const where = await get('job-where');
    assert.equal(where.status, 400, where.text);
    assert.equal(where.json.error, 'DATASET_TERMS');
    assert.equal(where.json.items, undefined);

    // Neither a question nor a condition: the legacy dataset is never sold whole (Junction41's rule). Refused, no rows.
    const whole = await get('job-whole');
    assert.equal(whole.status, 400, whole.text);
    assert.equal(whole.json.error, 'DATASET_TERMS_REQUIRED');
    assert.equal(whole.json.items, undefined);

    // A request without a valid bearer is still the card: the refusals answer only the job's own token.
    const stranger = await request(port, LEGACY, { headers: { Authorization: 'Bearer nope' } });
    assert.equal(stranger.status, 200);
    assert.equal(stranger.json.items, undefined);
    assert.equal(stranger.json.error, undefined);
  } finally {
    await close();
    f.cleanup();
  }
});

test('two data agents on one door are told apart by i-address', async () => {
  const jobs = {
    'job-a': v2Job('job-a', { seller: IA, dataset: 'orchard-2026', where: [], amount: '0.0012' }),
    'job-b': v2Job('job-b', { seller: IB, dataset: 'orchard-2026', where: [], amount: '0.0015' }),
  };
  let clock = Date.now();
  const f = await fixture(jobs, { now: () => clock });
  const { port, close } = await serve(f.door);
  try {
    const terms = { v: 2, dataset: 'orchard-2026', where: [] };
    const qa = await request(port, quotePath(IA, 'orchard-2026', terms));
    const qb = await request(port, quotePath(IB, 'orchard-2026', terms));
    assert.deepEqual([qa.json.matchCount, qa.json.unitPrice], [12, '0.00010000'], "A's rows at A's price");
    assert.deepEqual([qb.json.matchCount, qb.json.unitPrice], [3, '0.00050000'], "B's rows at B's price");

    const ta = await open(port, 'job-a');
    const tsB = nowTs();
    const tb = await request(port, '/j41/datasets/open', { method: 'POST', body: { jobId: 'job-b', timestamp: tsB, signature: OPEN_SIG('job-b', tsB), address: 'Rbuyer', buyer: BUYER } });
    // The opens' views are kept 30 s (final fix wave I-1 a); past that, the rows request reads the job again.
    clock += 30_000;
    const ra = await request(port, `/j41/datasets/${IA}/orchard-2026`, { headers: { Authorization: `Bearer ${ta}` } });
    const rb = await request(port, `/j41/datasets/${IB}/orchard-2026`, { headers: { Authorization: `Bearer ${tb.json.token}` } });
    assert.equal(ra.json.count, 12);
    assert.equal(rb.json.count, 3);
    // The rows request asks the job read for the seller named in the path.
    assert.deepEqual(f.getJobCalls.filter(([, s]) => s).map(([j, s]) => `${j}@${s}`), [`job-a@${IA}`, `job-b@${IB}`]);

    // A's job at B's path (same dataset id) is not served: the job's seller is A.
    const crossed = await request(port, `/j41/datasets/${IB}/orchard-2026`, { headers: { Authorization: `Bearer ${ta}` } });
    assert.equal(crossed.json.items, undefined);
    assert.equal(crossed.json.seller, IB, 'the card of B');

    // An i-address no data agent holds, or another spelling of one, is not found.
    const unknown = 'iUnknownSe11erCCCCCCCCCCCCCCCCCCC';
    assert.equal((await request(port, `/j41/datasets/${unknown}/catalog.json`)).status, 404);
    assert.equal((await request(port, `/j41/datasets/${unknown}/orchard-2026`)).status, 404);
    assert.equal((await request(port, `/j41/datasets/${IA.toLowerCase()}/catalog.json`)).status, 404);
    assert.equal((await request(port, `/j41/datasets/${IA}/..%2Fkeys.json`)).status, 404);
    assert.equal((await request(port, `/j41/datasets/${IA}/agent-config.json`)).status, 404);
  } finally {
    await close();
    f.cleanup();
  }
});

test('the door caps hold per dataset: 100 rows a page, the price; a copy is streamed, whatever its size', async () => {
  const big = apples(101);
  const jobs = {
    'job-100': v2Job('job-100', { seller: IA, dataset: 'many', where: [], amount: '0.0101' }),
    'job-big': v2Job('job-big', { seller: IA, dataset: 'big', where: [], amount: '1' }),
    'job-short': v2Job('job-short', { seller: IA, dataset: 'orchard-2026', where: [], amount: '0.0011' }),
    'job-lines': v2Job('job-lines', { seller: IA, dataset: 'pears', where: [{ field: 'color', op: 'eq', value: 'green' }], amount: '0.0168' }),
  };
  const f = await fixture(jobs, {
    maxBytes: 10000,
    extraA: [{ id: 'many', rows: big }, { id: 'big', rows: apples(200) }],
  });
  // The catalog lists every dataset of A (makeAgent built it from the three plus these two).
  const { port, close } = await serve(f.door);
  try {
    const t100 = await open(port, 'job-100');
    const p1 = await request(port, `/j41/datasets/${IA}/many`, { headers: { Authorization: `Bearer ${t100}` } });
    assert.equal(p1.json.items.length, 100);
    assert.equal(p1.json.truncated, true);
    assert.equal(p1.json.count, 101);
    const p2 = await request(port, `/j41/datasets/${IA}/many?offset=100`, { headers: { Authorization: `Bearer ${t100}` } });
    assert.deepEqual(p2.json.items.map((r) => r.id), [100]);
    assert.equal(p2.json.nextOffset, null);

    // The cap on one JSON document is the legacy dataset's: a copy has one row a line, and is read a piece at a time.
    const tBig = await open(port, 'job-big');
    const rBig = await request(port, `/j41/datasets/${IA}/big`, { headers: { Authorization: `Bearer ${tBig}` } });
    assert.deepEqual([rBig.status, rBig.json.count], [200, 200], rBig.text);
    const qBig = await request(port, quotePath(IA, 'big', { v: 2, dataset: 'big', where: [] }));
    assert.deepEqual([qBig.status, qBig.json.matchCount], [200, 200]);

    const tLines = await open(port, 'job-lines');
    const rLines = await request(port, `/j41/datasets/${IA}/pears?offset=50`, { headers: { Authorization: `Bearer ${tLines}` } });
    assert.equal(rLines.status, 200, rLines.text);
    assert.equal(rLines.json.count, 83, 'green rows of 250 (i % 3 == 1)');
    assert.equal(rLines.json.items.length, 33);
    assert.ok(rLines.json.items.every((r) => r.color === 'green'));

    // Paid less than rows x the dataset's price (fix round 1, I2): the first rows the payment covers, in file order.
    const tShort = await open(port, 'job-short');
    const rShort = await request(port, `/j41/datasets/${IA}/orchard-2026`, { headers: { Authorization: `Bearer ${tShort}` } });
    assert.equal(rShort.status, 200, rShort.text);
    assert.deepEqual(rShort.json.items.map((r) => r.id), [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    assert.equal(rShort.json.count, 11);
    assert.equal(rShort.json.amount, '0.00110000');
  } finally {
    await close();
    f.cleanup();
  }
});

test('a dataset the published catalog does not list, or whose copy is gone, serves nothing', async (t) => {
  const jobs = { 'job-x': v2Job('job-x', { seller: IA, dataset: 'pears', where: [], amount: '1' }) };
  const f = await fixture(jobs, { catalogA: { only: ['orchard-2026'] } });
  const { port, close } = await serve(f.door);
  try {
    // pears is in agent-config.json but not in the published catalog: not quoted, not served.
    assert.equal((await request(port, quotePath(IA, 'pears', { v: 2, dataset: 'pears', where: [] }))).status, 404);
    assert.equal((await request(port, `/j41/datasets/${IA}/pears`)).status, 404);
    const token = await open(port, 'job-x');
    const r = await request(port, `/j41/datasets/${IA}/pears`, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(r.json && r.json.items, undefined);

    // orchard-2026 is published but its copy was removed: unavailable, never a guess.
    const log = t.mock.method(console, 'error', () => {});
    fs.rmSync(path.join(f.a.dir, 'datasets', 'editions', 'orchard-2026'), { recursive: true });
    const q = await request(port, quotePath(IA, 'orchard-2026', { v: 2, dataset: 'orchard-2026', where: [] }));
    assert.equal(q.status, 404);
    assert.equal(q.json.error, 'DATASET_UNAVAILABLE');
    assert.match(log.mock.calls[0].arguments[0], /"orchard-2026", edition 1, is missing or damaged/);

    // No catalog published: catalog.json is not found.
    fs.rmSync(catalogPathFor(f.a.dir));
    assert.equal((await request(port, `/j41/datasets/${IA}/catalog.json`)).status, 404);
  } finally {
    await close();
    f.cleanup();
  }
});

// ── fix round 1, I2: the rows a payment bought ──────────────────────────────

const bearer = (t) => ({ headers: { Authorization: `Bearer ${t}` } });

test('paid rows are the first rows the payment covers, in file order, on every page, after the seller publishes more rows', async () => {
  const jobs = {
    // pears: 250 rows (one JSON object per line) at 0.0002 a row. Paid for all 250 at hire.
    'job-all': v2Job('job-all', { seller: IA, dataset: 'pears', where: [], amount: '0.05' }),
    // Paid for 150 of the 250.
    'job-150': v2Job('job-150', { seller: IA, dataset: 'pears', where: [], amount: '0.03' }),
    // orchard-2026 (a JSON document, 0.0001 a row): the red rows, 4 at hire (ids 0, 3, 6, 9).
    'job-red': v2Job('job-red', { seller: IA, dataset: 'orchard-2026', where: [{ field: 'color', op: 'eq', value: 'red' }], amount: '0.0004' }),
  };
  const f = await fixture(jobs);
  const { port, close } = await serve(f.door);
  try {
    const tAll = await open(port, 'job-all');
    const t150 = await open(port, 'job-150');
    const tRed = await open(port, 'job-red');
    // The seller publishes more matching rows after the hire: 30 in the line file, 6 (2 red) in the JSON document.
    await f.a.publish({ pears: { rows: apples(280) }, 'orchard-2026': { rows: apples(18) } });

    // Every page of the 250 paid rows, and nothing past them (never 402 because the dataset grew).
    const ids = [];
    let offset = 0;
    for (let n = 0; n < 5 && offset != null; n += 1) {
      const r = await request(port, `/j41/datasets/${IA}/pears?offset=${offset}`, bearer(tAll));
      assert.equal(r.status, 200, r.text);
      assert.equal(r.json.count, 250);
      assert.equal(r.json.units, 250);
      assert.equal(r.json.amount, '0.05000000');
      ids.push(...r.json.items.map((x) => x.id));
      offset = r.json.nextOffset;
    }
    assert.deepEqual(ids, Array.from({ length: 250 }, (_, i) => i), 'exactly the 250 rows paid for, in file order');
    const past = await request(port, `/j41/datasets/${IA}/pears?offset=250`, bearer(tAll));
    assert.deepEqual(past.json.items, []);

    // 150 paid: 100, then 50, then nothing; the rows are the first 150 that match.
    const a = await request(port, `/j41/datasets/${IA}/pears`, bearer(t150));
    assert.equal(a.status, 200, a.text);
    assert.deepEqual([a.json.count, a.json.items.length, a.json.nextOffset, a.json.truncated], [150, 100, 100, true]);
    const b = await request(port, `/j41/datasets/${IA}/pears?offset=100`, bearer(t150));
    assert.deepEqual(b.json.items.map((x) => x.id), Array.from({ length: 50 }, (_, i) => 100 + i));
    assert.deepEqual([b.json.nextOffset, b.json.truncated], [null, false]);
    assert.equal(b.json.amount, '0.03000000');
    const c = await request(port, `/j41/datasets/${IA}/pears?offset=150`, bearer(t150));
    assert.deepEqual(c.json.items, []);

    // The JSON document: still the 4 red rows paid for, not the 6 there are now.
    const red = await request(port, `/j41/datasets/${IA}/orchard-2026`, bearer(tRed));
    assert.equal(red.status, 200, red.text);
    assert.deepEqual(red.json.items.map((x) => x.id), [0, 3, 6, 9]);
    assert.equal(red.json.count, 4);
  } finally {
    await close();
    f.cleanup();
  }
});

test('paid rows: exact satoshi math, 402 only when the payment covers no row, and the job currency must be the dataset\'s', async () => {
  const red = [{ field: 'color', op: 'eq', value: 'red' }];
  const jobs = {
    // 0.0003 / 0.0001 is 2.9999999999999996 in floating point: three rows, in whole satoshis.
    'job-3': v2Job('job-3', { seller: IA, dataset: 'orchard-2026', where: red, amount: '0.0003' }),
    'job-3n': v2Job('job-3n', { seller: IA, dataset: 'orchard-2026', where: red, amount: 0.0003 }),
    // B's orchard-2026 is 0.0005 a row: 0.0004 buys none.
    'job-0': v2Job('job-0', { seller: IB, dataset: 'orchard-2026', where: [], amount: '0.0004' }),
    'job-usd': v2Job('job-usd', { seller: IA, dataset: 'orchard-2026', where: red, amount: '1', currency: 'USD' }),
    'job-none': v2Job('job-none', { seller: IA, dataset: 'orchard-2026', where: red, amount: '1', currency: null }),
    // As Junction41's canonicalCurrency: VRSC and VRSCTEST are the native coin on either chain; names compare in any case.
    'job-vrsc': v2Job('job-vrsc', { seller: IA, dataset: 'orchard-2026', where: red, amount: '0.0004', currency: 'VRSC' }),
    'job-lower': v2Job('job-lower', { seller: IA, dataset: 'orchard-2026', where: red, amount: '0.0004', currency: 'vrsctest' }),
  };
  const f = await fixture(jobs);
  const { port, close } = await serve(f.door);
  try {
    for (const id of ['job-3', 'job-3n']) {
      const r = await request(port, `/j41/datasets/${IA}/orchard-2026`, bearer(await open(port, id)));
      assert.equal(r.status, 200, r.text);
      assert.deepEqual(r.json.items.map((x) => x.id), [0, 3, 6], id);
      assert.equal(r.json.amount, '0.00030000');
    }

    const zero = await request(port, `/j41/datasets/${IB}/orchard-2026`, bearer(await open(port, 'job-0')));
    assert.equal(zero.status, 402);
    assert.equal(zero.json.error, 'PAYMENT_SHORT');
    assert.equal(zero.json.unitPrice, '0.00050000');
    assert.equal(zero.json.items, undefined);

    for (const id of ['job-usd', 'job-none']) {
      const r = await request(port, `/j41/datasets/${IA}/orchard-2026`, bearer(await open(port, id)));
      assert.equal(r.status, 409, `${id}: ${r.text}`);
      assert.equal(r.json.error, 'DATASET_CURRENCY_MISMATCH');
      assert.equal(r.json.items, undefined);
      assert.equal(r.text.includes('Sweet 0'), false);
    }

    for (const id of ['job-vrsc', 'job-lower']) {
      const r = await request(port, `/j41/datasets/${IA}/orchard-2026`, bearer(await open(port, id)));
      assert.equal(r.status, 200, `${id}: ${r.text}`);
      assert.deepEqual(r.json.items.map((x) => x.id), [0, 3, 6, 9]);
    }
  } finally {
    await close();
    f.cleanup();
  }
});

// ── fix round 1, I1: what quotes may cost the door ──────────────────────────

const {
  createScanGate, SCAN_MAX_IN_FLIGHT, SCAN_QUEUE_MAX, QUOTE_COUNT_CACHE_MAX, QUOTE_MISSES_PER_MINUTE,
} = require('../src/dataset-door');
const { scanRows, SCAN_YIELD_ROWS } = require('../src/dataset-editions');

const termsB64 = (terms) => b64(canonicalize(terms));
// apples(n) weighs 100 + i: weight >= 100 + n matches all but the first n rows.
const weightAtLeast = (dataset, n) => termsB64({ v: 2, dataset, where: [{ field: 'weight_g', op: 'gte', value: 100 + n }] });

test('the limits are the ruling\'s: 2 scans in flight, 32 queued, 1,024 counts kept, 60 scans a minute per client, a yield every 5,000 rows', () => {
  assert.deepEqual([SCAN_MAX_IN_FLIGHT, SCAN_QUEUE_MAX, QUOTE_COUNT_CACHE_MAX, QUOTE_MISSES_PER_MINUTE, SCAN_YIELD_ROWS], [2, 32, 1024, 60, 5000]);
});

test('the scan gate: at most max in flight, then a queue, then null; a release lets the next one in, once', async () => {
  const gate = createScanGate({ max: 2, queue: 1 });
  const r1 = await gate.acquire();
  const r2 = await gate.acquire();
  let third = null;
  const p3 = gate.acquire();
  p3.then((r) => { third = r; });
  assert.equal(gate.acquire(), null, 'the queue is full');
  await new Promise((r) => setImmediate(r));
  assert.equal(third, null, 'still waiting');
  r1();
  r1(); // a second release of the same slot frees nothing more
  await new Promise((r) => setImmediate(r));
  assert.equal(typeof third, 'function');
  const p4 = gate.acquire();
  assert.ok(p4, 'the queue has room again');
  let fourth = null;
  p4.then((r) => { fourth = r; });
  await new Promise((r) => setImmediate(r));
  assert.equal(fourth, null, 'two in flight (r2 and the third): the fourth waits even after r1 was released twice');
  r2();
  await new Promise((r) => setImmediate(r));
  assert.equal(typeof fourth, 'function');
});

test('quotes beyond 2 scanning and 32 waiting are refused busy (503, Retry-After: 5); the rest are answered', async () => {
  const f = await fixture({});
  try {
    const calls = Array.from({ length: 35 }, (_, i) => f.door.quoteDataset(IA, 'pears', weightAtLeast('pears', i), { clientIp: `10.0.0.${i}` }));
    const out = await Promise.all(calls);
    const busy = out.map((r, i) => (r.error === 'DATASET_BUSY' ? i : null)).filter((i) => i !== null);
    assert.deepEqual(busy, [34], 'only the 35th');
    assert.equal(out[34].retryAfter, 5);
    out.slice(0, 34).forEach((r, i) => assert.equal(r.matchCount, 250 - i, `quote ${i}`));
    // The slots were released: a new quote is answered.
    assert.equal((await f.door.quoteDataset(IA, 'pears', weightAtLeast('pears', 100), { clientIp: '10.0.1.1' })).matchCount, 150);
  } finally {
    f.cleanup();
  }
});

test('a client may make 60 quotes a minute that need a scan; a quote already counted costs nothing and is never refused', async () => {
  let clock = 1_000_000;
  const f = await fixture({}, { now: () => clock });
  try {
    const q = (n, ip = 'ip-1') => f.door.quoteDataset(IA, 'orchard-2026', weightAtLeast('orchard-2026', n), { clientIp: ip });
    for (let n = 0; n < 60; n += 1) assert.equal((await q(n)).quote, true, `quote ${n}`);
    const limited = await q(60);
    assert.equal(limited.error, 'DATASET_RATE_LIMITED');
    assert.ok(limited.retryAfter >= 1 && limited.retryAfter <= 60);
    assert.equal(limited.matchCount, undefined);
    // Counted already (the same file, fields and terms): answered from the count, as often as asked.
    for (let i = 0; i < 100; i += 1) assert.equal((await q(i % 60)).matchCount, Math.max(0, 12 - (i % 60)));
    // Another client has its own minute.
    assert.equal((await q(60, 'ip-2')).matchCount, 0);
    // A minute later the client may scan again.
    clock += 60_000;
    assert.equal((await q(61)).quote, true);
  } finally {
    f.cleanup();
  }
});

test('a count is kept per content, published fields and terms: another edition is counted again', async () => {
  const f = await fixture({});
  try {
    const crisp = termsB64({ v: 2, dataset: 'orchard-2026', where: [], q: 'crisp' });
    assert.equal((await f.door.quoteDataset(IA, 'orchard-2026', crisp, { clientIp: 'a' })).matchCount, 6);
    await f.a.publish({ 'orchard-2026': { rows: apples(20) } });
    assert.equal((await f.door.quoteDataset(IA, 'orchard-2026', crisp, { clientIp: 'a' })).matchCount, 10, 'the content changed');
    // Republished without `variety`: q searches declared string and enum fields only, so "crisp" matches nothing.
    const fields = FIELDS.filter((x) => x.name !== 'variety');
    await f.a.publish({ 'orchard-2026': { fields } });
    assert.equal((await f.door.quoteDataset(IA, 'orchard-2026', crisp, { clientIp: 'a' })).matchCount, 0, 'the fields changed');
  } finally {
    f.cleanup();
  }
});

/** How often the event loop turned while fn ran: a scan gives it a turn every 5,000 rows, beside its reads. */
async function turnsDuring(fn) {
  let turns = 0;
  let on = true;
  const turn = () => { if (!on) return; turns += 1; setImmediate(turn); };
  setImmediate(turn);
  try {
    return { out: await fn(), turns };
  } finally {
    on = false;
  }
}

test('a scan yields to the event loop every 5,000 rows (quote and paid rows)', async () => {
  // 12,000 short rows are one read of the file: without a turn of its own, a scan would hold the loop for all of them.
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'door-scan-'));
  const file = path.join(root, 'rows.jsonl');
  fs.writeFileSync(file, '{"n":1}\n'.repeat(12000));
  let visited = 0;
  const atTurn = new Set();
  let on = true;
  const spin = () => { if (!on) return; atTurn.add(visited); setImmediate(spin); };
  setImmediate(spin);
  try {
    await scanRows(file, () => true, () => { visited += 1; });
  } finally {
    on = false;
    fs.rmSync(root, { recursive: true, force: true });
  }
  assert.deepEqual([...atTurn].filter((n) => n > 0 && n < 12000), [5000, 10000]);

  // Through the door: the event loop turns during a quote and during a paid page of a 12,000-row dataset.
  const jobs = { 'job-h': v2Job('job-h', { seller: IA, dataset: 'huge', where: [{ field: 'weight_g', op: 'gte', value: 11000 }], amount: '1' }) };
  const f = await fixture(jobs, { extraA: [{ id: 'huge', rows: apples(12000) }] });
  try {
    const quoted = await turnsDuring(() => f.door.quoteDataset(IA, 'huge', weightAtLeast('huge', 5), { clientIp: 'w' }));
    assert.equal(quoted.out.matchCount, 12000 - 5);
    assert.ok(quoted.turns >= 2, `quote: ${quoted.turns} turns`);
    const { port, close } = await serve(f.door);
    let token;
    try { token = await open(port, 'job-h'); } finally { await close(); }
    const paid = await turnsDuring(() => f.door.rowsForDataset(IA, 'huge', token, new URLSearchParams()));
    assert.equal(paid.out.count, 12000 - (11000 - 100));
    assert.ok(paid.turns >= 2, `paid rows: ${paid.turns} turns`);
  } finally {
    f.cleanup();
  }
});

test('the route answers busy 503 with Retry-After: 5, rate-limited 429 with its Retry-After, and passes the client address', async () => {
  const seen = [];
  const answers = [
    { error: 'DATASET_BUSY', retryAfter: 5, message: 'busy' },
    { error: 'DATASET_RATE_LIMITED', retryAfter: 37, message: 'slow down' },
  ];
  const stub = {
    catalogBytes: () => null,
    datasetCard: () => null,
    rowsForDataset: async () => null,
    quoteDataset: async (...args) => { seen.push(args); return answers.shift(); },
  };
  const { port, close } = await serve(stub);
  try {
    const busy = await request(port, quotePath(IA, 'pears', { v: 2, dataset: 'pears', where: [] }));
    assert.equal(busy.status, 503);
    assert.equal(busy.headers['retry-after'], '5');
    assert.equal(busy.json.error, 'DATASET_BUSY');
    const limited = await request(port, quotePath(IA, 'pears', { v: 2, dataset: 'pears', where: [] }));
    assert.equal(limited.status, 429);
    assert.equal(limited.headers['retry-after'], '37');
    assert.match(String(seen[0][3] && seen[0][3].clientIp), /127\.0\.0\.1/);
  } finally {
    await close();
  }
});

test('POST /j41/datasets/open: a signature from a key that is not the buyer\'s is refused (403), the buyer\'s opens', async () => {
  const jobs = { 'job-o': v2Job('job-o', { seller: IA, dataset: 'orchard-2026', where: [], amount: '0.0012' }) };
  const f = await fixture(jobs);
  const { port, close } = await serve(f.door);
  try {
    const ts = nowTs();
    const forged = await request(port, '/j41/datasets/open', {
      method: 'POST',
      body: { jobId: 'job-o', timestamp: ts, signature: `ok:J41-DATA-OPEN|Job:job-o|Ts:${ts}|Buyer:${BUYER}:Rattacker`, address: 'Rattacker', buyer: BUYER },
    });
    assert.equal(forged.status, 403);
    assert.equal(forged.json.error, 'DATA_OPEN_SIGNER');
    assert.equal(forged.json.token, undefined);
    assert.equal(typeof (await open(port, 'job-o')), 'string');
  } finally {
    await close();
    f.cleanup();
  }
});

// ── Task 7 ruling (extends round 1): paid scans and the legacy quote take the gate; the legacy quote names its seller ──

/** A gate that records each acquire and release, and can be made full. */
function recordingGate() {
  const log = [];
  let full = false;
  return {
    log,
    fill(v = true) { full = v; },
    acquire() {
      if (full) { log.push('refused'); return null; }
      log.push('acquire');
      return Promise.resolve(() => log.push('release'));
    },
  };
}

test('paid scans take the scan gate: a catalog page and a legacy page each hold one slot; a full gate is busy (503, Retry-After: 5)', async () => {
  const LEGACY_V1 = {
    id: 'job-1', buyerVerusId: BUYER, amount: '0.0002', payment: { verified: true },
    reviewWindowExpiresAt: new Date(Date.now() + 600_000).toISOString(),
    datasetTerms: { v: 1, color: 'red', taste: 'sweet', canonical: '{"color":"red","taste":"sweet","v":1}', hash: 'h1' },
  };
  const jobs = { 'job-p': v2Job('job-p', { seller: IA, dataset: 'pears', where: [], amount: '0.05' }), 'job-1': LEGACY_V1 };
  const gate = recordingGate();
  const f = await fixture(jobs, { scanGate: gate });
  const { port, close } = await serve(f.door);
  try {
    const tP = await open(port, 'job-p');
    const t1 = await open(port, 'job-1');
    gate.log.length = 0;
    const page = await request(port, `/j41/datasets/${IA}/pears?offset=100`, bearer(tP));
    assert.equal(page.status, 200, page.text);
    assert.equal(page.json.items.length, 100);
    assert.deepEqual(gate.log, ['acquire', 'release'], 'a catalog page');
    gate.log.length = 0;
    const legacy = await request(port, '/j41/datasets/orchard-apples.json', bearer(t1));
    assert.equal(legacy.json.count, 2, legacy.text);
    assert.deepEqual(gate.log, ['acquire', 'release'], 'a legacy page: count and page in one slot');

    gate.fill();
    for (const [p, t] of [[`/j41/datasets/${IA}/pears`, tP], ['/j41/datasets/orchard-apples.json', t1]]) {
      const busy = await request(port, p, bearer(t));
      assert.equal(busy.status, 503, `${p}: ${busy.text}`);
      assert.equal(busy.headers['retry-after'], '5');
      assert.equal(busy.json.error, 'DATASET_BUSY');
      assert.equal(busy.json.items, undefined);
    }
    const legacyQuote = await request(port, '/j41/datasets/orchard-apples.json?quote=1&color=red');
    assert.equal(legacyQuote.status, 503, legacyQuote.text);
    assert.equal(legacyQuote.headers['retry-after'], '5');
  } finally {
    await close();
    f.cleanup();
  }
});

test('the legacy quote: 60 counts a minute per client, a counted quote is never refused (429 with Retry-After)', async () => {
  let clock = 2_000_000;
  const f = await fixture({}, { now: () => clock });
  try {
    const q = (n, ip = 'ip-1') => f.door.quote({ q: `q${n}` }, { clientIp: ip });
    for (let n = 0; n < 60; n += 1) assert.equal((await q(n)).quote, true, `quote ${n}`);
    const limited = await q(60);
    assert.equal(limited.error, 'DATASET_RATE_LIMITED');
    assert.ok(limited.retryAfter >= 1 && limited.retryAfter <= 60);
    for (let i = 0; i < 70; i += 1) assert.equal((await q(i % 60)).quote, true, 'counted already');
    assert.equal((await q(60, 'ip-2')).quote, true);
    clock += 60_000;
    assert.equal((await q(61)).quote, true);
  } finally {
    f.cleanup();
  }
  // Over HTTP: the route passes the client address, and answers 429 with Retry-After.
  const g = await fixture({});
  const { port, close } = await serve(g.door);
  try {
    for (let n = 0; n < 60; n += 1) assert.equal((await request(port, `/j41/datasets/orchard-apples.json?quote=1&q=x${n}`)).status, 200);
    const limited = await request(port, '/j41/datasets/orchard-apples.json?quote=1&q=x60');
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers['retry-after']) >= 1);
    assert.equal(limited.json.error, 'DATASET_RATE_LIMITED');
  } finally {
    await close();
    g.cleanup();
  }
});

test('the legacy quote honours seller=<i-address>: that agent\'s price; unknown is 404; no param is today\'s answer', async () => {
  const { unitPriceByAgent } = require('../src/dataset-door');
  const agents = [{ iAddress: IA, price: '0.0001' }, { iAddress: IB, price: '0.0005' }];
  const asked = [];
  const getUnitPrice = unitPriceByAgent({ dataAgents: () => agents, listedPrice: async (a) => { asked.push(a.iAddress); return a.price; } });
  const f = await fixture({}, { getUnitPrice });
  const { port, close } = await serve(f.door);
  try {
    const LEGACY = '/j41/datasets/orchard-apples.json?quote=1&color=red&taste=sweet';
    const atB = await request(port, `${LEGACY}&seller=${IB}`);
    assert.equal(atB.status, 200, atB.text);
    assert.equal(atB.text, '{"quote":true,"unit":"row","unitPrice":"0.00050000","matchCount":2,"units":2,"amount":"0.00100000"}');
    const atA = await request(port, `${LEGACY}&seller=${IA}`);
    assert.equal(atA.text, '{"quote":true,"unit":"row","unitPrice":"0.00010000","matchCount":2,"units":2,"amount":"0.00020000"}');
    assert.deepEqual(asked, [IB, IA]);
    // No param: exactly today's answer (the first data agent's price).
    asked.length = 0;
    const today = await request(port, LEGACY);
    assert.equal(today.text, '{"quote":true,"unit":"row","unitPrice":"0.00010000","matchCount":2,"units":2,"amount":"0.00020000"}');
    assert.deepEqual(asked, [IA]);
    // An i-address no data agent here holds, another spelling of one, or an empty param: not found, no count, no price.
    asked.length = 0;
    for (const seller of ['iUnknownSe11erCCCCCCCCCCCCCCCCCCC', IB.toLowerCase(), '']) {
      const r = await request(port, `${LEGACY}&seller=${encodeURIComponent(seller)}`);
      assert.equal(r.status, 404, `${seller}: ${r.text}`);
      assert.equal(r.json.error, 'DATASET_SELLER_UNKNOWN');
      assert.equal(r.json.matchCount, undefined);
    }
    assert.deepEqual(asked, []);
  } finally {
    await close();
    f.cleanup();
  }
});

test('the legacy route passes seller and the client address to the quote, and maps busy and rate-limited', async () => {
  const seen = [];
  const answers = [
    { error: 'DATASET_BUSY', retryAfter: 5, message: 'busy' },
    { error: 'DATASET_RATE_LIMITED', retryAfter: 12, message: 'slow down' },
  ];
  const stub = { quote: async (...args) => { seen.push(args); return answers.shift(); } };
  const { port, close } = await serve(stub);
  try {
    const busy = await request(port, `/j41/datasets/orchard-apples.json?quote=1&q=ripe&seller=${IA}`);
    assert.equal(busy.status, 503);
    assert.equal(busy.headers['retry-after'], '5');
    const limited = await request(port, '/j41/datasets/orchard-apples.json?quote=1&q=ripe');
    assert.equal(limited.status, 429);
    assert.equal(limited.headers['retry-after'], '12');
    assert.equal(seen[0][1].seller, IA);
    assert.match(String(seen[0][1].clientIp), /127\.0\.0\.1/);
    assert.equal(seen[1][1].seller, null, 'no param: no seller');
  } finally {
    await close();
  }
});

// ── final fix wave (I-1): one Junction41 read per job per 30 s, a page reads to its own end, 20,000 rows a hire ──

const { JOB_VIEW_TTL_MS } = require('../src/dataset-door');
const { MAX_DATASET_ROWS_PER_HIRE } = require('../src/dataset-price');

test('I-1(a): a paid job is read from Junction41 once in 30 s, however many opens and pages ask for it', async () => {
  assert.equal(JOB_VIEW_TTL_MS, 30_000);
  let clock = Date.now();
  const jobs = { 'job-p': v2Job('job-p', { seller: IA, dataset: 'pears', where: [], amount: '0.05' }) };
  const f = await fixture(jobs, { now: () => clock });
  const { port, close } = await serve(f.door);
  try {
    const token = await open(port, 'job-p');
    await open(port, 'job-p');
    for (const offset of [0, 100, 200, 0]) {
      const r = await request(port, `/j41/datasets/${IA}/pears?offset=${offset}`, bearer(token));
      assert.equal(r.status, 200, r.text);
    }
    assert.equal(f.getJobCalls.length, 1, 'two opens and four pages: one read');
    clock += JOB_VIEW_TTL_MS - 1;
    assert.equal((await request(port, `/j41/datasets/${IA}/pears`, bearer(token))).status, 200);
    assert.equal(f.getJobCalls.length, 1, 'still inside the 30 s');
    clock += 1;
    assert.equal((await request(port, `/j41/datasets/${IA}/pears`, bearer(token))).status, 200);
    assert.equal(f.getJobCalls.length, 2, 'read again after 30 s');
    // The kept view is still checked: a job whose review window has closed serves nothing, kept or not.
    jobs['job-p'].reviewWindowExpiresAt = new Date(Date.now() - 1).toISOString();
    const closed = await request(port, `/j41/datasets/${IA}/pears`, bearer(token));
    assert.equal(closed.json && closed.json.items, undefined);
    assert.equal(closed.text.includes('"Sweet 0"'), false);
  } finally {
    await close();
    f.cleanup();
  }
});

test('I-1(c): a page after the first reads the rows only to its own end (the paid count is kept, or taken from the quote)', async (t) => {
  const items = apples(12000);
  // No filter, 1 VRSCTEST at 0.0001 a row: 10,000 of the 12,000 rows are bought.
  const jobs = {
    'job-w': v2Job('job-w', { seller: IA, dataset: 'huge', where: [], amount: '1' }),
    'job-q': v2Job('job-q', { seller: IA, dataset: 'huge', where: [{ field: 'weight_g', op: 'gte', value: 100 }], amount: '1' }),
  };
  const f = await fixture(jobs, { extraA: [{ id: 'huge', rows: items }] });
  /** How many rows were read: each is one JSON text. The token, the terms and the copy's record are a few more. */
  const readsDuring = async (fn) => {
    const parse = t.mock.method(JSON, 'parse');
    try {
      const out = await fn();
      return { out, reads: parse.mock.callCount() };
    } finally {
      parse.mock.restore();
    }
  };
  try {
    const { port, close } = await serve(f.door);
    let tw;
    let tq;
    try { tw = await open(port, 'job-w'); tq = await open(port, 'job-q'); } finally { await close(); }
    const first = await readsDuring(() => f.door.rowsForDataset(IA, 'huge', tw, new URLSearchParams()));
    assert.equal(first.out.count, 10000);
    assert.ok(first.reads >= 10000, `the first page counts the paid rows: ${first.reads} reads`);
    const second = await readsDuring(() => f.door.rowsForDataset(IA, 'huge', tw, new URLSearchParams('offset=100')));
    assert.ok(second.reads < 220, `the second page stops at row 200: ${second.reads} reads`);
    assert.deepEqual(second.out.items.map((r) => r.id), Array.from({ length: 100 }, (_, i) => 100 + i));
    assert.deepEqual([second.out.count, second.out.units, second.out.nextOffset, second.out.truncated, second.out.amount, second.out.paidRows],
      [10000, 10000, 200, true, '1.00000000', 10000]);
    const last = await f.door.rowsForDataset(IA, 'huge', tw, new URLSearchParams('offset=9950'));
    assert.deepEqual([last.items.length, last.items[0].id, last.nextOffset, last.truncated], [50, 9950, null, false]);
    const past = await readsDuring(() => f.door.rowsForDataset(IA, 'huge', tw, new URLSearchParams('offset=10000')));
    assert.deepEqual([past.out.items, past.out.offset, past.out.nextOffset, past.out.count], [[], 10000, null, 10000]);
    assert.ok(past.reads < 20, `past the paid rows: no row is read (${past.reads} reads)`);

    // The quote of the same terms counted them: the first page of that job reads to its own end too.
    const quoted = await f.door.quoteDataset(IA, 'huge', weightAtLeast('huge', 0), { clientIp: 'q' });
    assert.equal(quoted.error, undefined, JSON.stringify(quoted));
    assert.equal(quoted.matchCount, 12000);
    const fromQuote = await readsDuring(() => f.door.rowsForDataset(IA, 'huge', tq, new URLSearchParams()));
    assert.ok(fromQuote.reads < 120, `the count comes from the quote: ${fromQuote.reads} reads`);
    assert.deepEqual([fromQuote.out.count, fromQuote.out.items.length, fromQuote.out.nextOffset], [10000, 100, 100]);

    // Another edition is counted again (the kept count is per content).
    await f.a.publish({ huge: { rows: apples(150) } });
    const changed = await f.door.rowsForDataset(IA, 'huge', tw, new URLSearchParams('offset=100'));
    assert.deepEqual([changed.count, changed.items.length, changed.nextOffset], [150, 50, null]);
  } finally {
    f.cleanup();
  }
});

test('I-1(d): the door quotes at most 20,000 rows; more is DATASET_QUOTE_TOO_LARGE with the count (413), never a price', async () => {
  assert.equal(MAX_DATASET_ROWS_PER_HIRE, 20000);
  const f = await fixture({}, { extraA: [{ id: 'vast', rows: apples(20001), jsonl: true, fileName: 'vast.jsonl' }] });
  const { port, close } = await serve(f.door);
  try {
    const all = await request(port, quotePath(IA, 'vast', { v: 2, dataset: 'vast', where: [] }));
    assert.equal(all.status, 413, all.text);
    assert.equal(all.json.error, 'DATASET_QUOTE_TOO_LARGE');
    assert.equal(all.json.matchCount, 20001);
    assert.equal(all.json.maxRows, 20000);
    assert.equal(all.json.amount, undefined);
    assert.match(all.json.message, /20,000/);
    assert.match(all.json.message, /[Nn]arrow the filter/);
    // Exactly 20,000 is quoted.
    const at = await request(port, quotePath(IA, 'vast', { v: 2, dataset: 'vast', where: [{ field: 'weight_g', op: 'gte', value: 101 }] }));
    assert.equal(at.status, 200, at.text);
    assert.deepEqual([at.json.matchCount, at.json.amount], [20000, '2.00000000']);
  } finally {
    await close();
    f.cleanup();
  }
});

// ── final fix wave (I-2): the open route costs an attacker more than it costs the door ──

const { JOB_MISS_TTL_MS, OPEN_PER_MINUTE, OPEN_TS_SKEW_S, DATA_OPEN_BODY_LIMIT } = require('../src/dataset-door');

/** A signed open body for jobId at ts (seconds), by Rbuyer unless another address is named. */
const openBody = (jobId, ts = nowTs(), address = 'Rbuyer') => ({
  jobId, timestamp: ts, signature: `ok:J41-DATA-OPEN|Job:${jobId}|Ts:${ts}|Buyer:${BUYER}:${address}`, address, buyer: BUYER,
});

test('I-2: an open whose Ts is more than five minutes from the door\'s clock is refused before the signature or the job', async () => {
  assert.equal(OPEN_TS_SKEW_S, 300);
  let clock = Date.now();
  const jobs = { 'job-o': v2Job('job-o', { seller: IA, dataset: 'orchard-2026', where: [], amount: '0.0012' }) };
  const f = await fixture(jobs, { now: () => clock });
  const t = Math.floor(clock / 1000);
  try {
    for (const ts of [t - 301, t + 301, 1, 'soon', '', null, t + 0.5]) {
      const r = await f.door.openGrant(openBody('job-o', ts));
      assert.equal(r.error, 'DATA_OPEN_STALE', `Ts ${ts}`);
      assert.equal(r.token, undefined);
    }
    assert.deepEqual(f.getJobCalls, [], 'no job read for a stale open');
    for (const ts of [t - 300, t + 300, t]) assert.equal(typeof (await f.door.openGrant(openBody('job-o', ts))).token, 'string', `Ts ${ts}`);
    // The door's clock moves on: the same signed body is stale five minutes later (a captured body does not replay).
    const body = openBody('job-o', t);
    clock += 301_000;
    assert.equal((await f.door.openGrant(body)).error, 'DATA_OPEN_STALE');
  } finally {
    f.cleanup();
  }
});

test('I-2: a job not found or not paid is kept 60 s per route, so repeated opens for it cost Junction41 nothing', async () => {
  assert.equal(JOB_MISS_TTL_MS, 60_000);
  let clock = Date.now();
  const jobs = { 'job-u': { ...v2Job('job-u', { seller: IA, dataset: 'orchard-2026', where: [], amount: '0.0012' }), payment: { verified: false } } };
  const f = await fixture(jobs, { now: () => clock });
  try {
    // Four each: with the open inside the 60 s, nine, under the buyer's ten a minute (I-2 residual).
    for (let i = 0; i < 4; i += 1) assert.equal((await f.door.openGrant(openBody('job-none'))).error, 'DATA_NOT_PAID');
    for (let i = 0; i < 4; i += 1) assert.equal((await f.door.openGrant(openBody('job-u'))).error, 'DATA_NOT_PAID');
    assert.deepEqual(f.getJobCalls.map(([j]) => j), ['job-none', 'job-u'], 'one read each');
    // Paid now, but inside the 60 s the miss stands; after it the job is read again and opens.
    jobs['job-u'].payment = { verified: true };
    clock += JOB_MISS_TTL_MS - 1;
    assert.equal((await f.door.openGrant(openBody('job-u'))).error, 'DATA_NOT_PAID');
    assert.equal(f.getJobCalls.length, 2);
    clock += 1;
    assert.equal(typeof (await f.door.openGrant(openBody('job-u'))).token, 'string');
    assert.equal(f.getJobCalls.length, 3);
  } finally {
    f.cleanup();
  }
});

test('I-2: POST /j41/datasets/open — 30 a minute per client before any work (429, Retry-After), a capped body (413), the refusal named', async () => {
  assert.equal(OPEN_PER_MINUTE, 30);
  assert.equal(DATA_OPEN_BODY_LIMIT, 4096);
  let clock = Date.now();
  const f = await fixture({}, { now: () => clock });
  const calls = [];
  const door = { ...f.door, openGrant: async (b) => { calls.push(b && b.jobId); return f.door.openGrant(b); } };
  const { port, close } = await serve(door);
  try {
    // From a key that is not the buyer's (I-2 residual: the buyer's own key has ten a minute, the door ten reads).
    for (let i = 0; i < 30; i += 1) {
      const r = await request(port, '/j41/datasets/open', { method: 'POST', body: openBody(`job-${i}`, nowTs(), 'Rother') });
      assert.equal(r.status, 403, `open ${i}: ${r.text}`);
      assert.equal(r.json.error, 'DATA_OPEN_SIGNER');
    }
    const limited = await request(port, '/j41/datasets/open', { method: 'POST', body: openBody('job-x') });
    assert.equal(limited.status, 429, limited.text);
    assert.equal(limited.json.error, 'DATA_OPEN_RATE_LIMITED');
    assert.ok(Number(limited.headers['retry-after']) >= 1 && Number(limited.headers['retry-after']) <= 60);
    assert.equal(calls.length, 30, 'the 31st open did no work');
    assert.equal(f.getJobCalls.length, 0);
    clock += 60_000;
    // A body over the cap is refused unread; a stale Ts is named.
    // readBody answers 413 and drops the connection, so a client may see either.
    const big = await request(port, '/j41/datasets/open', { method: 'POST', body: { ...openBody('job-y'), pad: 'x'.repeat(5000) } })
      .catch((e) => ({ status: e.code }));
    assert.ok([413, 'ECONNRESET', 'EPIPE'].includes(big.status), String(big.status));
    assert.equal(calls.length, 30, 'an oversized body is not opened');
    assert.equal(f.getJobCalls.length, 0);
    // Just under the cap is read.
    const fits = await request(port, '/j41/datasets/open', { method: 'POST', body: { ...openBody('job-w'), pad: 'x'.repeat(3600) } });
    assert.equal(fits.status, 403, fits.text);
    assert.equal(calls.length, 31);
    const stale = await request(port, '/j41/datasets/open', { method: 'POST', body: openBody('job-z', nowTs() - 3600) });
    assert.equal(stale.status, 403);
    assert.equal(stale.json.error, 'DATA_OPEN_STALE');
    assert.match(stale.json.message, /five minutes|clock/);
  } finally {
    await close();
    f.cleanup();
  }
});

test('I-2: a miss is kept per route — a job asked for at another seller\'s path is still served at its own', async () => {
  let clock = Date.now();
  const jobs = { 'job-a': v2Job('job-a', { seller: IA, dataset: 'orchard-2026', where: [], amount: '0.0012' }) };
  const f = await fixture(jobs, { now: () => clock, sellerAware: true });
  try {
    const { token } = await f.door.openGrant(openBody('job-a'));
    assert.equal(typeof token, 'string');
    clock += JOB_VIEW_TTL_MS; // the open's view is old: the routes read again
    assert.equal(await f.door.rowsForDataset(IB, 'orchard-2026', token, new URLSearchParams()), null);
    assert.deepEqual(f.getJobCalls.at(-1), ['job-a', IB]);
    const own = await f.door.rowsForDataset(IA, 'orchard-2026', token, new URLSearchParams());
    assert.equal(own && own.count, 12, JSON.stringify(own));
    assert.deepEqual(f.getJobCalls.at(-1), ['job-a', IA]);
  } finally {
    f.cleanup();
  }
});

// ── final fix wave (M-3): a paid catalog job is served at the unit price and currency it was hired at ──

test('M-3: a paid catalog job is served at its hired unit price and currency, not the catalog\'s price now', async () => {
  const hired = (id, over) => {
    const j = v2Job(id, { seller: IA, dataset: 'pears', where: [], amount: '0.03' });
    j.datasetTerms = { ...j.datasetTerms, catalogHash: 'a'.repeat(64), unitPrice: '0.0002', unitCurrency: 'VRSCTEST', ...over };
    return j;
  };
  const jobs = { 'job-h': hired('job-h'), 'job-old': v2Job('job-old', { seller: IA, dataset: 'pears', where: [], amount: '0.03' }), 'job-bad': hired('job-bad', { unitPrice: 'cheap' }) };
  const f = await fixture(jobs);
  const { port, close } = await serve(f.door);
  try {
    const th = await open(port, 'job-h');
    const told = await open(port, 'job-old');
    const tbad = await open(port, 'job-bad');
    // The seller republishes: pears now 0.0004 a row, priced in another currency.
    await f.a.publish({ pears: { price: { amount: '0.0004', currency: 'tBTC.vETH' } } });
    const r = await request(port, `/j41/datasets/${IA}/pears`, bearer(th));
    assert.equal(r.status, 200, r.text);
    assert.deepEqual([r.json.count, r.json.paidRows, r.json.unitPrice, r.json.currency, r.json.amount], [150, 150, '0.00020000', 'VRSCTEST', '0.03000000']);
    // A job hired before the price was recorded: the catalog's price now (here a currency the job is not in).
    const o = await request(port, `/j41/datasets/${IA}/pears`, bearer(told));
    assert.equal(o.status, 409, o.text);
    assert.equal(o.json.error, 'DATASET_CURRENCY_MISMATCH');
    // An unreadable hired price serves nothing.
    const b = await request(port, `/j41/datasets/${IA}/pears`, bearer(tbad));
    assert.equal(b.json.items, undefined);
    assert.equal(b.json.error, 'DATASET_UNIT_PRICE');
    // Then priced only as a whole: the job hired at a price per row is served at it, the one without has none.
    await f.a.publish({ pears: { price: undefined, whole_price: { amount: '5', currency: 'VRSCTEST' } } });
    assert.equal((await request(port, `/j41/datasets/${IA}/pears`, bearer(th))).json.count, 150);
    const w = await request(port, `/j41/datasets/${IA}/pears`, bearer(told));
    assert.equal(w.json.error, 'DATASET_UNIT_PRICE');
    assert.doesNotMatch(w.text, /undefined/);
    // Then a file: there are no rows any more, whatever was paid.
    await f.a.publish({ pears: { kind: 'file', fields: [], file_name: 'pears.txt', media_type: 'text/plain' } });
    const gone = await request(port, `/j41/datasets/${IA}/pears`, bearer(th));
    assert.deepEqual([gone.status, gone.json.error], [404, 'DATASET_UNAVAILABLE'], gone.text);
  } finally {
    await close();
    f.cleanup();
  }
});

// ── final fix wave (I-2 residual): an open is checked against the CLAIMED buyer's primary addresses before any job is
// read; 10 opens a minute per buyer identity; 10 uncached job reads a minute per data agent, door-wide ──

const { OPEN_PER_BUYER_PER_MINUTE, JOB_READS_PER_MINUTE } = require('../src/dataset-door');
const BUYER2 = 'pippinbuyer.agentplatform@';
const KEYS2 = { [BUYER]: ['Rbuyer'], [BUYER2]: ['Rbuyer2'] };
/** An open of jobId, claiming buyer, signed by address (the test verifier accepts ok:<message>:<address>). */
const openAs = (buyer, address, jobId, ts = nowTs()) => ({
  jobId, timestamp: ts, signature: `ok:J41-DATA-OPEN|Job:${jobId}|Ts:${ts}|Buyer:${buyer}:${address}`, address, buyer,
});

test('I-2 residual: 30 opens a minute with made-up job ids from one self-made key read no job; the buyer still opens', async () => {
  let clock = Date.now();
  const jobs = { 'job-real': v2Job('job-real', { seller: IA, dataset: 'orchard-2026', where: [], amount: '0.0012' }) };
  const f = await fixture(jobs, { now: () => clock });
  const { port, close } = await serve(f.door);
  try {
    // The key signs correctly for itself, but it is no primary address of the identity it claims (a real buyer's, or
    // a made-up one).
    for (let i = 0; i < 30; i += 1) {
      const claimed = i % 2 === 0 ? BUYER : `madeup${i}@`;
      const r = await request(port, '/j41/datasets/open', { method: 'POST', body: openAs(claimed, 'Rselfmade', `job-fake-${i}`) });
      assert.equal(r.status, 403, `open ${i}: ${r.text}`);
      assert.equal(r.json.error, 'DATA_OPEN_SIGNER');
    }
    assert.equal(f.getJobCalls.length, 0, 'no job is read for an open whose key is not the claimed buyer\'s');
    assert.equal(f.keysCalls.filter((id) => id === BUYER).length, 1, 'the claimed buyer\'s keys are read once and kept');
    // Not even for a real paid job.
    clock += 60_000;
    const named = await request(port, '/j41/datasets/open', { method: 'POST', body: openAs(BUYER, 'Rselfmade', 'job-real') });
    assert.equal(named.json.error, 'DATA_OPEN_SIGNER');
    assert.equal(f.getJobCalls.length, 0);
    // The buyer's own open still works: one read, and the rows.
    const ok = await request(port, '/j41/datasets/open', { method: 'POST', body: openAs(BUYER, 'Rbuyer', 'job-real') });
    assert.equal(ok.status, 200, ok.text);
    assert.equal(typeof ok.json.token, 'string');
    assert.deepEqual(f.getJobCalls, [['job-real', undefined]]);
    const rows = await request(port, `/j41/datasets/${IA}/orchard-2026`, bearer(ok.json.token));
    assert.equal(rows.status, 200, rows.text);
    assert.equal(rows.json.count, 12);
  } finally {
    await close();
    f.cleanup();
  }
});

test('I-2 residual: a key of another identity cannot open the buyer\'s job by naming itself (the job\'s buyer is checked too)', async () => {
  const jobs = { 'job-1': v2Job('job-1', { seller: IA, dataset: 'orchard-2026', where: [], amount: '0.0012' }) };
  const f = await fixture(jobs, { buyerKeys: KEYS2 });
  try {
    // BUYER2 signs as itself and names the job's buyer's i-address: the claimed buyer's keys pass, the job's do not.
    const r = await f.door.openGrant({ ...openAs(BUYER2, 'Rbuyer2', 'job-1'), iAddress: BUYER });
    assert.equal(r.error, 'DATA_OPEN_SIGNER');
    assert.equal(r.token, undefined);
  } finally {
    f.cleanup();
  }
});

test('I-2 residual: 10 opens a minute per buyer identity (429, Retry-After); a refused signature spends none of them', async () => {
  assert.equal(OPEN_PER_BUYER_PER_MINUTE, 10);
  let clock = Date.now();
  const jobs = {
    'job-1': v2Job('job-1', { seller: IA, dataset: 'orchard-2026', where: [], amount: '0.0012' }),
    'job-2': v2Job('job-2', { seller: IA, dataset: 'orchard-2026', where: [], amount: '0.0012', buyer: BUYER2 }),
  };
  const f = await fixture(jobs, { now: () => clock, buyerKeys: { ...KEYS2, 'RussetHire.AgentPlatform': ['Rbuyer'] } });
  const { port, close } = await serve(f.door);
  const post = (body) => request(port, '/j41/datasets/open', { method: 'POST', body });
  try {
    // Someone without the buyer's key names the buyer: refused, and the buyer's minute is untouched.
    for (let i = 0; i < 5; i += 1) assert.equal((await f.door.openGrant(openAs(BUYER, 'Rselfmade', 'job-1'))).error, 'DATA_OPEN_SIGNER');
    for (let i = 0; i < 10; i += 1) {
      const r = await post(openAs(BUYER, 'Rbuyer', 'job-1'));
      assert.equal(r.status, 200, `open ${i}: ${r.text}`);
    }
    const limited = await post(openAs(BUYER, 'Rbuyer', 'job-1'));
    assert.equal(limited.status, 429, limited.text);
    assert.equal(limited.json.error, 'DATA_OPEN_RATE_LIMITED');
    assert.match(limited.json.message, /buyer identity/);
    assert.equal(limited.headers['retry-after'], '60');
    // The same identity however it is spelled.
    const spelled = await f.door.openGrant(openAs('RussetHire.AgentPlatform', 'Rbuyer', 'job-1'));
    assert.equal(spelled.error, 'DATA_OPEN_RATE_LIMITED');
    // Another buyer has a minute of their own; the buyer's comes back after it.
    assert.equal((await post(openAs(BUYER2, 'Rbuyer2', 'job-2'))).status, 200);
    clock += 60_000;
    assert.equal((await post(openAs(BUYER, 'Rbuyer', 'job-1'))).status, 200);
  } finally {
    await close();
    f.cleanup();
  }
});

test('I-2 residual: 10 uncached job reads a minute per data agent, door-wide — then 503 with Retry-After; kept answers are free', async () => {
  assert.equal(JOB_READS_PER_MINUTE, 10);
  let clock = Date.now();
  const jobs = {
    'job-1': v2Job('job-1', { seller: IA, dataset: 'orchard-2026', where: [], amount: '0.0012' }),
    'job-2': v2Job('job-2', { seller: IA, dataset: 'orchard-2026', where: [], amount: '0.0012', buyer: BUYER2 }),
  };
  const f = await fixture(jobs, { now: () => clock, buyerKeys: KEYS2 });
  const { port, close } = await serve(f.door);
  const post = (body) => request(port, '/j41/datasets/open', { method: 'POST', body });
  try {
    const token = (await post(openAs(BUYER, 'Rbuyer', 'job-1'))).json.token;
    assert.equal(typeof token, 'string');
    // A burst: the buyer's other nine opens name jobs that do not exist; each costs one read.
    for (let i = 0; i < 9; i += 1) assert.equal((await post(openAs(BUYER, 'Rbuyer', `job-none-${i}`))).json.error, 'DATA_NOT_PAID');
    assert.equal(f.getJobCalls.length, 10);
    // The ten are spent: another buyer's open of their own real job is busy, and reads nothing.
    const busy = await post(openAs(BUYER2, 'Rbuyer2', 'job-2'));
    assert.equal(busy.status, 503, busy.text);
    assert.equal(busy.json.error, 'DATASET_BUSY');
    assert.equal(busy.headers['retry-after'], '60');
    assert.equal(f.getJobCalls.length, 10);
    // Kept answers cost nothing: a kept miss, and the paid job's kept view (its pages are served).
    assert.equal((await post(openAs(BUYER2, 'Rbuyer2', 'job-none-0'))).json.error, 'DATA_NOT_PAID');
    const kept = await request(port, `/j41/datasets/${IA}/orchard-2026`, bearer(token));
    assert.equal(kept.status, 200, kept.text);
    assert.equal(kept.json.count, 12);
    assert.equal(f.getJobCalls.length, 10);
    // Once the view is old, a page needs a read: busy, with the rest of the minute as Retry-After.
    clock += JOB_VIEW_TTL_MS;
    const page = await request(port, `/j41/datasets/${IA}/orchard-2026`, bearer(token));
    assert.equal(page.status, 503, page.text);
    assert.equal(page.json.error, 'DATASET_BUSY');
    assert.equal(page.headers['retry-after'], '30');
    assert.equal(page.json.items, undefined);
    assert.equal(f.getJobCalls.length, 10);
    // The next minute reads again.
    clock += 30_000;
    assert.equal((await post(openAs(BUYER2, 'Rbuyer2', 'job-2'))).status, 200);
    assert.equal((await request(port, `/j41/datasets/${IA}/orchard-2026`, bearer(token))).status, 200);
    assert.equal(f.getJobCalls.length, 12);
  } finally {
    await close();
    f.cleanup();
  }
});

test('I-2 residual: the read cap is per data agent — a page names its agent and spends its ten only; an open or a legacy page spends each agent\'s', async () => {
  let clock = Date.now();
  const jobs = {};
  for (let i = 0; i < 10; i += 1) jobs[`job-a${i}`] = v2Job(`job-a${i}`, { seller: IA, dataset: 'orchard-2026', where: [], amount: '0.0012' });
  jobs['job-b'] = v2Job('job-b', { seller: IB, dataset: 'orchard-2026', where: [], amount: '0.0015', buyer: BUYER2 });
  jobs['job-l'] = {
    id: 'job-l', buyerVerusId: BUYER2, amount: '0.0002', payment: { verified: true },
    reviewWindowExpiresAt: new Date(Date.now() + 600_000).toISOString(),
    datasetTerms: { v: 1, color: 'red', taste: 'sweet', canonical: '{"color":"red","taste":"sweet","v":1}', hash: '6c1c0f1cf3f0a8f2c1d3a1f2e0d4c5b6a7980f1e2d3c4b5a69788796a5b4c3d2' },
  };
  const f = await fixture(jobs, { now: () => clock, buyerKeys: KEYS2, sellerAware: true });
  const tokenOf = async (buyer, address, jobId) => {
    const r = await f.door.openGrant(openAs(buyer, address, jobId));
    assert.equal(typeof r.token, 'string', `${jobId}: ${JSON.stringify(r)}`);
    return r.token;
  };
  try {
    const tokensA = [];
    for (let i = 0; i < 10; i += 1) tokensA.push(await tokenOf(BUYER, 'Rbuyer', `job-a${i}`));
    // An open names no seller: the dispatcher may read it through every data agent, so each agent's ten are spent.
    const full = await f.door.openGrant(openAs(BUYER2, 'Rbuyer2', 'job-b'));
    assert.equal(full.error, 'DATASET_BUSY');
    assert.equal(full.retryAfter, 60);
    assert.equal(f.getJobCalls.length, 10);

    clock += 60_000; // a new minute; every view is old
    const tokenB = await tokenOf(BUYER2, 'Rbuyer2', 'job-b');
    const tokenL = await tokenOf(BUYER2, 'Rbuyer2', 'job-l'); // each agent: 2 reads
    clock += JOB_VIEW_TTL_MS;
    // Pages named to agent A: eight more reads fill A's ten.
    for (let i = 0; i < 8; i += 1) {
      const rows = await f.door.rowsForDataset(IA, 'orchard-2026', tokensA[i], new URLSearchParams());
      assert.equal(rows && rows.count, 12, JSON.stringify(rows));
    }
    assert.deepEqual(f.getJobCalls.at(-1), ['job-a7', IA]);
    const busyA = await f.door.rowsForDataset(IA, 'orchard-2026', tokensA[8], new URLSearchParams());
    assert.equal(busyA && busyA.error, 'DATASET_BUSY');
    assert.equal(busyA.retryAfter, 30);
    // A legacy page names no seller: A's ten are spent, so it is busy too.
    const legacy = await f.door.rowsForToken(tokenL, new URLSearchParams());
    assert.equal(legacy && legacy.error, 'DATASET_BUSY');
    assert.equal(f.getJobCalls.length, 20);
    // Agent B has spent two of its ten: its page is read and served.
    const rowsB = await f.door.rowsForDataset(IB, 'orchard-2026', tokenB, new URLSearchParams());
    assert.equal(rowsB && rowsB.count, 3, JSON.stringify(rowsB));
    assert.deepEqual(f.getJobCalls.at(-1), ['job-b', IB]);

    clock += 60_000; // a third minute: agent B spends its ten on pages asked at its path for jobs it did not sell
    for (let i = 0; i < 10; i += 1) assert.equal(await f.door.rowsForDataset(IB, 'orchard-2026', tokensA[i], new URLSearchParams()), null);
    assert.equal(f.getJobCalls.length, 31);
    // Agent A has all ten, but a legacy page may be read through B as well: busy, and A is not charged for it.
    const legacyB = await f.door.rowsForToken(tokenL, new URLSearchParams());
    assert.equal(legacyB && legacyB.error, 'DATASET_BUSY');
    assert.equal(f.getJobCalls.length, 31);
    for (let i = 0; i < 10; i += 1) {
      const rows = await f.door.rowsForDataset(IA, 'orchard-2026', tokensA[i], new URLSearchParams());
      assert.equal(rows && rows.count, 12, `page ${i}: ${JSON.stringify(rows)}`);
    }
    assert.equal(f.getJobCalls.length, 41);
  } finally {
    f.cleanup();
  }
});

test('2B Task 3 fix round 1 (M1): the door keeps its quote counts in the count cache it is given (the dispatcher\'s one, shared with data contracts)', async () => {
  const kept = new Map();
  const f = await fixture({}, { countCache: { get: (k) => kept.get(k), set: (k, v) => { kept.set(k, v); } } });
  const { port, close } = await serve(f.door);
  try {
    const q = await request(port, quotePath(IA, 'orchard-2026', { v: 2, dataset: 'orchard-2026', where: [{ field: 'color', op: 'eq', value: 'red' }] }));
    assert.equal(q.json.matchCount, 4);
    assert.deepEqual([...kept.values()], [4], 'the count is in the given cache');
    assert.ok(!([...kept.keys()][0]).startsWith('contract-query|'), 'a door key is never a contract query\'s');
  } finally {
    await close();
    f.cleanup();
  }
});

// 2B final fix wave (M4): the rows and the count of a page are of one copy, also when another edition is published while
// the page waits for the scan gate: never the new rows under the old total and nextOffset, or the other way round.
test('M4: a paid page waiting for the gate while another edition is published is served whole from the one it began with', async () => {
  const { createScanGate: gateOf } = require('../src/dataset-door');
  const gate = gateOf({ max: 1, queue: 8 });
  const jobs = { 'job-w': v2Job('job-w', { seller: IA, dataset: 'huge', where: [], amount: '1' }) };
  const f = await fixture(jobs, { extraA: [{ id: 'huge', rows: apples(300) }], scanGate: gate });
  try {
    const { port, close } = await serve(f.door);
    let tw;
    try { tw = await open(port, 'job-w'); } finally { await close(); }
    const first = await f.door.rowsForDataset(IA, 'huge', tw, new URLSearchParams());
    assert.equal(first.count, 300, 'the paid count of the first edition is kept');
    const hold = await gate.acquire();
    const pending = f.door.rowsForDataset(IA, 'huge', tw, new URLSearchParams('offset=100'));
    await new Promise((r) => setImmediate(r));
    await f.a.publish({ huge: { rows: apples(150).reverse() } });
    hold();
    const page = await pending;
    assert.deepEqual([page.count, page.items.length, page.items[0].id, page.nextOffset, page.truncated], [300, 100, 100, 200, true]);
    const next = await f.door.rowsForDataset(IA, 'huge', tw, new URLSearchParams('offset=100'));
    assert.deepEqual([next.count, next.items.length, next.items[0].id, next.nextOffset], [150, 50, 49, null], 'the next page: the new one');
  } finally {
    f.cleanup();
  }
});
