'use strict';
/**
 * Part 3 of SovData sales, Task 2: src/dataset-question.js, which rows of an edition's copy a question is about. The
 * rules are the shared ones (`pickRows`), so every question of the shared vectors is asked here too.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const v8 = require('node:v8');
const vm = require('node:vm');
const { checkQuestion, parseRow, pickRows, MAX_SALE_ROWS } = require('@junction41/sovagent-sdk/sovdata');
const { buildEdition } = require('../src/dataset-editions');
const { runQuestion, linesOfPicks } = require('../src/dataset-question');

const FIELDS = [
  { name: 'n', type: 'number' }, { name: 'color', type: 'enum', values: ['red', 'green'] }, { name: 'text', type: 'string' },
];
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'question-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
/** A copy as `datasets publish` makes it. */
async function editionOf(t, lines, fields = FIELDS) {
  const agentDir = tempDir(t);
  const file = path.join(agentDir, 'source.jsonl');
  fs.writeFileSync(file, Buffer.concat(lines.flatMap((l) => [Buffer.from(l), Buffer.from('\n')])));
  return buildEdition({ agentDir, dataset: { id: 'd', kind: 'rows', edition: 1, fields }, sourceFile: file });
}
/** A copy that only looks like one, for what a publish would refuse or take long to make. */
function plainCopy(t, content) {
  const rowsFile = path.join(tempDir(t), 'rows.jsonl');
  fs.writeFileSync(rowsFile, content);
  return { datasetId: 'd', number: 1, kind: 'rows', rows: 0, bytes: fs.statSync(rowsFile).size, fields: FIELDS, rowsFile };
}
const row = (n, over = {}) => JSON.stringify({ n, color: n % 2 ? 'red' : 'green', text: `row ${n}`, ...over });
const rowsTo = (count, over) => Array.from({ length: count }, (_, n) => row(n, over && over(n)));
const ask = (edition, question, over = {}) => runQuestion({ edition, question: { buy: 'rows', where: [], ...question }, fields: FIELDS, log: () => {}, ...over });
const indexes = (answer) => answer.picks.map((p) => p.index);
async function bytesOf(edition, picks, options) {
  const lines = [];
  for await (const line of linesOfPicks(edition, picks, options)) lines.push(Buffer.from(line));
  return lines;
}
const refusal = (promise) => promise.then(() => assert.fail('it was answered'), (e) => e);
/** Node's own `fs` with another `read`: (how fs.read is called, the real one). */
const withRead = (read) => ({ ...fs, read: (...args) => read(args, fs.read) });

const V = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'sovdata-question-vectors.json'), 'utf8'));
const TABLE = V.table.map((line) => {
  if (typeof line === 'string') return Buffer.from(line, 'utf8');
  return 'hex' in line ? Buffer.from(line.hex, 'hex') : Buffer.from(line.text[0] + ' '.repeat(line.bytes - line.text.length) + line.text.slice(1), 'utf8');
});

test('every question of the shared vectors picks the rows that the shared rules pick, and delivers their own bytes', async (t) => {
  // A copy holds rows only (a publish refuses any other line), so the vectors' other lines aren't in it.
  const numbers = TABLE.map((line, i) => i).filter((i) => parseRow(TABLE[i]) !== null);
  const lines = numbers.map((i) => TABLE[i]);
  assert.ok(lines.length > 40 && V.cases.length > 70);
  const edition = await editionOf(t, lines, V.fields);
  for (const c of V.cases) {
    const { question } = checkQuestion(JSON.parse(c.question), V.fields);
    const answer = await runQuestion({ edition, question, fields: V.fields });
    if (question.buy === 'whole') {
      assert.deepEqual(answer, { rows: lines.length, bytes: edition.bytes, picks: [] });
      continue;
    }
    const expected = pickRows(lines, question, V.fields);
    assert.deepEqual(indexes(answer), expected.map((p) => p.index), c.name);
    assert.deepEqual(answer.picks.map((p) => numbers[p.index]), c.rows, c.name);
    assert.deepEqual([answer.rows, answer.bytes], [c.rows.length, expected.reduce((sum, p) => sum + p.line.length + 1, 0)], c.name);
    assert.deepEqual(await bytesOf(edition, answer.picks), expected.map((p) => Buffer.from(p.line)), c.name);
  }
});

