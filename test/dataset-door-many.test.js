'use strict';
/**
 * One door serves every data agent's datasets (design 2026-12-15 §3.5, §3.7).
 *   GET /j41/datasets/<i-address>/catalog.json   the exact published catalog bytes (never re-serialized)
 *   GET /j41/datasets/<i-address>/<datasetId>    the public card, and never a row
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

/** A paid job for the two sweet red apples of the legacy dataset. */
function legacyJob(id, { verified = true, buyer = BUYER } = {}) {
  return {
    id, buyerVerusId: buyer, amount: '0.0002', payment: { verified }, reviewWindowExpiresAt: new Date(Date.now() + 600_000).toISOString(),
    datasetTerms: { v: 1, color: 'red', taste: 'sweet', canonical: '{"color":"red","taste":"sweet","v":1}', hash: '6c1c0f1cf3f0a8f2c1d3a1f2e0d4c5b6a7980f1e2d3c4b5a69788796a5b4c3d2' },
  };
}

/** A paid job for a dataset of a catalog: its data is sealed to the buyer, and waits at Junction41. */
function saleJob(id, { dataset, where }) {
  const terms = { v: 2, dataset, where, edition: 1, buy: 'rows' };
  const canonical = canonicalize(terms);
  return { ...legacyJob(id), sellerVerusId: IA, amount: '1', datasetTerms: { v: 2, termsVersion: 2, datasetId: dataset, where, canonical, hash: sha256(Buffer.from(canonical)) } };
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

const LEGACY = '/j41/datasets/orchard-apples.json';
const bearer = (t) => ({ headers: { Authorization: `Bearer ${t}` } });

/** A door over two data agents, A (two datasets: a JSON document and a line-per-object file) and B (one). */
async function fixture(jobs, opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'door-many-'));
  const a = await makeAgent(root, 'agent-a', [
    { id: 'orchard-2026', rows: apples(12), amount: '0.0001' },
    { id: 'pears', rows: apples(250), jsonl: true, fileName: 'pears.jsonl', amount: '0.0002' },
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
    secret: SECRET,
    verifyMessage: (message, address, signature) => signature === `ok:${message}:${address}`,
    getJob: async (jobId) => {
      getJobCalls.push(jobId);
      return jobs[jobId] || null;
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

test('legacy door: the default dataset answers at orchard-apples.json exactly as before stage 2A', async () => {
  // Captured from the door at 911b448 (before this task) with the same template, price and job.
  const BEFORE = {
    card: '{"hire":"j41-dispatcher hire <buyer> pippinapples.agentplatform@ --amount <quoted price> --color <color> --kind <kind> --taste <taste> --q <text> --pay --yes","note":"A GET without quote=1 returns this card and no rows. quote=1 counts the rows that match --color, --kind, --taste, and --q, and returns that count times the per-row price. It still returns no rows. A question with no rows is not a hire. hire --amount must be that price. The seller accepts, the buyer pays, and data-open returns the rows after the review window is set. Later pages are rows already paid for. complete ends the bearer."}',
    quoteRedSweet: '{"quote":true,"unit":"row","unitPrice":"0.00010000","matchCount":2,"units":2,"amount":"0.00020000"}',
    quoteAll: '{"quote":true,"unit":"row","unitPrice":"0.00010000","matchCount":10,"units":10,"amount":"0.00100000"}',
    quoteQ: '{"quote":true,"unit":"row","unitPrice":"0.00010000","matchCount":1,"units":1,"amount":"0.00010000"}',
    rows: '{"dataset":"orchardapples","count":2,"items":[{"kind":"Red Delicious","color":"red","taste":"sweet"},{"kind":"Fuji","color":"red","taste":"sweet"}],"offset":0,"nextOffset":null,"truncated":false,"unit":"row","unitPrice":"0.00010000","units":2,"amount":"0.00020000"}',
  };
  const f = await fixture({ 'job-1': legacyJob('job-1') });
  const { port, close } = await serve(f.door);
  try {
    const card = await request(port, LEGACY);
    assert.equal(card.text, BEFORE.card);
    assert.equal(card.headers['cache-control'], 'private, no-store');
    assert.equal((await request(port, `${LEGACY}?quote=1&color=red&taste=sweet`)).text, BEFORE.quoteRedSweet);
    assert.equal((await request(port, `${LEGACY}?quote=1`)).text, BEFORE.quoteAll);
    assert.equal((await request(port, `${LEGACY}?quote=1&q=crisp`)).text, BEFORE.quoteQ);
    const token = await open(port, 'job-1');
    assert.equal((await request(port, LEGACY, { headers: { Authorization: `Bearer ${token}` } })).text, BEFORE.rows);
    assert.equal((await request(port, LEGACY, { headers: { Authorization: 'Bearer nope' } })).text, BEFORE.card);
  } finally {
    await close();
    f.cleanup();
  }
});

test('a dataset of a catalog: its card, and never a row: not for a bearer, not for a question, and not for a job that bought it', async () => {
  const jobs = {
    'job-1': legacyJob('job-1'),
    'job-s': saleJob('job-s', { dataset: 'orchard-2026', where: [{ field: 'color', op: 'eq', value: 'red' }] }),
    'job-d': saleJob('job-d', { dataset: 'default', where: [] }),
  };
  const f = await fixture(jobs);
  const { port, close } = await serve(f.door);
  try {
    const at = `/j41/datasets/${IA}/orchard-2026`;
    const card = await request(port, at);
    assert.equal(card.status, 200);
    assert.deepEqual([card.json.dataset, card.json.seller, card.json.rows, card.json.pricing.amount, card.json.items], ['orchard-2026', IA, 12, '0.0001', undefined]);
    assert.equal(card.json.hire, `j41-dispatcher hire <buyer> ${IA} --dataset orchard-2026 --where <field>:<op>:<value> --pay`);
    assert.doesNotMatch(card.text, /Sweet 0|quote=1/);
    const terms = Buffer.from('{"dataset":"orchard-2026","v":2,"where":[]}').toString('base64url');
    const ticket = await open(port, 'job-1');
    for (const [p, how] of [[`${at}?quote=1&terms=${terms}`], [at, bearer(ticket)], [at, bearer('nope')], [`${at}?offset=1`, bearer(ticket)]]) assert.equal((await request(port, p, how)).text, card.text, p);
    // A sale gets no ticket here, whatever its dataset is called.
    for (const id of ['job-s', 'job-d']) assert.equal((await f.door.openGrant(openBody(id))).error, 'DATA_NOT_PAID', id);
  } finally {
    await close();
    f.cleanup();
  }
});

test('two data agents on one door are told apart by i-address; what isn\'t published, or isn\'t theirs, isn\'t found', async () => {
  const f = await fixture({}, { catalogA: { only: ['orchard-2026'] } });
  const { port, close } = await serve(f.door);
  try {
    const cardOf = async (seller) => (await request(port, `/j41/datasets/${seller}/orchard-2026`)).json;
    assert.deepEqual([(await cardOf(IA)).rows, (await cardOf(IB)).rows, (await cardOf(IB)).seller], [12, 3, IB]);
    const unknown = 'iUnknownSe11erCCCCCCCCCCCCCCCCCCC';
    for (const p of [`${unknown}/catalog.json`, `${unknown}/orchard-2026`, `${IA.toLowerCase()}/catalog.json`, `${IA}/..%2Fkeys.json`, `${IA}/agent-config.json`, `${IA}/no-such-set`,
      `${IA}/pears`]) assert.equal((await request(port, `/j41/datasets/${p}`)).status, 404, p); // pears is only in agent-config.json
    fs.rmSync(catalogPathFor(f.a.dir));
    assert.equal((await request(port, `/j41/datasets/${IA}/catalog.json`)).status, 404);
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
    const out = await Promise.all(Array.from({ length: 35 }, (_, i) => f.door.quote({ q: `q${i}` }, { clientIp: `10.0.0.${i}` })));
    assert.deepEqual(out.map((r) => r.error), [...Array(34).fill(undefined), 'DATASET_BUSY'], 'only the 35th');
    assert.equal(out[34].retryAfter, 5);
    // The slots were released: a new quote is answered.
    assert.equal((await f.door.quote({ q: 'crisp' }, { clientIp: '10.0.1.1' })).matchCount, 1);
  } finally {
    f.cleanup();
  }
});

test('a scan yields to the event loop every 5,000 rows', async () => {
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
});

test('the door keeps its quote counts in the count cache it is given (the dispatcher\'s one, shared with data contracts)', async () => {
  const kept = new Map();
  const f = await fixture({}, { countCache: { get: (k) => kept.get(k), set: (k, v) => { kept.set(k, v); } } });
  try {
    assert.equal((await f.door.quote({ color: 'red', taste: 'sweet' })).matchCount, 2);
    assert.deepEqual([...kept.values()], [2], 'the count is in the given cache');
    assert.match([...kept.keys()][0], /^legacy\|/, 'a door key is never a contract query\'s');
  } finally {
    f.cleanup();
  }
});

test('POST /j41/datasets/open: a signature from a key that is not the buyer\'s is refused (403), the buyer\'s opens', async () => {
  const f = await fixture({ 'job-o': legacyJob('job-o') });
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

test('paid scans take the scan gate: a page holds one slot; a full gate is busy (503, Retry-After: 5)', async () => {
  const gate = recordingGate();
  const f = await fixture({ 'job-1': legacyJob('job-1') }, { scanGate: gate });
  const { port, close } = await serve(f.door);
  try {
    const t1 = await open(port, 'job-1');
    gate.log.length = 0;
    const page = await request(port, LEGACY, bearer(t1));
    assert.equal(page.json.count, 2, page.text);
    assert.deepEqual(gate.log, ['acquire', 'release'], 'count and page in one slot');

    gate.fill();
    const busy = await request(port, LEGACY, bearer(t1));
    assert.deepEqual([busy.status, busy.headers['retry-after'], busy.json.error, busy.json.items], [503, '5', 'DATASET_BUSY', undefined], busy.text);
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

// ── final fix wave (I-1): one Junction41 read per job per 30 s ──

const { JOB_VIEW_TTL_MS } = require('../src/dataset-door');

test('I-1(a): a paid job is read from Junction41 once in 30 s, however many opens and pages ask for it', async () => {
  assert.equal(JOB_VIEW_TTL_MS, 30_000);
  let clock = Date.now();
  const jobs = { 'job-p': legacyJob('job-p') };
  const f = await fixture(jobs, { now: () => clock });
  const { port, close } = await serve(f.door);
  try {
    const token = await open(port, 'job-p');
    await open(port, 'job-p');
    const page = async () => (await request(port, LEGACY, bearer(token))).json.count;
    for (let i = 0; i < 4; i++) assert.equal(await page(), 2);
    assert.equal(f.getJobCalls.length, 1, 'two opens and four pages: one read');
    clock += JOB_VIEW_TTL_MS - 1;
    assert.deepEqual([await page(), f.getJobCalls.length], [2, 1], 'still inside the 30 s');
    clock += 1;
    assert.deepEqual([await page(), f.getJobCalls.length], [2, 2], 'read again after 30 s');
    // The kept view is still checked: a job whose review window has closed serves nothing, kept or not.
    jobs['job-p'].reviewWindowExpiresAt = new Date(Date.now() - 1).toISOString();
    assert.equal(await page(), undefined);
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
  const f = await fixture({ 'job-o': legacyJob('job-o') }, { now: () => clock });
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

test('I-2: a job not found or not paid is kept 60 s, so repeated opens for it cost Junction41 nothing', async () => {
  assert.equal(JOB_MISS_TTL_MS, 60_000);
  let clock = Date.now();
  const jobs = { 'job-u': legacyJob('job-u', { verified: false }) };
  const f = await fixture(jobs, { now: () => clock });
  try {
    // Four each: with the open inside the 60 s, nine, under the buyer's ten a minute (I-2 residual).
    for (let i = 0; i < 4; i += 1) assert.equal((await f.door.openGrant(openBody('job-none'))).error, 'DATA_NOT_PAID');
    for (let i = 0; i < 4; i += 1) assert.equal((await f.door.openGrant(openBody('job-u'))).error, 'DATA_NOT_PAID');
    assert.deepEqual(f.getJobCalls, ['job-none', 'job-u'], 'one read each');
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

// ── final fix wave (I-2 residual): an open is checked against the CLAIMED buyer's primary addresses before any job is
// read; 10 opens a minute per buyer identity; 10 uncached job reads a minute, door-wide ──

const { OPEN_PER_BUYER_PER_MINUTE, JOB_READS_PER_MINUTE } = require('../src/dataset-door');
const BUYER2 = 'pippinbuyer.agentplatform@';
const KEYS2 = { [BUYER]: ['Rbuyer'], [BUYER2]: ['Rbuyer2'] };
/** An open of jobId, claiming buyer, signed by address (the test verifier accepts ok:<message>:<address>). */
const openAs = (buyer, address, jobId, ts = nowTs()) => ({
  jobId, timestamp: ts, signature: `ok:J41-DATA-OPEN|Job:${jobId}|Ts:${ts}|Buyer:${buyer}:${address}`, address, buyer,
});

test('I-2 residual: 30 opens a minute with made-up job ids from one self-made key read no job; the buyer still opens', async () => {
  let clock = Date.now();
  const f = await fixture({ 'job-real': legacyJob('job-real') }, { now: () => clock });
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
    assert.deepEqual(f.getJobCalls, ['job-real']);
    assert.equal((await request(port, LEGACY, bearer(ok.json.token))).json.count, 2);
  } finally {
    await close();
    f.cleanup();
  }
});

test('I-2 residual: a key of another identity cannot open the buyer\'s job by naming itself (the job\'s buyer is checked too)', async () => {
  const f = await fixture({ 'job-1': legacyJob('job-1') }, { buyerKeys: KEYS2 });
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
  const jobs = { 'job-1': legacyJob('job-1'), 'job-2': legacyJob('job-2', { buyer: BUYER2 }) };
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

test('I-2 residual: 10 uncached job reads a minute, door-wide — then 503 with Retry-After; kept answers are free', async () => {
  assert.equal(JOB_READS_PER_MINUTE, 10);
  let clock = Date.now();
  const jobs = { 'job-1': legacyJob('job-1'), 'job-2': legacyJob('job-2', { buyer: BUYER2 }) };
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
    assert.equal((await request(port, LEGACY, bearer(token))).json.count, 2);
    assert.equal(f.getJobCalls.length, 10);
    // Once the view is old, a page needs a read: busy, with the rest of the minute as Retry-After.
    clock += JOB_VIEW_TTL_MS;
    const page = await request(port, LEGACY, bearer(token));
    assert.equal(page.status, 503, page.text);
    assert.equal(page.json.error, 'DATASET_BUSY');
    assert.equal(page.headers['retry-after'], '30');
    assert.equal(page.json.items, undefined);
    assert.equal(f.getJobCalls.length, 10);
    // The next minute reads again.
    clock += 30_000;
    assert.equal((await post(openAs(BUYER2, 'Rbuyer2', 'job-2'))).status, 200);
    assert.equal((await request(port, LEGACY, bearer(token))).json.count, 2);
    assert.equal(f.getJobCalls.length, 12);
  } finally {
    await close();
    f.cleanup();
  }
});

// 2B final fix wave (M4): the rows and the count of a page are of one copy, also when another edition is published while
// the page waits for the scan gate: never the new rows under the old total and nextOffset, or the other way round.
