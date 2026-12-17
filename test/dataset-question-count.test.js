'use strict';
/**
 * Part 3 of SovData sales, Task 2: POST /j41/datasets/<i-address>/<datasetId>/price. Junction41 asks a seller's program
 * how many rows and bytes a question is, in a call signed as its webhooks are. Real HTTP and real copies on disk.
 */
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash, createHmac } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { startWebhookServer, setOrchardDoor } = require('../src/webhook-server');
const { createOrchardDoor, createScanGate, createCountCache } = require('../src/dataset-door');
const { catalogPathFor } = require('../src/data-setup');
const { createQuestionCounts } = require('../src/dataset-question-count');
const { createDataHandler } = require('../src/contract-data-handler');
const { buildLocalCatalog } = require('../src/datasets-cli');

const IA = 'iGo1denSe11erAAAAAAAAAAAAAAAAAAAA';
const IB = 'iBramSe11erBBBBBBBBBBBBBBBBBBBBBB';
const SECRET = { a: 'secret of agent a', b: 'secret of agent b' };
const FIELDS = [{ name: 'n', type: 'number' }, { name: 'color', type: 'enum', values: ['red', 'green'] }, { name: 'text', type: 'string' }];
const V = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'dataset-price-call.json'), 'utf8'));

const rowsTo = (count) => Array.from({ length: count }, (_, n) => JSON.stringify({ n, color: n % 2 ? 'red' : 'green', text: `row ${n}` }));
const sizeOf = (lines) => ({ rows: lines.length, bytes: lines.reduce((sum, l) => sum + Buffer.byteLength(l) + 1, 0) });

/** An agent's folder as `datasets publish` leaves it. publish(lines) is the next edition of its one dataset of rows. */
async function makeAgent(root, name, { id = 'apples', fields = FIELDS, lines = rowsTo(10), edition = 1 } = {}) {
  const dir = path.join(root, name);
  fs.mkdirSync(path.join(dir, 'datasets'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'book.txt'), 'A whole text.');
  const price = { currency: 'VRSCTEST', amount: '0.0001' };
  const config = { datasets: [
    { id, file: 'rows.jsonl', title: 'T', description: '', edition: edition - 1, fields, price },
    { id: 'book', file: 'book.txt', kind: 'file', title: 'T', description: '', edition: 1, whole_price: price, file_name: 'book.txt', media_type: 'text/plain' },
  ] };
  async function publish(next) {
    fs.writeFileSync(path.join(dir, 'rows.jsonl'), next.map((l) => `${l}\n`).join(''));
    config.datasets[0].edition += 1;
    const built = await buildLocalCatalog({ agentDir: dir, agentConfig: config });
    assert.equal(built.ok, true, built.message);
    fs.writeFileSync(catalogPathFor(dir), built.bytes);
    return built;
  }
  await publish(lines);
  return { dir, publish, copyOf: (number) => path.join(dir, 'datasets', 'editions', id, String(number)) };
}

/** A gate that counts who asked for a place. Who gets one while `hold` is set does nothing with it until then. */
function watchedGate(gate = createScanGate()) {
  const watched = {
    asked: 0,
    hold: null,
    acquire() {
      watched.asked += 1;
      const place = gate.acquire();
      const { hold } = watched;
      return place && hold ? place.then((release) => hold.then(() => release)) : place;
    },
  };
  return watched;
}

async function serve(t, { agentA, hooks = { a: SECRET.a, b: SECRET.b }, ...options } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'price-'));
  const a = await makeAgent(root, 'a', agentA);
  const b = await makeAgent(root, 'b');
  const gate = watchedGate(options.gate);
  const countCache = createCountCache();
  setOrchardDoor(createOrchardDoor({
    secret: 'x', getJob: async () => null, scanGate: gate, countCache, priceWaitMs: options.priceWaitMs, priceClock: options.priceClock,
    sellers: () => [{ iAddress: IA, agentId: 'a', agentDir: a.dir }, { iAddress: IB, agentId: 'b', agentDir: b.dir }],
  }));
  const server = startWebhookServer(0, new Map(Object.entries(hooks).map(([id, secret]) => [id, { secret, identity: `${id}@` }])), () => assert.fail('no event'));
  await new Promise((resolve) => (server.listening ? resolve() : server.once('listening', resolve)));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    setOrchardDoor(null);
    fs.rmSync(root, { recursive: true, force: true });
  });
  return { a, b, gate, port: server.address().port };
}