test('the whole is the edition itself, and nothing is read for it', async () => {
  const edition = { rows: 12, bytes: 3456, rowsFile: '/there/is/no/such/file' };
  assert.deepEqual(await runQuestion({ edition, question: { buy: 'whole' }, fields: FIELDS }), { rows: 12, bytes: 3456, picks: [] });
});

test('a question that does not fit the fields is run on nothing', async (t) => {
  const edition = plainCopy(t, `${row(1)}\n`);
  await assert.rejects(ask(edition, { where: [{ field: 'price', op: 'eq', value: 1 }] }), TypeError);
});

test('without a sort the reading ends with the last row that is asked for', async (t) => {
  const edition = plainCopy(t, `${rowsTo(60000).join('\n')}\n`);
  let read = 0;
  const fileSystem = withRead(([fd, buffer, offset, length, position, done], real) => real(fd, buffer, offset, length, position, (e, n) => { read += n; done(e, n, buffer); }));
  const answer = await ask(edition, { where: [{ field: 'color', op: 'eq', value: 'red' }], limit: 3 }, { fileSystem });
  assert.deepEqual(indexes(answer), [1, 3, 5]);
  assert.ok(read <= 256 * 1024 && edition.bytes > 4 * read, `${read} of ${edition.bytes} bytes were read`);
});

test('with a sort and a limit: the first of all rows, ties by number, a row without the value last', async (t) => {
  const value = (n) => ((n * 7919) % 1009);
  const lines = rowsTo(5000, (n) => (n % 97 === 0 ? { n: undefined } : { n: value(n) }));
  const edition = plainCopy(t, `${lines.join('\n')}\n`);
  const bytes = lines.map((l) => Buffer.from(l));
  for (const dir of ['asc', 'desc']) {
    for (const limit of [1, 2, 3, 100, 4999, 5000, 5001]) {
      const question = { buy: 'rows', where: [], sort: { field: 'n', dir }, limit };
      assert.deepEqual(indexes(await ask(edition, question)), pickRows(bytes, question, FIELDS).map((p) => p.index), `${dir} ${limit}`);
    }
  }
});

test('20,000 rows are one sale and 20,001 are not, with a sort or without', async (t) => {
  const edition = plainCopy(t, `${rowsTo(MAX_SALE_ROWS + 1).join('\n')}\n`);
  for (const sort of [undefined, { field: 'n', dir: 'desc' }]) {
    const e = await refusal(ask(edition, { sort }));
    assert.equal(e.code, 'DATASET_SALE_TOO_LARGE');
    assert.match(e.message, /20000 rows/);
    assert.equal((await ask(edition, { sort, limit: MAX_SALE_ROWS })).rows, MAX_SALE_ROWS);
    assert.equal((await ask(edition, { sort, where: [{ field: 'n', op: 'gte', value: 1 }] })).rows, MAX_SALE_ROWS);
  }
});

test('too many rows are refused before the rest is read', async (t) => {
  // The line after the 20,001st is no row. Whoever reads on says that the copy is damaged.
  const edition = plainCopy(t, `${rowsTo(MAX_SALE_ROWS + 1).join('\n')}\nno row\n`);
  for (const sort of [undefined, { field: 'n', dir: 'asc' }]) assert.equal((await refusal(ask(edition, { sort }))).code, 'DATASET_SALE_TOO_LARGE');
});

test('a sort is refused for the text it has to keep, and that is the text of the answer', async (t) => {
  const text = 'x'.repeat(250000);
  const lines = rowsTo(230, () => ({ text }));
  const edition = plainCopy(t, `${lines.join('\n')}\n`);
  const sort = { field: 'text', dir: 'asc' };
  for (const limit of [210, 230, undefined]) {
    const e = await refusal(ask(edition, { sort, limit }));
    assert.equal(e.code, 'DATASET_SORT_TOO_LARGE', `limit ${limit}`);
    assert.match(e.message, /sort(ing)? .*too much memory.*another column.*narrow/i);
  }
  // 209 texts of 250,000 fit into 52,428,800.
  assert.equal((await ask(edition, { sort, limit: 209 })).rows, 209);
  assert.equal((await ask(edition, { sort: { field: 'n', dir: 'asc' } })).rows, 230);
  // Without a limit every text has to be kept, so the rest isn't read: its last line is no row.
  const damagedLater = plainCopy(t, `${lines.join('\n')}\nno row\n`);
  assert.equal((await refusal(ask(damagedLater, { sort }))).code, 'DATASET_SORT_TOO_LARGE');
});

test('300 long rows before 300 short ones that sort before them: the answer is the short ones', async (t) => {
  const lines = rowsTo(600, (n) => ({ text: n < 300 ? `z${'x'.repeat(200000)}` : `a${n}` }));
  const answer = await ask(plainCopy(t, `${lines.join('\n')}\n`), { sort: { field: 'text', dir: 'asc' }, limit: 300 });
  assert.deepEqual(indexes(answer), Array.from({ length: 300 }, (_, i) => 300 + i));
});

test('with any limit on the text: the rows of pickRows, or a refusal if their own text is more', async (t) => {
  let seed = 7;
  const random = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
  const said = { answered: 0, refused: 0 };
  for (let round = 0; round < 150; round++) {
    const texts = Array.from({ length: 1 + random(40) }, () => (random(8) === 0 ? null : String.fromCharCode(97 + random(4)).repeat(random(2) ? random(60) : random(6))));
    const lines = texts.map((text, n) => JSON.stringify({ n, ...(text === null ? {} : { text }) }));
    const edition = plainCopy(t, `${lines.join('\n')}\n`);
    const question = { buy: 'rows', where: [], sort: { field: 'text', dir: random(2) ? 'asc' : 'desc' }, limit: 1 + random(30) };
    const expected = pickRows(lines.map((l) => Buffer.from(l)), question, FIELDS).map((p) => p.index);
    const own = expected.reduce((sum, i) => sum + (texts[i] || '').length, 0);
    for (const maxSortText of [own, Math.max(own - 1, 0), random(400)]) {
      const answer = await ask(edition, question, { maxSortText }).catch((e) => e.code);
      const outcome = own <= maxSortText ? 'answered' : 'refused';
      assert.deepEqual(outcome === 'answered' ? indexes(answer) : answer, outcome === 'answered' ? expected : 'DATASET_SORT_TOO_LARGE', `${JSON.stringify({ lines, question, maxSortText })}`);
      said[outcome]++;
    }
  }
  assert.ok(said.answered > 100 && said.refused > 100, JSON.stringify(said));
});

test('long rows that come after short ones are not kept beyond the limit either, while the rest is read', async (t) => {
  v8.setFlagsFromString('--expose-gc');
  const gc = vm.runInNewContext('gc');
  const edition = plainCopy(t, `${rowsTo(200, (n) => ({ text: n < 100 ? 'a' : `z${'x'.repeat(200000)}` })).join('\n')}\n`);
  await new Promise((resolve) => setImmediate(resolve));
  gc();
  const before = process.memoryUsage().heapUsed;
  let more = 0;
  // The file is closed after the last row, with all that is kept still there.
  const fileSystem = { ...fs, closeSync: (fd) => { fs.closeSync(fd); gc(); more = process.memoryUsage().heapUsed - before; } };
  const question = { sort: { field: 'text', dir: 'desc' }, limit: 100 };
  assert.equal((await refusal(ask(edition, question, { fileSystem, maxSortText: 2_000_000 }))).code, 'DATASET_SORT_TOO_LARGE');
  t.diagnostic(`${Math.round(more / 1e6)} MB for at most 2 MB of text`);
  assert.ok(more < 6_000_000, `${more} bytes`);
});

/** A clock that goes on by `step` ms each time it is looked at: once for each row, and at the end of each piece. */
const stepping = (step) => { let time = 0; return () => { time += step; return time; }; };