function post(port, p, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method: 'POST', agent: false, headers: { 'Content-Type': 'application/json', ...headers } }, (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { text += c; });
      res.on('end', () => {
        const { date, ...rest } = res.headers;
        let json = null;
        try { json = JSON.parse(text); } catch { /* not JSON */ }
        resolve({ status: res.statusCode, headers: rest, text, json });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

const now = () => Math.floor(Date.now() / 1000);
const signed = (body, secret, ts = now()) => ({
  'X-Webhook-Timestamp': String(ts), 'X-Webhook-Signature-Timestamped': `sha256=${createHmac('sha256', secret).update(`${ts}.${body}`).digest('hex')}`,
});
const pathOf = (seller, dataset) => `/j41/datasets/${seller}/${dataset}/price`;
/** As Junction41 asks agent a about its apples, edition 1, unless something else is said. */
function price(port, question, { seller = IA, dataset = 'apples', edition = 1, secret = SECRET.a, ...more } = {}) {
  const body = JSON.stringify({ seller, dataset, edition, question, ...more });
  return post(port, pathOf(seller, dataset), body, signed(body, secret));
}
const ROWS = { buy: 'rows', where: [] };
const RED = { buy: 'rows', where: [{ field: 'color', op: 'eq', value: 'red' }] };

// ── the call and its answer ─────────────────────────────────────────────────

test('the call that Junction41 makes, byte for byte, gets the answer it expects, byte for byte', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'price-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const a = await makeAgent(root, 'a', { id: V.dataset, fields: V.fields, lines: V.lines, edition: V.edition });
  setOrchardDoor(createOrchardDoor({ secret: 'x', getJob: async () => null, sellers: () => [{ iAddress: V.seller, agentId: 'a', agentDir: a.dir }] }));
  const server = startWebhookServer(0, new Map([['a', { secret: V.secret, identity: 'a@' }]]), () => {});
  t.after(() => { server.closeAllConnections(); server.close(); setOrchardDoor(null); });
  await new Promise((resolve) => (server.listening ? resolve() : server.once('listening', resolve)));
  t.mock.timers.enable({ apis: ['Date'], now: V.ts * 1000 });
  const r = await post(server.address().port, V.call.path, V.call.body, V.call.headers);
  assert.equal(r.status, 200, r.text);
  assert.equal(r.text, V.answer);
});

test('rows, bytes and the edition they are of, for any question; no price', async (t) => {
  const { a, port } = await serve(t);
  const lines = rowsTo(10);
  const sha = JSON.parse(fs.readFileSync(path.join(a.copyOf(1), 'meta.json'), 'utf8')).sha256;
  const red = lines.filter((_, n) => n % 2);
  for (const [question, expected] of [
    [ROWS, lines], [RED, red], [{ buy: 'whole' }, lines], [{ ...RED, limit: 2 }, red.slice(0, 2)], [{ ...ROWS, q: 'nothing like it' }, []],
    [{ ...ROWS, sort: { field: 'n', dir: 'desc' }, limit: 1 }, lines.slice(-1)],
  ]) {
    const r = await price(port, question);
    assert.equal(r.status, 200, r.text);
    assert.deepEqual(r.json, { dataset: 'apples', edition: 1, editionSha256: sha, ...sizeOf(expected) }, JSON.stringify(question));
    assert.match(r.headers['cache-control'], /no-store/);
  }
});

// ── who may ask ─────────────────────────────────────────────────────────────

test('whatever is wrong with the signature or the seller, the answer is one and the same 403, and nothing is counted', async (t) => {
  const { gate, port } = await serve(t, { hooks: { a: SECRET.a } });
  const body = JSON.stringify({ seller: IA, dataset: 'apples', edition: 1, question: RED });
  const naming = (over) => JSON.stringify({ ...JSON.parse(body), ...over });
  const to = (iAddress, dataset, text, headers) => post(port, pathOf(iAddress, dataset), text, headers);
  const unknown = 'iUnknownAAAAAAAAAAAAAAAAAAAAAAAAAA';
  const good = signed(body, SECRET.a);
  const bodyOnly = `sha256=${createHmac('sha256', SECRET.a).update(body).digest('hex')}`;
  const refused = {
    unsigned: await to(IA, 'apples', body, {}),
    'the signature without its time': await to(IA, 'apples', body, { 'X-Webhook-Signature-Timestamped': good['X-Webhook-Signature-Timestamped'] }),
    'only the old kind of signature': await to(IA, 'apples', body, { 'X-Webhook-Signature': bodyOnly }),
    old: await to(IA, 'apples', body, signed(body, SECRET.a, now() - 302)),
    'from the future': await to(IA, 'apples', body, signed(body, SECRET.a, now() + 302)),
    'another time than the one that is signed': await to(IA, 'apples', body, { ...good, 'X-Webhook-Timestamp': String(now() - 5) }),
    'another seller\'s secret': await to(IA, 'apples', body, signed(body, SECRET.b)),
    'another body': await to(IA, 'apples', naming({ edition: 2 }), good),
    'signed for another dataset': await to(IA, 'book', body, good),
    'signed for another seller': await to(IA, 'apples', naming({ seller: IB }), signed(naming({ seller: IB }), SECRET.a)),
    'a seller who is not here': await to(unknown, 'apples', naming({ seller: unknown }), signed(naming({ seller: unknown }), SECRET.a)),
    'a seller without a webhook': await to(IB, 'apples', naming({ seller: IB }), signed(naming({ seller: IB }), SECRET.b)),
    'not JSON': await to(IA, 'apples', 'no', signed('no', SECRET.a)),
    null: await to(IA, 'apples', 'null', signed('null', SECRET.a)),
  };
  const first = refused.unsigned;
  assert.equal(first.status, 403);
  assert.deepEqual(Object.keys(first.json), ['error', 'message']);
  for (const [why, r] of Object.entries(refused)) assert.deepEqual(r, first, why);
  assert.equal(gate.asked, 0);
  // Almost too old is not too old, and an agent's webhook may come later than its dataset.
  assert.equal((await to(IA, 'apples', body, signed(body, SECRET.a, now() - 290))).status, 200);
});

test('each seller\'s call is answered from that seller\'s own copy', async (t) => {
  const { port } = await serve(t, { agentA: { lines: rowsTo(4) } });
  assert.equal((await price(port, ROWS)).json.rows, 4);
  assert.equal((await price(port, ROWS, { seller: IB, secret: SECRET.b })).json.rows, 10);
});

test('a body that is far too long is not read to its end', async (t) => {
  const { gate, port } = await serve(t);
  const body = JSON.stringify({ seller: IA, dataset: 'apples', edition: 1, question: RED, more: 'x'.repeat(64 * 1024) });
  const r = await post(port, pathOf(IA, 'apples'), body, signed(body, SECRET.a)).catch(() => ({ status: 413 }));
  assert.equal(r.status, 413);
  assert.equal(gate.asked, 0);
});

// ── which edition ───────────────────────────────────────────────────────────

test('a question about the edition that Junction41 still sells is answered after the next one is published', async (t) => {
  const { a, port } = await serve(t);
  await a.publish(rowsTo(30));
  for (const [edition, rows] of [[1, 10], [2, 30]]) {
    const content = rowsTo(rows).map((l) => `${l}\n`).join('');
    const r = await price(port, ROWS, { edition });
    assert.deepEqual(r.json, { dataset: 'apples', edition, editionSha256: createHash('sha256').update(content).digest('hex'), rows, bytes: Buffer.byteLength(content) });
  }
});

test('an edition without a copy: changed when another one is on sale, and the seller\'s trouble when it is still this one', async (t) => {
  const { a, gate, port } = await serve(t);
  await a.publish(rowsTo(30));
  const said = [];
  t.mock.method(console, 'error', (line) => said.push(line));
  for (const edition of [3, 1]) {
    if (edition === 1) fs.rmSync(a.copyOf(1), { recursive: true });
    const r = await price(port, ROWS, { edition });
    assert.deepEqual([r.status, r.json.error], [409, 'DATASET_EDITION_CHANGED'], r.text);
  }
  assert.deepEqual([(await price(port, ROWS, { dataset: 'pears' })).status, said], [409, []]);
  fs.truncateSync(path.join(a.copyOf(2), 'rows.jsonl'), 5);
  const r = await price(port, ROWS, { edition: 2 });
  assert.deepEqual([r.status, r.json.error], [404, 'DATASET_UNAVAILABLE'], r.text);
  assert.match(said.join('\n'), /"apples", edition 2, is missing or damaged/);
  assert.equal(gate.asked, 0);
});

test('a copy that turns out to be damaged gives no number, and none is kept', async (t) => {
  const { a, gate, port } = await serve(t);
  t.mock.method(console, 'error', () => {});
  const file = path.join(a.copyOf(1), 'rows.jsonl');
  const whole = fs.readFileSync(file);
  fs.writeFileSync(file, Buffer.concat([Buffer.from('x'), whole.subarray(1)]));
  const r = await price(port, ROWS);
  assert.deepEqual([r.status, r.json.error], [404, 'DATASET_UNAVAILABLE'], r.text);
  fs.writeFileSync(file, whole);
  assert.equal((await price(port, ROWS)).json.rows, 10);
  assert.equal(gate.asked, 2);
});

test('a copy that can\'t be read for the moment: the seller\'s trouble, whether the edition is on sale or not, and no edition that changed', async (t) => {
  const { a, port } = await serve(t);
  await a.publish(rowsTo(30));
  const said = [];
  t.mock.method(console, 'error', (line) => said.push(line));
  for (const edition of [1, 2]) {
    const rows = path.join(a.copyOf(edition), 'rows.jsonl');
    for (const [file, mode] of [[a.copyOf(edition), 0o700], [rows, 0o600]]) {
      fs.chmodSync(file, 0);
      const r = await price(port, ROWS, { edition });
      fs.chmodSync(file, mode);
      assert.deepEqual([r.status, r.json.error], [404, 'DATASET_UNAVAILABLE'], r.text);
      assert.equal(r.text.includes('EACCES'), false);
    }
    assert.equal((await price(port, ROWS, { edition })).status, 200);
  }
  assert.match(said.join('\n'), /can't be read \(EACCES\)/);
  assert.doesNotMatch(said.join('\n'), /datasets publish|failed/);
});

test('a catalog that couldn\'t be read once is read again', async (t) => {
  const { a, port } = await serve(t);
  const { readFileSync } = fs;
  const file = catalogPathFor(a.dir);
  const mock = t.mock.method(fs, 'readFileSync', (f, ...more) => {
    if (f !== file) return readFileSync(f, ...more);
    mock.mock.restore();
    throw Object.assign(new Error('too many open files'), { code: 'EMFILE', syscall: 'open' });
  });
  const whole = { buy: 'whole' };
  assert.equal((await price(port, whole, { dataset: 'book', edition: 1 })).status, 200);
  const card = await new Promise((resolve) => { http.get({ host: '127.0.0.1', port, path: `/j41/datasets/${IA}/book`, agent: false }, (res) => { res.resume(); resolve(res.statusCode); }); });
  assert.equal(card, 200);
});

test('a catalog that can\'t be read for longer: the seller reads which file it is and what makes it again, once; editions.json isn\'t needed', async (t) => {
  const { a, b, port } = await serve(t);
  const said = [];
  t.mock.method(console, 'error', (line) => said.push(line));
  const file = catalogPathFor(a.dir);
  fs.writeFileSync(path.join(a.dir, 'datasets', 'editions.json'), '{');
  assert.deepEqual([(await price(port, ROWS)).status, said], [200, []]);
  for (const times of [1, 2]) {
    fs.chmodSync(file, 0);
    fs.utimesSync(file, 1, times); // it isn't the one that was read before
    for (let i = 0; i < 2; i++) await price(port, ROWS);
    assert.equal(said.length, 1);
    assert.ok(said[0].includes(`${file} can't be read (EACCES)`) && said[0].includes('j41-dispatcher datasets publish a --yes'), said.pop());
    said.length = 0;
    fs.chmodSync(file, 0o600);
    assert.equal((await price(port, ROWS)).status, 200);
  }
  // A seller who never published is told nothing.
  fs.rmSync(catalogPathFor(b.dir));
  await price(port, ROWS, { seller: IB, secret: SECRET.b });
  assert.deepEqual(said, []);
});

// ── what can be asked ───────────────────────────────────────────────────────

test('a question that does not fit is refused, with the reason, before anything is read', async (t) => {
  const { gate, port } = await serve(t);
  for (const [question, why, over] of [
    [{ buy: 'rows', where: [{ field: 'price', op: 'eq', value: 1 }] }, /where\[0\]\.field is not a field/], [{ ...ROWS, limit: 20001 }, /limit/], [undefined, /must be an object/],
    [ROWS, /sold as one file/, { dataset: 'book' }], [ROWS, /edition/, { edition: '1' }], [ROWS, /edition/, { edition: 0 }],
  ]) {
    const r = await price(port, question, over);
    assert.deepEqual([r.status, r.json && r.json.error], [400, 'DATASET_QUESTION'], r.text);
    assert.match(r.json.message, why);
  }
  assert.deepEqual((await price(port, { buy: 'whole' }, { dataset: 'book' })).json.bytes, 'A whole text.'.length);
  assert.equal(gate.asked, 0);
});

test('a question that can\'t be answered: 413, why, and the second time without reading', async (t) => {
  const long = (n) => JSON.stringify({ n, color: 'red', text: 'x'.repeat(250000) });
  let step = 0;
  let time = 0;
  // 9 rows and the end, each of 6 s, are 60 s, and that is allowed.
  for (const [code, why, lines, question, steps, fits, rows] of [
    ['DATASET_SALE_TOO_LARGE', /at most 20000 rows/, rowsTo(20001), ROWS, [0, 0], { limit: 10 }, 10],
    ['DATASET_SORT_TOO_LARGE', /too much memory/, Array.from({ length: 230 }, (_, n) => long(n)), { ...ROWS, sort: { field: 'text', dir: 'asc' } }, [0, 0], { limit: 10 }, 10],
    ['DATASET_QUESTION_TOO_SLOW', /^This question takes the seller's computer too long\. Ask something simpler, or buy the whole dataset if it has a price\.$/, rowsTo(9), ROWS, [6001, 6000], { q: 'row' }, 9],
  ]) {
    await t.test(code, async (t2) => {
      const { gate, port } = await serve(t2, { agentA: { lines }, priceClock: () => { time += step; return time; } });
      [step] = steps;
      for (let i = 0; i < 2; i++) {
        const r = await price(port, question);
        assert.deepEqual([r.status, r.json.error], [413, code], r.text);
        assert.match(r.json.message, why);
      }
      assert.equal(gate.asked, 1);
      [, step] = steps;
      assert.equal((await price(port, { ...question, ...fits })).json.rows, rows);
    });
  }
});

// ── the work it makes ───────────────────────────────────────────────────────

test('a counted question is not counted again, however it is written; another question or edition is', async (t) => {
  const { a, gate, port } = await serve(t);
  await price(port, RED);
  assert.equal((await price(port, { q: '', where: [{ value: 'red', op: 'eq', field: 'color' }], buy: 'rows' })).json.rows, 5);
  assert.equal(gate.asked, 1);
  await price(port, { ...RED, limit: 1 });
  assert.equal(gate.asked, 2);
  await a.publish(rowsTo(30));
  assert.equal((await price(port, RED, { edition: 2 })).json.rows, 15);
  assert.equal(gate.asked, 3);
});

test('two sellers with the same file and other fields don\'t share a count', async (t) => {
  // q looks only in the text columns that the seller declares.
  const { gate, port } = await serve(t, { agentA: { fields: [FIELDS[0]] } });
  assert.equal((await price(port, { ...ROWS, q: 'row 3' })).json.rows, 0);
  assert.equal((await price(port, { ...ROWS, q: 'row 3' }, { seller: IB, secret: SECRET.b })).json.rows, 1);
  assert.equal(gate.asked, 2);
});

test('Junction41\'s calls have no limit per address, and the same question at the same time is counted once', async (t) => {
  const { gate, port } = await serve(t);
  const same = await Promise.all(Array.from({ length: 5 }, () => price(port, RED)));
  assert.deepEqual(same.map((r) => r.json.rows), [5, 5, 5, 5, 5]);
  assert.equal(gate.asked, 1);
  for (let n = 0; n < 70; n++) assert.equal((await price(port, { ...ROWS, where: [{ field: 'n', op: 'lte', value: n }] })).status, 200);
});

test('a door with no place left says so, and when to come back', async (t) => {
  const inner = createScanGate({ max: 1, queue: 0 });
  const { port } = await serve(t, { gate: inner });
  const release = await inner.acquire();
  const r = await price(port, RED);
  assert.deepEqual([r.status, r.json.error, r.headers['retry-after']], [503, 'DATASET_BUSY', '5'], r.text);
  release();
  assert.equal((await price(port, RED)).json.rows, 5);
});

test('free counts are made one at a time, 3 more wait, and what is paid for has a place meanwhile', async (t) => {
  const { a, gate, port } = await serve(t, { priceWaitMs: 100 });
  const paid = createDataHandler({ scanGate: gate, datasets: () => ({ file: path.join(a.copyOf(1), 'rows.jsonl'), fields: FIELDS, status: 'active' }) });
  let open;
  gate.hold = new Promise((resolve) => { open = resolve; });
  const questions = Array.from({ length: 4 }, (_, i) => ({ ...ROWS, limit: i + 1 }));
  // One buyer's questions, one after the other: each is told "still counting", and the next one is asked.
  for (const question of questions) assert.deepEqual((await price(port, question)).json, { counting: true });
  assert.equal(gate.asked, 1, 'only one of them is at work');
  for (const seller of [{}, { seller: IB, secret: SECRET.b }]) {
    const fifth = await price(port, { ...ROWS, limit: 5 }, seller);
    assert.deepEqual([fifth.status, fifth.json.error, fifth.headers['retry-after']], [503, 'DATASET_BUSY', '5'], fifth.text);
  }
  // Asked again, the first (at work) and the last (waiting) take no new place.
  for (const question of [questions[0], questions[3]]) assert.deepEqual((await price(port, question)).json, { counting: true });

  gate.hold = null;
  const query = await paid.answer({ kind: 'data', datasetId: 'apples' }, JSON.stringify({ where: RED.where }));
  assert.deepEqual([query.status, query.rows], [200, 5]);
  assert.equal(gate.asked, 2, 'the paid query, and no second count');

  open();
  assert.deepEqual((await Promise.all(questions.map((q) => price(port, q)))).map((r) => r.json.rows), [1, 2, 3, 4]);
  assert.equal(gate.asked, 5);
  assert.equal((await price(port, { ...ROWS, limit: 5 })).json.rows, 5, 'busy was not remembered');
});

test('"too slow" is remembered for an hour, "too many rows" for good', async (t) => {
  let step = 0;
  let time = 0;
  const { gate, port } = await serve(t, { agentA: { lines: rowsTo(20001) }, priceClock: () => { time += step; return time; } });
  const said = async (question) => (await price(port, question)).json.error ?? 'answered';
  const few = { ...ROWS, q: 'row 19' };
  assert.equal(await said(ROWS), 'DATASET_SALE_TOO_LARGE');
  step = 60_001;
  assert.equal(await said(few), 'DATASET_QUESTION_TOO_SLOW');
  step = 0;
  time += 3_599_999;
  assert.deepEqual([await said(few), gate.asked], ['DATASET_QUESTION_TOO_SLOW', 2]);
  time += 1;
  assert.deepEqual([await said(few), gate.asked], ['answered', 3]);
  time += 1e12;
  assert.deepEqual([await said(few), await said(ROWS), gate.asked], ['answered', 'DATASET_SALE_TOO_LARGE', 3]);
});

test('"start": false asks only for what is known or being counted: at once, and nothing is started', async (t) => {
  const { gate, port } = await serve(t);
  const look = async (question) => { const r = await price(port, question, { start: false }); return [r.status, r.json.error ?? r.json]; };
  assert.deepEqual(await look(RED), [404, 'DATASET_NOT_COUNTED']);
  assert.equal(gate.asked, 0);
  let open;
  gate.hold = new Promise((resolve) => { open = resolve; });
  const asked = price(port, RED);
  while (gate.asked === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  const started = performance.now();
  assert.deepEqual(await look(RED), [202, { counting: true }]);
  assert.ok(performance.now() - started < 2000, 'it doesn\'t wait for the count');
  open();
  assert.equal((await asked).json.rows, 5);
  assert.deepEqual((await look(RED))[1].rows, 5);
  assert.deepEqual(await look({ ...RED, limit: 1 }), [404, 'DATASET_NOT_COUNTED']);
  assert.equal(gate.asked, 1);
  // Anything else in its place is no such question.
  assert.equal((await price(port, { ...RED, limit: 1 }, { start: 0 })).json.rows, 1);
});

test('a count that stands still ends after 3 minutes in all, gives its place back, and is remembered for a minute only', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'price-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const a = await makeAgent(root, 'a');
  const copy = { datasetId: 'apples', number: 1, sha256: 'a'.repeat(64), fields: FIELDS, rowsFile: path.join(a.copyOf(1), 'rows.jsonl') };
  let time = 0;
  let places = 0;
  const sizeOf = createQuestionCounts({
    gated: async (scan) => { places++; try { return await scan(); } finally { places--; } }, countCache: createCountCache(), clock: () => time,
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const settled = () => new Promise((resolve) => setImmediate(() => setImmediate(resolve)));
  const look = () => sizeOf(copy, ROWS, { start: false });
  // A disk that doesn't answer.
  const { read } = fs;
  const asked = [];
  t.mock.method(fs, 'read', (...args) => { asked.push(args); });
  const first = sizeOf(copy, ROWS);
  t.mock.timers.tick(4000);
  assert.deepEqual(await first, { counting: true });
  t.mock.timers.tick(175_999);
  await settled();
  assert.deepEqual([await look(), places], [{ counting: true }, 1]);
  t.mock.timers.tick(1);
  await settled();
  const { error, message } = await look();
  assert.deepEqual([error, places], ['DATASET_COUNT_STALLED', 0]);
  assert.match(message, /^The seller's computer .*again later\.$/);
  // When the disk does answer, nobody reads on.
  read(...asked[0]);
  await new Promise((resolve) => read(...asked[0].slice(0, 1), Buffer.alloc(1), 0, 1, 0, resolve));
  await settled();
  assert.equal(asked.length, 1);
  fs.read.mock.restore();
  time = 59_999;
  assert.equal((await sizeOf(copy, ROWS)).error, 'DATASET_COUNT_STALLED');
  time = 60_000;
  assert.deepEqual(await look(), { error: 'DATASET_NOT_COUNTED', message: 'Nobody has counted this question.' });
  assert.equal((await sizeOf(copy, ROWS)).rows, 10);
});

test('a disk that answers nothing keeps one of the program\'s four file threads, however many ask', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'price-'));
  const a = await makeAgent(root, 'a');
  const copy = { datasetId: 'apples', number: 1, sha256: 'a'.repeat(64), fields: FIELDS, rowsFile: path.join(a.copyOf(1), 'rows.jsonl') };
  const real = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (work, ms, ...more) => real(work, ms === 180_000 ? 20 : ms, ...more));
  // A pipe that nobody writes to: who reads it stands still in a thread of its own, until it is closed.
  const pipe = path.join(root, 'pipe');
  execFileSync('mkfifo', [pipe]);
  const both = fs.openSync(pipe, 'r+');
  const [reads, writes] = [fs.openSync(pipe, 'r'), fs.openSync(pipe, 'w')];
  fs.closeSync(both);
  const { read } = fs;
  let hanging = 0;
  t.mock.method(fs, 'read', (fd, bytes, at, length, position, done) => {
    hanging++;
    read(reads, bytes, at, length, null, (...answer) => { hanging--; done(...answer); });
  });
  let closed = false;
  const answerAll = () => { if (!closed) fs.closeSync(writes); closed = true; };
  t.after(() => { answerAll(); fs.closeSync(reads); fs.rmSync(root, { recursive: true, force: true }); });

  let time = 0;
  const sizeOf = createQuestionCounts({ gated: (scan) => scan(), countCache: createCountCache(), clock: () => time });
  const errors = [];
  for (let limit = 1; limit <= 5; limit++) errors.push((await sizeOf(copy, { ...ROWS, limit })).error);
  assert.deepEqual(errors, Array(5).fill('DATASET_COUNT_STALLED'));
  assert.equal(hanging, 1);
  const other = fs.promises.readFile(path.join(root, 'a', 'book.txt'), 'utf8');
  assert.equal(await Promise.race([other, new Promise((resolve) => real(resolve, 2000, 'stands still'))]), 'A whole text.');
  // The disk answers again: so does the count, once the read that was given up is back.
  fs.read.mock.restore();
  answerAll();
  while (hanging) await new Promise((resolve) => setImmediate(resolve));
  time = 60_000;
  assert.equal((await sizeOf(copy, ROWS)).rows, 10);
});

test('a count that stood still is a 503', async (t) => {
  const { port } = await serve(t, { priceWaitMs: 50 });
  const real = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', (work, ms, ...more) => real(work, ms === 180_000 ? 10 : ms, ...more));
  const read = t.mock.method(fs, 'read', () => {});
  const r = await price(port, RED);
  read.mock.restore();
  assert.deepEqual([r.status, r.json.error], [503, 'DATASET_COUNT_STALLED'], r.text);
});

test('the wait for a place is not the question\'s time', async (t) => {
  let time = 0;
  const { gate, port } = await serve(t, { priceWaitMs: 50, priceClock: () => time });
  let open;
  gate.hold = new Promise((resolve) => { open = resolve; });
  for (const limit of [1, 2]) assert.equal((await price(port, { ...ROWS, limit })).status, 202);
  time += 3_600_000;
  open();
  for (const limit of [1, 2]) assert.equal((await price(port, { ...ROWS, limit })).json.rows, limit);
});

test('a count that takes long: told so, and asking again gets the same count without a second place', async (t) => {
  const { gate, port } = await serve(t, { priceWaitMs: 150 });
  let open;
  gate.hold = new Promise((resolve) => { open = resolve; });
  for (let i = 0; i < 2; i++) {
    const r = await price(port, RED);
    assert.deepEqual([r.status, r.json], [202, { counting: true }]);
  }
  const third = price(port, RED);
  setTimeout(open, 30);
  assert.equal((await third).json.rows, 5);
  assert.equal(gate.asked, 1);
});

test('the wait is 4 seconds, and ends with the count', async (t) => {
  const { gate, port } = await serve(t);
  let open;
  gate.hold = new Promise((resolve) => { open = resolve; });
  const started = performance.now();
  assert.equal((await price(port, RED)).status, 202);
  const waited = performance.now() - started;
  assert.ok(waited > 3900 && waited < 6000, `${waited} ms`);
  open();
  assert.equal((await price(port, RED)).json.rows, 5);
});

test('a count that is done leaves no timer behind', async (t) => {
  const timers = () => process.getActiveResourcesInfo().filter((r) => r === 'Timeout').length;
  const before = timers();
  const sizeOf = createQuestionCounts({ gated: async () => ({ rows: 1, bytes: 2 }), countCache: createCountCache(), waitMs: 60_000 });
  assert.deepEqual(await sizeOf({ datasetId: 'd', number: 1, sha256: 'a'.repeat(64), fields: [] }, ROWS), { rows: 1, bytes: 2 });
  assert.equal(timers(), before);
});

test('a caller who hangs up: the count goes on, and its answer is kept', async (t) => {
  const { gate, port } = await serve(t);
  let open;
  gate.hold = new Promise((resolve) => { open = resolve; });
  const body = JSON.stringify({ seller: IA, dataset: 'apples', edition: 1, question: RED });
  const req = http.request({ host: '127.0.0.1', port, path: pathOf(IA, 'apples'), method: 'POST', agent: false, headers: signed(body, SECRET.a) });
  req.on('error', () => {});
  req.end(body);
  while (gate.asked === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  req.destroy();
  open();
  await new Promise((resolve) => setTimeout(resolve, 50));
  gate.hold = null;
  assert.equal((await price(port, RED)).json.rows, 5);
  assert.equal(gate.asked, 1);
});