test('a question with a time limit stops after that much work; 5 rows and the end, each of 10 s, are 60 s', async (t) => {
  const edition = plainCopy(t, `${rowsTo(5).join('\n')}\n`);
  const slow = (question, maxMs, step = 10000) => ask(edition, question, { maxMs, clock: stepping(step) });
  assert.equal((await slow({}, 60000)).rows, 5);
  const e = await refusal(slow({}, 59999));
  assert.equal(e.code, 'DATASET_QUESTION_TOO_SLOW');
  assert.equal(e.message, 'This question takes the seller\'s computer too long. Ask something simpler, or buy the whole dataset if it has a price.');
  // Putting them in order takes time as well, and who asks for no limit has none.
  assert.equal((await refusal(slow({ sort: { field: 'n', dir: 'desc' } }, 60000))).code, 'DATASET_QUESTION_TOO_SLOW');
  assert.equal((await slow({ sort: { field: 'n', dir: 'desc' } }, undefined)).rows, 5);
});

test('the time that other work takes is not the question\'s, in its turns and while a piece is read', async (t) => {
  const edition = plainCopy(t, `${rowsTo(50).join('\n')}\n`);
  let time = 0;
  let running = true;
  t.after(() => { running = false; });
  const others = () => { time += 1_000_000; if (running) setImmediate(others); };
  setImmediate(others);
  // The disk answers at once, so nothing else runs while it is read.
  const atOnce = withRead(([fd, buffer, offset, length, position, done]) => { const n = fs.readSync(fd, buffer, offset, length, position); process.nextTick(() => done(null, n, buffer)); });
  for (const [fileSystem, question] of [[atOnce, {}], [fs, {}], [fs, { sort: { field: 'n', dir: 'desc' } }]]) {
    time = 0;
    assert.equal((await ask(edition, question, { fileSystem, maxMs: 3000, clock: () => { time += 20; return time; } })).rows, 50);
    assert.ok(time > 10_000_000, `${time}`);
  }
});

test('work that is shorter than a turn counts too: every piece has its part', async (t) => {
  // One row to a piece, and the clock goes on by 3 ms for the row and 3 ms for the end of the piece.
  const edition = plainCopy(t, `${rowsTo(40, () => ({ text: 'x'.repeat(250000) })).join('\n')}\n`);
  let looks = 0;
  let time = 0;
  const clock = () => { looks++; time += 3; return time; };
  // Nobody takes a turn while it is read, so the reading is all that isn't counted.
  assert.equal((await ask(edition, { q: 'not there' }, { maxMs: 400, clock })).rows, 0);
  assert.ok(looks > 100, `${looks}`);
  assert.equal((await refusal(ask(edition, { q: 'not there' }, { maxMs: 150, clock }))).code, 'DATASET_QUESTION_TOO_SLOW');
});

test('a question that is stopped from outside reads no further, and closes the file', async (t) => {
  const edition = plainCopy(t, `${rowsTo(40, () => ({ text: 'x'.repeat(250000) })).join('\n')}\n`);
  const stop = new AbortController();
  let reads = 0;
  let closed = 0;
  const fileSystem = { ...withRead((args, read) => { reads++; if (reads === 3) stop.abort(new Error('enough')); read(...args); }), closeSync: (fd) => { closed++; fs.closeSync(fd); } };
  assert.equal((await refusal(ask(edition, {}, { fileSystem, signal: stop.signal }))).message, 'enough');
  assert.deepEqual([reads, closed], [3, 1]);
});

test('a copy with a line that is no row gives no answer, and the seller is told once', async (t) => {
  const edition = plainCopy(t, `${row(0)}\n{"n":\n${row(2)}\n`);
  const said = [];
  for (let i = 0; i < 2; i++) assert.equal((await refusal(ask(edition, {}, { log: (l) => said.push(l) }))).code, 'DATASET_COPY_DAMAGED');
  assert.equal(said.length, 1);
  assert.match(said[0], /row 2 is not one JSON object.*datasets publish/);
});

test('a copy that is gone gives no answer either', async (t) => {
  const edition = plainCopy(t, `${row(0)}\n`);
  const { picks } = await ask(edition, {});
  fs.rmSync(edition.rowsFile);
  assert.equal((await refusal(ask(edition, {}))).code, 'DATASET_COPY_DAMAGED');
  assert.equal((await refusal(bytesOf(edition, picks))).code, 'DATASET_COPY_DAMAGED');
});

test('the file is closed, also when the answer is an error or nobody wants more lines', async (t) => {
  const edition = plainCopy(t, `${rowsTo(10).join('\n')}\n`);
  const open = new Set();
  const fileSystem = {
    ...fs,
    openSync: (...args) => { const fd = fs.openSync(...args); open.add(fd); return fd; },
    closeSync: (fd) => { open.delete(fd); fs.closeSync(fd); },
  };
  const { picks } = await ask(edition, {}, { fileSystem });
  await ask(edition, { limit: 1 }, { fileSystem });
  for await (const line of linesOfPicks(edition, picks, { fileSystem })) { assert.ok(line); break; }
  await refusal(ask(edition, {}, { fileSystem, maxMs: 20, clock: stepping(15) }));
  fs.appendFileSync(edition.rowsFile, 'no row\n');
  await refusal(ask(edition, {}, { fileSystem }));
  assert.deepEqual([...open], []);
});

// ── the process that serves everything else ─────────────────────────────────

/** The longest that nothing else could run while `work` did, in ms. */
async function longestWait(work) {
  let longest = 0;
  let last = performance.now();
  let running = true;
  const look = () => { const now = performance.now(); longest = Math.max(longest, now - last); last = now; if (running) setImmediate(look); };
  setImmediate(look);
  const started = performance.now();
  await work();
  running = false;
  const now = performance.now();
  return { longest: Math.max(longest, now - last), took: now - started };
}

test('other work gets its turn by time, also when the disk answers at once', async (t) => {
  const lines = rowsTo(400000, (n) => ({ n: (n * 7919) % 100003, text: `Some words that nobody looks for ${n}` }));
  const edition = plainCopy(t, `${lines.join('\n')}\n`);
  // A read that is answered before anything else runs, so that only the turns given on purpose count.
  const fileSystem = withRead(([fd, buffer, offset, length, position, done]) => {
    const n = fs.readSync(fd, buffer, offset, length, position);
    process.nextTick(() => done(null, n, buffer));
  });
  for (const question of [{ q: 'not there' }, { sort: { field: 'text', dir: 'desc' }, limit: MAX_SALE_ROWS }]) {
    const { longest, took } = await longestWait(() => ask(edition, question, { fileSystem }));
    t.diagnostic(`${JSON.stringify(question)}: ${Math.round(took)} ms, and other work waited ${Math.round(longest)} ms at most`);
    assert.ok(took > 100, `${took} ms prove nothing`);
    assert.ok(longest < took / 3, `other work waited ${longest} of ${took} ms`);
  }
});

test('pieces that each take less than the time of a turn: the turns come all the same', async (t) => {
  const edition = plainCopy(t, `${rowsTo(80, (n) => ({ n, text: 'x'.repeat(40000) })).join('\n')}\n`); // six rows to a piece
  const fileSystem = withRead(([fd, buffer, offset, length, position, done]) => {
    const n = fs.readSync(fd, buffer, offset, length, position);
    process.nextTick(() => done(null, n, buffer));
  });
  let ms = 0; // each look at the clock is 1 ms later: a row takes 1 ms
  let turnsTaken = 0;
  let running = true;
  const look = () => { turnsTaken++; if (running) setImmediate(look); };
  setImmediate(look);
  await ask(edition, { q: 'not there' }, { fileSystem, clock: () => { ms += 1; return ms; } });
  running = false;
  assert.ok(turnsTaken >= 5, `${turnsTaken} turns in ${ms} ms`);
});

test('putting 20,000 rows in order gives other work its turns as well', async (t) => {
  const start = 'the same words at the start '.repeat(60);
  const edition = plainCopy(t, `${rowsTo(MAX_SALE_ROWS, (n) => ({ text: start + ((n * 7919) % 20011) })).join('\n')}\n`);
  let turnsTaken = 0;
  let counting = false;
  const look = () => { turnsTaken++; if (counting) setImmediate(look); };
  // Only what happens after the last row was read, when the file is closed.
  const fileSystem = { ...fs, closeSync: (fd) => { fs.closeSync(fd); counting = true; setImmediate(look); } };
  assert.equal((await ask(edition, { sort: { field: 'text', dir: 'asc' } }, { fileSystem })).rows, MAX_SALE_ROWS);
  counting = false;
  t.diagnostic(`${turnsTaken} turns`);
  assert.ok(turnsTaken > 1, `${turnsTaken} turns`);
});

test('300 rows of 256 KB with a sort: how long other work waits', async (t) => {
  const long = (n) => { const start = `{"n":${(n * 37) % 300},"text":"${String(n).padStart(4, '0')}`; return `${start}${'Some Words '.repeat(24000).slice(0, 262144 - start.length - 2)}"}`; };
  const edition = plainCopy(t, `${Array.from({ length: 300 }, (_, n) => long(n)).join('\n')}\n`);
  for (const question of [{ sort: { field: 'n', dir: 'asc' }, limit: 100 }, { q: 'not there', sort: { field: 'text', dir: 'desc' }, limit: 100 }]) {
    const { longest, took } = await longestWait(() => ask(edition, question));
    t.diagnostic(`${JSON.stringify(question)}: ${Math.round(took)} ms, and other work waited ${Math.round(longest)} ms at most`);
    assert.ok(longest < Math.max(50, took / 4), `other work waited ${longest} of ${took} ms`);
  }
});

test('200,000 rows with a sort stay under 100 MB of memory', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'rows.jsonl');
  const fd = fs.openSync(file, 'w');
  for (let n = 0; n < 200000; n += 1000) {
    fs.writeSync(fd, Array.from({ length: 1000 }, (_, i) => `${row(n + i, { n: ((n + i) * 7919) % 200003, text: crypto.randomBytes(200).toString('hex') })}\n`).join(''));
  }
  fs.closeSync(fd);
  const run = (question) => {
    const child = spawnSync(process.execPath, ['-e', `
      const { runQuestion } = require(${JSON.stringify(path.join(__dirname, '../src/dataset-question'))});
      const before = process.resourceUsage().maxRSS;
      runQuestion({ edition: { rowsFile: ${JSON.stringify(file)} }, question: ${JSON.stringify(question)}, fields: ${JSON.stringify(FIELDS)} })
        .then((a) => console.log(JSON.stringify({ rows: a.rows, kb: process.resourceUsage().maxRSS - before })));`], { encoding: 'utf8' });
    assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  };
  for (const field of ['n', 'text']) {
    const { rows, kb } = run({ buy: 'rows', where: [], sort: { field, dir: 'asc' }, limit: MAX_SALE_ROWS });
    t.diagnostic(`sorted by ${field}: ${Math.round(kb / 1024)} MB more, for a file of ${Math.round(fs.statSync(file).size / 1048576)} MB`);
    assert.equal(rows, MAX_SALE_ROWS);
    assert.ok(kb < 100 * 1024, `${kb} KB`);
  }
});

// ── the rows' own bytes ─────────────────────────────────────────────────────

test('the lines of the picks: in their order, whole, and neighbours are read together', async (t) => {
  const lines = rowsTo(30000);
  const edition = plainCopy(t, `${lines.join('\n')}\n`);
  let reads = 0;
  let most = 0;
  const fileSystem = withRead((args, real) => { reads++; most = Math.max(most, args[3]); real(...args); });
  const inOrder = await ask(edition, { limit: 20000 });
  assert.equal(sha256(Buffer.concat((await bytesOf(edition, inOrder.picks, { fileSystem })).flatMap((l) => [l, Buffer.from('\n')]))), sha256(`${lines.slice(0, 20000).join('\n')}\n`));
  assert.ok(reads < 20 && most <= 256 * 1024, `${reads} reads, of ${most} bytes at most`);
  const backwards = await ask(edition, { sort: { field: 'n', dir: 'desc' }, limit: 50 });
  assert.deepEqual((await bytesOf(edition, backwards.picks)).map(String), lines.slice(-50).reverse());
  assert.deepEqual(await bytesOf(edition, []), []);
});

test('a copy that got shorter or other content since gives no lines', async (t) => {
  const edition = plainCopy(t, `${rowsTo(100).join('\n')}\n`);
  const { picks } = await ask(edition, {});
  const content = fs.readFileSync(edition.rowsFile);
  fs.writeFileSync(edition.rowsFile, content.subarray(0, content.length - 1));
  assert.equal((await refusal(bytesOf(edition, picks))).code, 'DATASET_COPY_DAMAGED');
  fs.writeFileSync(edition.rowsFile, Buffer.concat([Buffer.from(' '), content]));
  assert.equal((await refusal(bytesOf(edition, picks))).code, 'DATASET_COPY_DAMAGED');
});
