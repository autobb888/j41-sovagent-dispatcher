'use strict';
/**
 * Stage 3 plan 2 Task 5: the copy of each edition (src/dataset-editions.js). What a publish does with them is tested in
 * datasets-publish.test.js, and that the door and the contracts read them in dataset-door-many and contract-data-serve.
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { buildTree, treeRoot, rowLeaf, toHex, MAX_ROW_BYTES } = require('@junction41/sovagent-sdk/sovdata');
const { hashes } = require('../src/sovdata-hashes');
const { buildCatalog, validateCatalog } = require('../src/dataset-catalog');
const { catalogPathFor } = require('../src/data-setup');
const {
  buildEdition, readEdition, publishedCopy, publishedEditions, rowSalts, makeSaltKey, editionsToRemember, recordsOnSale, editionsRecordPath, pruneEditions, linesOf,
  scanRows,
} = require('../src/dataset-editions');

const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const DAY = '2026-12-16';
const at = (iso) => () => new Date(iso);
const NOON = at(`${DAY}T12:00:00.000Z`);
const FIELDS = [{ name: 'n', type: 'number' }];

function agent(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'editions-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const put = (agentDir, name, content) => {
  const file = path.join(agentDir, name);
  fs.writeFileSync(file, content);
  return file;
};
const dataset = (over = {}) => ({ id: 'apples', kind: 'rows', edition: 1, fields: FIELDS, ...over });
const build = (agentDir, sourceFile, over, now = NOON) => buildEdition({ agentDir, dataset: dataset(over), sourceFile, now });
const refusal = async (promise) => {
  const e = await promise.then(() => assert.fail('it was accepted'), (x) => x);
  assert.equal(typeof e.code, 'string', e.stack);
  return e;
};
/** The catalog that names these copies, where the door reads it, and the numbers, as a publish writes them. */
function publish(agentDir, ...metas) {
  publishAt(NOON, agentDir, ...metas);
}
function publishAt(now, agentDir, ...metas) {
  const { bytes } = buildCatalog(metas.map((m) => ({
    datasetId: m.datasetId, title: m.title ?? 'T', description: '', kind: m.kind, rows: m.rows, bytes: m.bytes, fields: m.fields, status: m.status ?? 'active',
    ...(m.kind === 'file' ? { wholePrice: { currency: 'VRSC', amount: '1' }, fileName: 'a.txt', mediaType: 'text/plain' } : { pricing: { currency: 'VRSC', amount: m.price ?? '0.0001' } }),
    edition: { number: m.number, date: m.date, sha256: m.sha256, ...(m.rowsRoot ? { rowsRoot: m.rowsRoot } : {}) },
  })));
  fs.mkdirSync(path.dirname(catalogPathFor(agentDir)), { recursive: true });
  fs.writeFileSync(editionsRecordPath(agentDir), JSON.stringify(editionsToRemember(agentDir, validateCatalog(bytes).datasets, now)));
  fs.writeFileSync(catalogPathFor(agentDir), bytes);
}
const everyFile = (dir) => fs.readdirSync(dir, { recursive: true, withFileTypes: true })
  .filter((e) => e.isFile()).map((e) => path.relative(dir, path.join(e.parentPath || e.path, e.name))).sort();
const editionsDir = (agentDir) => path.join(agentDir, 'datasets', 'editions');

// ── what the copy holds ─────────────────────────────────────────────────────

test('a file of lines: the seller\'s own bytes, trimmed, without the blank lines, and each ending in a line break', async (t) => {
  const agentDir = agent(t);
  const odd = [
    '{"n": 12345678901234567890,  "m":1e2}', '{"n":1,"n":2}', '{ "t" : "crème 🍏" }', '{"t":"a\\u2028b","u":"a\u2028b\u0085"}', '{"n":1.0}',
  ];
  const source = put(agentDir, 'apples.jsonl', `\n  ${odd[0]}\t\r\n\r\n   \t \n${odd.slice(1).join('\r\n')}`);
  const m = await build(agentDir, source);
  const copy = fs.readFileSync(m.rowsFile);
  assert.equal(copy.toString('utf8'), `${odd.join('\n')}\n`);
  assert.deepEqual([m.rows, m.bytes, m.sha256], [5, copy.length, sha256(copy)]);
  assert.deepEqual([m.datasetId, m.number, m.date, m.kind, m.fields], ['apples', 1, DAY, 'rows', FIELDS]);
});

test('a carriage return inside a line stays, and U+2028 does not cut one', async (t) => {
  const agentDir = agent(t);
  const line = '{"a":1,\r"b":"\u2028"}';
  const m = await build(agentDir, put(agentDir, 'a.jsonl', `${line}\n`));
  assert.equal(fs.readFileSync(m.rowsFile, 'utf8'), `${line}\n`);
  assert.equal(m.rows, 1);
});

test('a JSON document: a list, or its items, each written as one line', async (t) => {
  const agentDir = agent(t);
  const rows = [{ n: 1, 'a b': [1, { c: null }] }, { n: 2 }];
  const expected = `${JSON.stringify(rows[0])}\n${JSON.stringify(rows[1])}\n`;
  const asItems = await build(agentDir, put(agentDir, 'a.json', JSON.stringify({ about: 'apples', items: rows }, null, 2)), { id: 'items' });
  assert.equal(fs.readFileSync(asItems.rowsFile, 'utf8'), expected);
  const asList = await build(agentDir, put(agentDir, 'b.json', `\ufeff${JSON.stringify(rows, null, 2)}`), { id: 'list' });
  assert.equal(fs.readFileSync(asList.rowsFile, 'utf8'), expected);
  assert.equal(asList.sha256, asItems.sha256);
  // One object a line is also read as lines when the name doesn't say so.
  const unnamed = await build(agentDir, put(agentDir, 'c.txt', `{"n": 1}\n{"n": 2}\n`), { id: 'unnamed' });
  assert.equal(fs.readFileSync(unnamed.rowsFile, 'utf8'), '{"n": 1}\n{"n": 2}\n');
});

test('a file that is no list of rows is refused, and nothing stays', async (t) => {
  const agentDir = agent(t);
  for (const [name, content, why] of [
    ['a.json', '{"rows": [{"n":1}]}', /neither a list nor/], ['b.json', '[{"n":1},', /not JSON/], ['c.json', Buffer.from([0x5b, 0xff, 0x5d]), /not JSON/], ['d.json', '7', /neither a list nor/],
    ['e.json', '', /not JSON/],
  ]) {
    const e = await refusal(build(agentDir, put(agentDir, name, content)));
    assert.equal(e.code, 'DATASET_FILE_UNREADABLE', name);
    assert.match(e.message, /"apples"/);
    assert.match(e.message, why, name);
  }
  const big = put(agentDir, 'big.json', '[');
  fs.truncateSync(big, 32 * 1024 * 1024 + 1);
  assert.match((await refusal(build(agentDir, big))).message, /one JSON object per line can be larger/);
  assert.equal((await refusal(build(agentDir, path.join(agentDir, 'none.jsonl')))).code, 'DATASET_FILE_MISSING');
  assert.equal((await refusal(build(agentDir, agentDir))).code, 'DATASET_FILE_MISSING', 'a folder');
  assert.deepEqual(everyFile(path.join(agentDir, 'datasets')).filter((f) => f !== 'row-salt.key'), []);
});

test('a line that is no row is named by its number in the seller\'s file', async (t) => {
  const agentDir = agent(t);
  const good = '{"n":1}';
  const at7 = (line) => Buffer.concat([Buffer.from(`${good}\n\n${good}\n\n\r\n${good}\n`), Buffer.from(line), Buffer.from(`\n${good}\n`)]);
  for (const bad of ['{"n":1', '[1]', '"text"', '7', 'null', Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]), '{"n":1} {"n":2}', '\u00a0{"n":1}']) {
    const e = await refusal(build(agentDir, put(agentDir, 'a.jsonl', at7(bad))));
    assert.equal(e.code, 'DATASET_LINE_UNREADABLE', String(bad));
    assert.match(e.message, /"apples": line 7 of .*a\.jsonl is not one JSON object/);
  }
  const item = await refusal(build(agentDir, put(agentDir, 'a.json', JSON.stringify({ items: [{ n: 1 }, 'two'] }))));
  assert.equal(item.code, 'DATASET_LINE_UNREADABLE');
  assert.match(item.message, /item 2 of /);
});

test('a row is at most 262144 bytes, its line break and the space around it not counted', async (t) => {
  const agentDir = agent(t);
  const line = (bytes) => `{"t":"${'é'.repeat((bytes - 8) / 2)}"}`;
  assert.equal(Buffer.byteLength(line(MAX_ROW_BYTES)), MAX_ROW_BYTES);
  const m = await build(agentDir, put(agentDir, 'a.jsonl', ` ${line(MAX_ROW_BYTES)} \r\n`));
  assert.equal(m.bytes, MAX_ROW_BYTES + 1);
  for (const [name, content] of [['a.jsonl', `{"n":1}\n${line(MAX_ROW_BYTES + 2)}\n`], ['a.json', `[{"n":1},${line(MAX_ROW_BYTES + 2)}]`]]) {
    const e = await refusal(build(agentDir, put(agentDir, name, content), { id: 'pears' }));
    assert.equal(e.code, 'DATASET_LINE_UNREADABLE');
    assert.match(e.message, /(line|item) 2 of .* is 262146 bytes; a row is at most 262144/);
  }
  // A file with no line break at all is given up at once, not read to its end, and never cut into a good row.
  const endless = put(agentDir, 'endless.jsonl', `{"n":1}${' '.repeat(3 * MAX_ROW_BYTES)}`);
  fs.truncateSync(endless, 2 ** 31);
  const started = Date.now();
  assert.match((await refusal(build(agentDir, endless, { id: 'pears' }))).message, /line 1 of /);
  assert.ok(Date.now() - started < 2000);
});

test('a dataset that is a file is copied as it is: no rows, no root', async (t) => {
  const agentDir = agent(t);
  const content = crypto.randomBytes(300000);
  const m = await build(agentDir, put(agentDir, 'book.pdf', content), { kind: 'file', fields: [] });
  assert.deepEqual(fs.readFileSync(m.file), content);
  assert.deepEqual([m.kind, m.rows, m.bytes, m.sha256, m.rowsRoot, m.tree, m.rowsFile], ['file', 0, content.length, sha256(content), undefined, undefined, undefined]);
  assert.deepEqual(everyFile(m.dir), ['file.bin', 'meta.json']);
});

test('no rows at all: a copy of 0 bytes without a root', async (t) => {
  const agentDir = agent(t);
  const m = await build(agentDir, put(agentDir, 'a.json', '[]'));
  assert.deepEqual([m.rows, m.bytes, m.rowsRoot, m.tree], [0, 0, undefined, undefined]);
  assert.ok(readEdition(agentDir, 'apples', 1));
});

test('the copy, its folders and the key are for their owner only, and the key is made once', async (t) => {
  const agentDir = agent(t);
  const m = await build(agentDir, put(agentDir, 'a.jsonl', '{"n":1}\n'));
  assert.equal(m.dir, path.join(editionsDir(agentDir), 'apples', '1'));
  assert.deepEqual(everyFile(m.dir), ['meta.json', 'rows.jsonl', 'tree.bin']);
  for (const f of everyFile(m.dir)) assert.equal(fs.statSync(path.join(m.dir, f)).mode & 0o777, 0o600, f);
  for (const d of [m.dir, path.dirname(m.dir), editionsDir(agentDir)]) assert.equal(fs.statSync(d).mode & 0o777, 0o700, d);
  const key = path.join(agentDir, 'datasets', 'row-salt.key');
  assert.equal(fs.statSync(key).mode & 0o777, 0o600);
  const bytes = fs.readFileSync(key);
  assert.equal(bytes.length, 32);
  await build(agentDir, put(agentDir, 'b.jsonl', '{"n":2}\n'), { id: 'pears' });
  assert.ok(fs.readFileSync(key).equals(bytes));
});

// ── salts and the root ──────────────────────────────────────────────────────

test('a row\'s salt is the key\'s HMAC of dataset, edition and row number, so no two rows share one', async (t) => {
  const agentDir = agent(t);
  await build(agentDir, put(agentDir, 'a.jsonl', '{"n":1}\n'));
  const key = fs.readFileSync(path.join(agentDir, 'datasets', 'row-salt.key'));
  const hmac = (text) => crypto.createHmac('sha256', key).update(text).digest('hex');
  const salts = (...a) => rowSalts(agentDir, ...a).map((s) => Buffer.from(s).toString('hex'));
  const read = t.mock.method(fs, 'readFileSync');
  assert.deepEqual(salts('apples', 1, [0, 10, 1]), [hmac('apples|1|0'), hmac('apples|1|10'), hmac('apples|1|1')]);
  assert.equal(read.mock.callCount(), 1, 'the key is read once for many rows');
  const all = [['apples', 1, [0, 1, 10]], ['apples', 2, [0]], ['pears', 1, [0]], ['apples', 11, [0]]].flatMap((a) => salts(...a));
  assert.equal(new Set(all).size, 6);
  const other = agent(t);
  const named = (code) => (e) => e.code === code && /row-salt\.key.*backup/.test(e.message) && !/\.\./.test(e.message);
  assert.throws(() => rowSalts(other, 'apples', 1, [0]), named('DATASET_ROW_KEY_MISSING'), 'a key is never made while reading');
  assert.equal(fs.existsSync(path.join(other, 'datasets')), false);
  fs.writeFileSync(path.join(agentDir, 'datasets', 'row-salt.key'), 'short');
  assert.throws(() => rowSalts(agentDir, 'apples', 1, [0]), named('DATASET_ROW_KEY_DAMAGED'));
});

test('the key is on the disk, and its name too, before a copy is made with it', async (t) => {
  const agentDir = agent(t);
  const source = put(agentDir, 'a.jsonl', '{"n":1}\n');
  const key = path.join(agentDir, 'datasets', 'row-salt.key');
  const steps = [];
  const open = new Map();
  const spy = (name, note) => {
    const real = fs[name];
    t.mock.method(fs, name, (...args) => { const out = real(...args); note(out, ...args); return out; });
  };
  spy('openSync', (fd, file) => open.set(fd, path.relative(agentDir, String(file))));
  spy('fsyncSync', (_, fd) => steps.push(`flush ${open.get(fd)}`));
  spy('renameSync', (_, from, to) => steps.push(`to ${path.relative(agentDir, to)}`));
  spy('mkdirSync', (_, dir) => { if (path.basename(dir).startsWith('.tmp-')) steps.push('copy'); });
  await build(agentDir, source);
  t.mock.restoreAll();
  assert.deepEqual(steps.slice(0, 5), ['flush datasets/row-salt.key.tmp', 'to datasets/row-salt.key', 'flush datasets', 'flush ', 'copy']);
  assert.equal(fs.statSync(key).size, 32);
});

test('the tree is the shared one, to the byte, for 1 to 70 rows', async (t) => {
  const agentDir = agent(t);
  for (let n = 1; n <= 70; n++) {
    const lines = Array.from({ length: n }, (_, i) => `{"n":${i}}`);
    const m = await build(agentDir, put(agentDir, 'a.jsonl', lines.join('\n')), { id: `d-${n}` });
    const leaves = Buffer.concat(lines.map((line, i) => rowLeaf(Buffer.from(line), rowSalts(agentDir, `d-${n}`, 1, [i])[0], hashes)));
    const tree = Buffer.from(buildTree(leaves, hashes));
    assert.ok(fs.readFileSync(m.tree).equals(tree), `${n} rows`);
    assert.equal(m.rowsRoot, toHex(treeRoot(tree, n, hashes)), `${n} rows`);
  }
});

test('the root of 200,000 rows is the one that the ordinary hashes give', async (t) => {
  const agentDir = agent(t);
  const n = 200000;
  const lines = Array.from({ length: n }, (_, i) => `{"n":${i}}`);
  const m = await build(agentDir, put(agentDir, 'a.jsonl', lines.join('\n')));
  assert.equal(m.rows, n);
  const key = fs.readFileSync(path.join(agentDir, 'datasets', 'row-salt.key'));
  const leaves = Buffer.concat(lines.map((line, i) => hashes.sha256(Buffer.concat([Buffer.from(line), crypto.createHmac('sha256', key).update(`apples|1|${i}`).digest()]))));
  assert.equal(m.rowsRoot, toHex(treeRoot(buildTree(leaves, hashes), n, hashes)));
});

// ── one number, one content ─────────────────────────────────────────────────

test('the same file again: the copy is used as it is, and nothing is written', async (t) => {
  const agentDir = agent(t);
  const source = put(agentDir, 'a.jsonl', '{"n":1}\n');
  const first = await build(agentDir, source);
  publish(agentDir, first);
  const stamps = () => everyFile(path.join(agentDir, 'datasets')).map((f) => { const s = fs.statSync(path.join(agentDir, 'datasets', f)); return [f, s.ino, s.mtimeMs]; });
  const before = stamps();
  const made = t.mock.method(fs, 'mkdirSync');
  assert.deepEqual(await build(agentDir, source, {}, at('2026-12-20T00:00:00Z')), first, 'and its date stays');
  assert.deepEqual(stamps(), before);
  assert.equal(made.mock.callCount(), 0, 'the file is not copied again to find that out');
});

test('another content under a published number is refused, and the published copy stays', async (t) => {
  const agentDir = agent(t);
  const first = await build(agentDir, put(agentDir, 'a.jsonl', '{"n":1}\n'));
  publish(agentDir, first);
  const source = put(agentDir, 'a.jsonl', '{"n":2}\n');
  const e = await refusal(build(agentDir, source));
  assert.equal(e.code, 'DATASET_EDITION_CHANGED_FILE');
  assert.match(e.message, /"apples".*edition 1.*"edition": 2/);
  assert.equal(fs.readFileSync(first.rowsFile, 'utf8'), '{"n":1}\n');
  assert.deepEqual(fs.readdirSync(editionsDir(agentDir)), ['apples'], 'no temporary folder stays');
  // Only what a buyer reads has to be the same: other spacing around the lines, or a file that was only touched, is no change.
  fs.writeFileSync(source, '\n  {"n":1}  \r\n');
  const again = await build(agentDir, source);
  assert.deepEqual([again.sha256, again.rowsRoot, again.date], [first.sha256, first.rowsRoot, first.date]);
  // As edition 2 it goes.
  fs.writeFileSync(source, '{"n":2}\n');
  assert.equal((await build(agentDir, source, { edition: 2 })).number, 2);
});

test('other fields or another kind under a published number are refused; a lower number too', async (t) => {
  const agentDir = agent(t);
  const source = put(agentDir, 'a.jsonl', '{"n":1}\n');
  publish(agentDir, await build(agentDir, source, { edition: 3 }));
  for (const fields of [[], [{ name: 'n', type: 'string' }], [{ name: 'm', type: 'number' }], [...FIELDS, { name: 'm', type: 'number' }]]) {
    const e = await refusal(build(agentDir, source, { edition: 3, fields }));
    assert.equal(e.code, 'DATASET_EDITION_CHANGED_FILE');
    assert.match(e.message, /fields of "apples".*edition 3.*"edition": 4/);
  }
  assert.equal((await build(agentDir, source, { edition: 3, fields: [{ type: 'number', name: 'n' }] })).number, 3, 'the same field, its keys in another order');
  assert.equal((await refusal(build(agentDir, source, { edition: 3, kind: 'file', fields: [] }))).code, 'DATASET_EDITION_CHANGED_FILE');
  // Rows without declared fields, then the same bytes as a file: only the kind says that it is another content.
  publish(agentDir, await build(agentDir, source, { edition: 4, fields: [] }));
  const asFile = await refusal(build(agentDir, source, { edition: 4, kind: 'file', fields: [] }));
  assert.equal(asFile.code, 'DATASET_EDITION_CHANGED_FILE');
  assert.match(asFile.message, /^The kind of "apples".*edition 4.*"edition": 5/);
  publish(agentDir, readEdition(agentDir, 'apples', 3));
  const lower = await refusal(build(agentDir, source, { edition: 2 }));
  assert.equal(lower.code, 'DATASET_EDITION_LOWER');
  assert.match(lower.message, /"apples".*edition 2.*edition 3/);
});

test('a copy has at most the bytes it is given, rows and files alike, and one over it leaves nothing', async (t) => {
  const agentDir = agent(t);
  for (const [name, over] of [['a.jsonl', {}], ['a.txt', { id: 'guide', kind: 'file', fields: [] }]]) {
    const source = put(agentDir, name, '{"n":1}\n');
    const limited = (maxBytes) => buildEdition({ agentDir, dataset: dataset(over), sourceFile: source, now: NOON, maxBytes });
    assert.equal((await refusal(limited(7))).code, 'DATASET_COPY_LIMIT', name);
    assert.deepEqual(everyFile(path.join(agentDir, 'datasets')).filter((f) => f.includes(name === 'a.txt' ? 'guide' : 'apples')), [], name);
    assert.equal((await limited(8)).bytes, 8, name);
    assert.equal((await limited(7)).bytes, 8, 'one that is there is returned, and who asked decides');
  }
});

test('after the highest number there is no next one: the content needs another id', async (t) => {
  const agentDir = agent(t);
  const last = 2147483647;
  const source = put(agentDir, 'a.jsonl', '{"n":1}\n');
  publish(agentDir, await build(agentDir, source, { edition: last - 1 }));
  fs.writeFileSync(source, '{"n":2}\n');
  assert.match((await refusal(build(agentDir, source, { edition: last - 1 }))).message, /set "edition": 2147483647\./);
  publish(agentDir, await build(agentDir, source, { edition: last }));
  const said = [await refusal(build(agentDir, source, { edition: last, fields: [] })), await refusal(build(agentDir, source, { edition: 3 }))];
  fs.writeFileSync(source, '{"n":3}\n');
  said.push(await refusal(build(agentDir, source, { edition: last })));
  fs.writeFileSync(source, '{"n":2}\n');
  fs.rmSync(path.join(agentDir, 'datasets', 'row-salt.key'));
  makeSaltKey(agentDir);
  said.push(await refusal(build(agentDir, source, { edition: last })));
  assert.deepEqual(said.map((e) => e.code), ['DATASET_EDITION_CHANGED_FILE', 'DATASET_EDITION_LOWER', 'DATASET_EDITION_CHANGED_FILE', 'DATASET_ROW_KEY']);
  for (const e of said) {
    assert.match(e.message, /publish it under another id/);
    assert.doesNotMatch(e.message, /2147483648/);
  }
});

test('a number that was only previewed may still change, and is dated the day it is published', async (t) => {
  const agentDir = agent(t);
  const source = put(agentDir, 'a.jsonl', '{"n":1}\n');
  await build(agentDir, source);
  const next = at('2026-12-17T01:00:00Z');
  const same = await build(agentDir, source, { fields: [] }, next);
  assert.deepEqual([same.date, same.fields], ['2026-12-17', []]);
  assert.deepEqual(readEdition(agentDir, 'apples', 1).date, '2026-12-17');
  fs.writeFileSync(source, '{"n":2}\n');
  const other = await build(agentDir, source, {}, next);
  assert.equal(fs.readFileSync(other.rowsFile, 'utf8'), '{"n":2}\n');
  assert.equal(readEdition(agentDir, 'apples', 1).sha256, sha256('{"n":2}\n'));
});

const SEEN = { name: 'observed_at', type: 'number' };
const FROM = { name: 'source_url', type: 'string' };
const NOON_S = Date.parse(`${DAY}T12:00:00Z`) / 1000;

test('source_url and observed_at are looked at in a new edition, and the first wrong line is named', async (t) => {
  const agentDir = agent(t);
  const good = `{"source_url":"https://example.com/a","observed_at":${NOON_S}}`;
  const wrong = async (rows, over, name = 'a.jsonl') => {
    const e = await refusal(build(agentDir, put(agentDir, name, rows), { fields: [SEEN, FROM], ...over }));
    assert.equal(e.code, 'DATASET_FIELD_WRONG');
    assert.equal(readEdition(agentDir, 'apples', 1), null, 'no copy is left of it');
    return e.message;
  };
  assert.match(await wrong(`${good}\n\n{"observed_at":"2026-12-16"}\n{"observed_at":"x"}\n`), /"apples": in line 3 of .*a\.jsonl the observed_at is no whole number of seconds since 1970\. .*Nothing was published/);
  assert.match(await wrong(`${good}\n{"observed_at":${NOON_S * 1000}}\n`), /in line 2 .*observed_at lies ahead of today.*not in milliseconds/);
  assert.match(await wrong(`{"source_url":"example.com"}\n`), /in line 1 .*source_url is no address on the web/);
  assert.match(await wrong(`[${good},{"source_url":7}]`, {}, 'a.json'), /in item 2 /);
  const m = await build(agentDir, put(agentDir, 'a.jsonl', `${good}\n{"n":1}\n{"source_url":null,"observed_at":null}\n`), { fields: [SEEN, FROM] });
  assert.equal(m.rows, 3, 'a row may leave them out');
});

test('a column that is only called the same is a column like any other, and so is one that isn\'t named in `fields`', async (t) => {
  const agentDir = agent(t);
  const source = put(agentDir, 'a.jsonl', '{"observed_at":"last Tuesday","source_url":"the library"}\n');
  const m = await build(agentDir, source, { fields: [{ name: 'observed_at', type: 'string' }, { name: 'source_url', type: 'enum', values: ['the library'] }] });
  assert.equal(m.rows, 1);
  assert.equal((await build(agentDir, source, { id: 'pears', fields: FIELDS })).rows, 1);
});

test('an edition that is published stays for sale as it is, also when its copy is made again; the next one is looked at', async (t) => {
  const agentDir = agent(t);
  const fields = [SEEN];
  const source = put(agentDir, 'a.jsonl', '{"observed_at":"last Tuesday"}\n');
  // As a version that didn't look published it.
  const old = await build(agentDir, source, { fields: [] });
  const meta = path.join(old.dir, 'meta.json');
  fs.writeFileSync(meta, JSON.stringify({ ...JSON.parse(fs.readFileSync(meta, 'utf8')), fields }));
  publish(agentDir, readEdition(agentDir, 'apples', 1));
  assert.equal((await build(agentDir, source, { fields })).rows, 1);
  fs.rmSync(old.dir, { recursive: true });
  assert.equal((await build(agentDir, source, { fields })).sha256, old.sha256);
  assert.equal((await refusal(build(agentDir, source, { fields, edition: 2 }))).code, 'DATASET_FIELD_WRONG');
});

test('a preview that didn\'t look at them yet doesn\'t count for a publish that has to', async (t) => {
  const agentDir = agent(t);
  const source = put(agentDir, 'a.jsonl', '{"observed_at":"last Tuesday"}\n');
  await build(agentDir, source, { fields: [] });
  assert.equal((await refusal(build(agentDir, source, { fields: [SEEN] }))).code, 'DATASET_FIELD_WRONG');
  const right = put(agentDir, 'b.jsonl', `{"observed_at":${NOON_S}}\n`);
  const first = await build(agentDir, right, { fields: [SEEN] });
  assert.deepEqual(first.checked, ['observed_at']);
  const { ino } = fs.statSync(first.rowsFile);
  assert.equal(fs.statSync((await build(agentDir, right, { fields: [SEEN] })).rowsFile).ino, ino, 'one that was looked at isn\'t copied again');
});

test('a file that changes while it is read is refused', async (t) => {
  const agentDir = agent(t);
  const source = put(agentDir, 'a.jsonl', '{"n":1}\n'.repeat(50000));
  const building = build(agentDir, source);
  fs.appendFileSync(source, '{"n":2}\n');
  fs.utimesSync(source, new Date(), new Date(Date.now() + 5000));
  const e = await refusal(building);
  assert.equal(e.code, 'DATASET_FILE_CHANGED');
  assert.match(e.message, /"apples".*changed while/);
  assert.equal(readEdition(agentDir, 'apples', 1), null);
});

// ── a copy that is missing or damaged ───────────────────────────────────────

const recordOf = (m) => ({ datasetId: m.datasetId, kind: m.kind, rows: m.rows, bytes: m.bytes, edition: { number: m.number, date: m.date, sha256: m.sha256, ...(m.rowsRoot ? { rowsRoot: m.rowsRoot } : {}) } });

test('a missing or damaged copy is no copy, is said once with the command that repairs it, and publishing repairs it', async (t) => {
  const agentDir = agent(t);
  const source = put(agentDir, 'a.jsonl', '{"n":1}\n{"n":2}\n{"n":3}\n');
  const good = await build(agentDir, source);
  publish(agentDir, good);
  const record = recordOf(good);
  const said = [];
  const log = (line) => said.push(line);
  assert.deepEqual(publishedCopy(agentDir, record, { log }), good);
  assert.deepEqual(said, []);
  const meta = path.join(good.dir, 'meta.json');
  const changeMeta = (over) => fs.writeFileSync(meta, JSON.stringify({ ...JSON.parse(fs.readFileSync(meta, 'utf8')), ...over }));
  const damages = {
    'the folder is gone': () => fs.rmSync(good.dir, { recursive: true }),
    'the rows are gone': () => fs.rmSync(good.rowsFile),
    'the rows are cut short': () => fs.truncateSync(good.rowsFile, 5),
    'the tree is gone': () => fs.rmSync(good.tree),
    'the tree is cut short': () => fs.truncateSync(good.tree, 32),
    'meta.json is gone': () => fs.rmSync(meta),
    'meta.json is empty': () => fs.writeFileSync(meta, ''),
    'meta.json is no object': () => fs.writeFileSync(meta, 'null'),
    'another content': () => changeMeta({ sha256: 'ab'.repeat(32) }),
    'another root': () => changeMeta({ rowsRoot: 'ab'.repeat(32) }),
    'another dataset': () => changeMeta({ datasetId: 'pears' }),
    'another number': () => changeMeta({ number: 2 }),
    'another kind': () => changeMeta({ kind: 'file' }),
    'another form': () => changeMeta({ v: 2 }),
  };
  for (const [what, damage] of Object.entries(damages)) {
    said.length = 0;
    damage();
    assert.equal(publishedCopy(agentDir, record, { log }), null, what);
    assert.equal(publishedCopy(agentDir, record, { log }), null, what);
    assert.equal(said.length, 1, `${what}: said once`);
    assert.match(said[0], new RegExp(`"apples".*edition 1.*j41-dispatcher datasets publish ${path.basename(agentDir)} --yes`));
    const repaired = await build(agentDir, source, {}, at('2026-12-20T00:00:00Z'));
    assert.deepEqual([repaired.sha256, repaired.rowsRoot, repaired.date], [good.sha256, good.rowsRoot, good.date], what);
    assert.ok(publishedCopy(agentDir, record, { log }), what);
  }
});

test('damage that keeps every size is found and repaired when publishing', async (t) => {
  const agentDir = agent(t);
  const source = put(agentDir, 'a.jsonl', '{"n":1}\n{"n":2}\n{"n":3}\n');
  const good = await build(agentDir, source);
  publish(agentDir, good);
  for (const file of [good.rowsFile, good.tree]) {
    const bytes = fs.readFileSync(file);
    const bad = Buffer.from(bytes);
    bad[bad.length - 3] ^= 1;
    fs.writeFileSync(file, bad);
    await build(agentDir, source);
    assert.ok(fs.readFileSync(file).equals(bytes), path.basename(file));
  }
});

test('without the key it was published with, an edition is not published again: its proofs would be for another root', async (t) => {
  const agentDir = agent(t);
  const source = put(agentDir, 'a.jsonl', '{"n":1}\n');
  const good = await build(agentDir, source);
  publish(agentDir, good);
  const key = path.join(agentDir, 'datasets', 'row-salt.key');
  const bytes = fs.readFileSync(key);
  fs.rmSync(key);
  assert.equal((await refusal(build(agentDir, source))).code, 'DATASET_ROW_KEY_MISSING');
  assert.equal(fs.existsSync(key), false);
  makeSaltKey(agentDir);
  const e = await refusal(build(agentDir, source));
  assert.equal(e.code, 'DATASET_ROW_KEY');
  assert.match(e.message, /row-salt\.key.*backup.*"edition": 2/s);
  fs.writeFileSync(key, bytes, { mode: 0o600 });
  assert.deepEqual(await build(agentDir, source), good);
});

// ── a publish that stops half-way ───────────────────────────────────────────

test('a stop between the temporary folder and its place: the old edition stays, and the next publish starts clean', async (t) => {
  const agentDir = agent(t);
  const source = put(agentDir, 'a.jsonl', '{"n":1}\n');
  const one = await build(agentDir, source);
  publish(agentDir, one);
  fs.writeFileSync(source, '{"n":2}\n');
  const target = path.join(editionsDir(agentDir), 'apples', '2');
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === target) throw new Error('killed');
    return rename(from, to);
  });
  await assert.rejects(build(agentDir, source, { edition: 2 }), /killed/);
  t.mock.restoreAll();
  assert.equal(readEdition(agentDir, 'apples', 2), null);
  assert.deepEqual(publishedCopy(agentDir, recordOf(one)), one);
  const two = await build(agentDir, source, { edition: 2 });
  assert.equal(fs.readFileSync(two.rowsFile, 'utf8'), '{"n":2}\n');
  assert.deepEqual(fs.readdirSync(editionsDir(agentDir)), ['apples']);
});

// ── pruning ─────────────────────────────────────────────────────────────────

const HOUR = 3600000;
const later = (hours) => () => new Date(Date.parse(`${DAY}T12:00:00.000Z`) + hours * HOUR);

test('pruning keeps the edition on sale, the one that was on sale before it for two days, and what it is told to keep', async (t) => {
  const agentDir = agent(t);
  const numbers = () => fs.readdirSync(path.join(editionsDir(agentDir), 'apples')).sort();
  const source = put(agentDir, 'a.jsonl', '{"n":0}\n');
  const metas = [];
  for (let n = 1; n <= 5; n++) {
    fs.writeFileSync(source, `{"n":${n}}\n`);
    metas.push(await build(agentDir, source, { edition: n }));
  }
  // Nothing is known to be published, so nothing goes.
  assert.deepEqual(pruneEditions(agentDir, { now: later(100) }), []);
  // Edition 3 was only previewed, so 2 is the one before 4.
  publishAt(later(-50), agentDir, metas[1]);
  publishAt(later(0), agentDir, metas[3]);
  const gone = pruneEditions(agentDir, { now: later(47), keep: [{ datasetId: 'apples', number: 1 }, { datasetId: 'pears', number: 3 }] });
  assert.deepEqual(gone, [{ datasetId: 'apples', number: 3 }, { datasetId: 'apples', number: 5 }]);
  assert.deepEqual(numbers(), ['1', '2', '4']);
  assert.deepEqual(pruneEditions(agentDir, { now: later(47) }), [{ datasetId: 'apples', number: 1 }]);
  assert.deepEqual(pruneEditions(agentDir, { now: later(48) }), [{ datasetId: 'apples', number: 2 }]);
  assert.deepEqual(numbers(), ['4']);
  assert.deepEqual(pruneEditions(agentDir, { now: later(1000) }), []);
});

test('each edition that went off sale stays for its own 48 hours, and then nothing is remembered of it', async (t) => {
  const agentDir = agent(t);
  const numbers = () => fs.readdirSync(path.join(editionsDir(agentDir), 'apples')).map(Number).sort((a, b) => a - b);
  const offSale = (id = 'apples') => JSON.parse(fs.readFileSync(editionsRecordPath(agentDir), 'utf8'))[id].offSale;
  const source = put(agentDir, 'a.jsonl', '{"n":0}\n');
  const pears = await build(agentDir, put(agentDir, 'p.jsonl', '{"n":0}\n'), { id: 'pears' });
  const apples = [null];
  for (let n = 1; n <= 5; n++) {
    fs.writeFileSync(source, `{"n":${n}}\n`);
    apples.push(await build(agentDir, source, { edition: n }));
  }
  // Four editions in three hours. One that is published at 0 o'clock goes off sale when the next one comes.
  for (let n = 1; n <= 4; n++) publishAt(later(n - 1), agentDir, apples[n], pears);
  fs.rmSync(path.join(editionsDir(agentDir), 'apples', '5'), { recursive: true });
  assert.deepEqual(offSale(), [1, 2, 3].map((number) => ({ number, since: later(number)().toISOString() })));
  assert.equal(offSale('pears'), undefined, 'on sale all the time');
  for (const [hour, left] of [[48.9, [1, 2, 3, 4]], [49, [2, 3, 4]], [50, [3, 4]], [50.9, [3, 4]], [51, [4]]]) {
    pruneEditions(agentDir, { now: later(hour) });
    assert.deepEqual(numbers(), left, `hour ${hour}`);
  }
  // A dataset that was dropped and comes back with its number is on sale: no time runs for it until it goes again.
  publishAt(later(60), agentDir, pears);
  assert.deepEqual(offSale(), [{ number: 4, since: later(60)().toISOString() }], 'the three before are over');
  publishAt(later(70), agentDir, apples[4], pears);
  assert.equal(offSale(), undefined);
  // A publish that was killed before its catalog was in place has said already that 4 is off sale. It wasn't.
  const saved = JSON.parse(fs.readFileSync(editionsRecordPath(agentDir), 'utf8'));
  assert.deepEqual([saved.apples.number, saved.pears.number], [4, 1]);
  fs.writeFileSync(editionsRecordPath(agentDir), JSON.stringify({ ...saved, apples: { ...saved.apples, offSale: [{ number: 4, since: later(75)().toISOString() }] } }));
  publishAt(later(80), agentDir, pears);
  assert.deepEqual(offSale(), [{ number: 4, since: later(80)().toISOString() }]);
  pruneEditions(agentDir, { now: later(127.9) });
  assert.deepEqual(numbers(), [4]);
  pruneEditions(agentDir, { now: later(128) });
  assert.deepEqual(numbers(), []);
  // Over, and forgotten with the next catalog, also for a dataset that is in none.
  publishAt(later(130), agentDir, pears, apples[4]);
  publishAt(later(131), agentDir, apples[4]);
  publishAt(later(250), agentDir, apples[4], pears);
  assert.equal(offSale('pears'), undefined);
  // The first catalog of a dataset is remembered at once, not only when the next one replaces it.
  const other = agent(t);
  publish(other, await build(other, put(other, 'a.jsonl', '{"n":1}\n')));
  assert.equal(JSON.parse(fs.readFileSync(editionsRecordPath(other), 'utf8')).apples.number, 1);
});

test('a price that was replaced can be hired for 24 hours more, also when the edition keeps its number', async (t) => {
  const agentDir = agent(t);
  const source = put(agentDir, 'a.jsonl', '{"n":1}\n');
  const first = await build(agentDir, source);
  const pears = await build(agentDir, put(agentDir, 'p.jsonl', '{"n":0}\n'), { id: 'pears' });
  const prices = (hour, id = 'apples') => recordsOnSale(agentDir, id, { now: later(hour) }).map((r) => [r.edition.number, r.pricing.amount]);
  publishAt(later(0), agentDir, { ...first, price: '0.0001' }, pears);
  assert.deepEqual(prices(0), [[1, '0.0001']]);
  publishAt(later(1), agentDir, { ...first, price: '0.0002' }, pears);
  fs.writeFileSync(source, '{"n":2}\n');
  const second = await build(agentDir, source, { edition: 2 });
  publishAt(later(5), agentDir, { ...second, price: '0.0002' }, pears);
  assert.deepEqual(prices(5), [[2, '0.0002'], [1, '0.0002'], [1, '0.0001']], 'what is on sale now comes first');
  const [, , old] = recordsOnSale(agentDir, 'apples', { now: later(5) });
  assert.deepEqual([old.datasetId, old.kind, old.fields, old.rows, old.bytes, old.edition], ['apples', 'rows', FIELDS, 1, 8, { number: 1, date: DAY, sha256: first.sha256, rowsRoot: first.rowsRoot }]);
  assert.deepEqual(prices(24.9), [[2, '0.0002'], [1, '0.0002'], [1, '0.0001']]);
  assert.deepEqual(prices(25), [[2, '0.0002'], [1, '0.0002']]);
  assert.deepEqual(prices(29), [[2, '0.0002']]);
  // An order may wait 24 hours for its answer: until then it is known what it was ordered from, whatever is published.
  publishAt(later(47), agentDir, { ...second, price: '0.0002', title: 'U' }, pears);
  assert.deepEqual([prices(24.9), prices(47)], [[[2, '0.0002'], [1, '0.0002'], [1, '0.0001']], [[2, '0.0002']]]);
  publishAt(later(49), agentDir, { ...second, price: '0.0002' }, pears);
  assert.deepEqual(prices(24.9), [[2, '0.0002'], [1, '0.0002']], 'the first one is 48 hours ago');
  assert.deepEqual(prices(5, 'pears'), [[1, '0.0001']], 'nothing of it changed');
  // Taken off sale, retired or out of the catalog: still 24 hours. Retired before, it was not on sale.
  publishAt(later(60), agentDir, { ...second, price: '0.0002', status: 'retired' });
  assert.deepEqual([prices(60), prices(60, 'pears')], [[[2, '0.0002']], [[1, '0.0001']]]);
  publishAt(later(61), agentDir, pears);
  assert.deepEqual([prices(83.9), prices(84), prices(83.9, 'pears')], [[[2, '0.0002']], [], [[1, '0.0001']]]);
  publishAt(later(120), agentDir, pears);
  assert.equal(JSON.parse(fs.readFileSync(editionsRecordPath(agentDir), 'utf8')).apples.replaced, undefined, 'over, and forgotten');
  // Nothing was ever sold under this name, and a catalog that can't be read says nothing.
  assert.deepEqual(recordsOnSale(agentDir, 'plums', { now: later(100) }), []);
  fs.writeFileSync(catalogPathFor(agentDir), '{');
  assert.equal(recordsOnSale(agentDir, 'pears', { now: later(100) }), null);
});

test('a price that a stopped publish had written down as replaced gets its 24 hours from when it is', async (t) => {
  const agentDir = agent(t);
  const first = await build(agentDir, put(agentDir, 'a.jsonl', '{"n":1}\n'));
  publishAt(later(0), agentDir, first);
  const catalog = fs.readFileSync(catalogPathFor(agentDir));
  publishAt(later(1), agentDir, { ...first, price: '3' });
  fs.writeFileSync(catalogPathFor(agentDir), catalog); // killed before the catalog was in its place
  publishAt(later(20), agentDir, { ...first, price: '3' });
  const prices = (hour) => recordsOnSale(agentDir, 'apples', { now: later(hour) }).map((r) => r.pricing.amount);
  assert.deepEqual(prices(20), ['3', '0.0001'], 'and once only');
  assert.deepEqual(prices(43.9), ['3', '0.0001']);
  assert.deepEqual(prices(44), ['3']);
  // Back to the first price: it is on sale, and no longer one that was.
  publishAt(later(21), agentDir, first);
  assert.deepEqual(prices(21), ['0.0001', '3']);
  // Another title is no other price.
  publishAt(later(50), agentDir, { ...first, title: 'U' });
  assert.deepEqual(prices(50), ['0.0001']);
  // What is no earlier price in the file is passed over.
  const saved = JSON.parse(fs.readFileSync(editionsRecordPath(agentDir), 'utf8'));
  const record = { ...recordsOnSale(agentDir, 'apples', { now: later(50) })[0], pricing: { currency: 'VRSC', amount: '7' } };
  const since = later(50)().toISOString();
  for (const replaced of ['x', 7, null, [null, 1, {}, { since }, { since, record: 1 }, { since, record: {} }, { since, record: { datasetId: 'apples' } }, { record }, { since: 'soon', record }, { since, record: { ...record, datasetId: 'pears' } }]]) {
    fs.writeFileSync(editionsRecordPath(agentDir), JSON.stringify({ apples: { ...saved.apples, replaced } }));
    assert.deepEqual(prices(50), ['0.0001'], JSON.stringify(replaced));
    publishAt(later(50), agentDir, first);
  }
  fs.writeFileSync(editionsRecordPath(agentDir), JSON.stringify({ apples: { ...saved.apples, replaced: [{ since, record }] } }));
  assert.deepEqual(prices(50), ['0.0001', '7']);
});

test('what is no time of an edition in editions.json is passed over, and the catalog\'s edition stays', async (t) => {
  const agentDir = agent(t);
  const source = put(agentDir, 'a.jsonl', '{"n":1}\n');
  const first = await build(agentDir, source);
  fs.writeFileSync(source, '{"n":2}\n');
  const second = await build(agentDir, source, { edition: 2 });
  publish(agentDir, second);
  const saved = JSON.parse(fs.readFileSync(editionsRecordPath(agentDir), 'utf8'));
  for (const offSale of [{ number: 1, since: later(0)().toISOString() }, 'x', 7, null, [null, 1, 'x', {}, { number: '1', since: later(0)().toISOString() }, { number: 0 }]]) {
    fs.mkdirSync(path.dirname(first.dir), { recursive: true });
    fs.mkdirSync(first.dir, { recursive: true });
    fs.writeFileSync(editionsRecordPath(agentDir), JSON.stringify({ apples: { ...saved.apples, offSale } }));
    assert.deepEqual(pruneEditions(agentDir, { now: later(1) }), [{ datasetId: 'apples', number: 1 }], JSON.stringify(offSale));
    publishAt(later(1), agentDir, second);
    assert.equal(JSON.parse(fs.readFileSync(editionsRecordPath(agentDir), 'utf8')).apples.offSale, undefined, JSON.stringify(offSale));
  }
});

test('without editions.json the catalog still says what its numbers stand for, also when an old one was put back', async (t) => {
  const agentDir = agent(t);
  const source = put(agentDir, 'a.jsonl', '{"n":1}\n');
  publish(agentDir, await build(agentDir, source));
  const old = fs.readFileSync(editionsRecordPath(agentDir));
  fs.writeFileSync(source, '{"n":2}\n');
  publish(agentDir, await build(agentDir, source, { edition: 2 }));
  fs.writeFileSync(source, '{"n":3}\n');
  for (const lose of [() => fs.writeFileSync(editionsRecordPath(agentDir), old), () => fs.writeFileSync(editionsRecordPath(agentDir), 'null'), () => fs.rmSync(editionsRecordPath(agentDir))]) {
    lose();
    assert.equal((await refusal(build(agentDir, source, { edition: 2 }))).code, 'DATASET_EDITION_CHANGED_FILE');
    assert.equal((await refusal(build(agentDir, source, { edition: 1 }))).code, 'DATASET_EDITION_LOWER');
  }
});

test('pruning leaves alone whatever is not the folder of an edition, and follows no link', async (t) => {
  const agentDir = agent(t);
  const source = put(agentDir, 'a.jsonl', '{"n":1}\n');
  const m = await build(agentDir, source, { edition: 5 });
  publish(agentDir, m);
  const dir = editionsDir(agentDir);
  const outside = path.join(agentDir, 'outside');
  fs.mkdirSync(path.join(outside, '1'), { recursive: true });
  for (const p of ['Notes/1', 'apples/old', 'apples/01', 'apples/1.5', 'apples/-1', 'default/1']) fs.mkdirSync(path.join(dir, p), { recursive: true });
  fs.writeFileSync(path.join(dir, 'apples', '4'), 'a file');
  fs.symlinkSync(outside, path.join(dir, 'linked'));
  fs.symlinkSync(path.join(outside, '1'), path.join(dir, 'apples', '3'));
  fs.mkdirSync(path.join(dir, 'apples', '2'));
  assert.deepEqual(pruneEditions(agentDir, { now: later(1000) }), [{ datasetId: 'apples', number: 2 }]);
  for (const p of ['Notes/1', 'apples/old', 'apples/01', 'apples/1.5', 'apples/-1', 'default/1', 'apples/4', 'linked/1', 'apples/3', 'apples/5']) assert.ok(fs.existsSync(path.join(dir, p)), p);
  assert.ok(fs.existsSync(path.join(agentDir, 'a.jsonl')) && fs.existsSync(catalogPathFor(agentDir)));
  fs.writeFileSync(catalogPathFor(agentDir), '{"v":1,"datasets":[{"datasetId":"apples"}]}');
  fs.mkdirSync(path.join(dir, 'apples', '2'));
  assert.deepEqual(pruneEditions(agentDir, { now: later(1000) }), [], 'a catalog that cannot be read names nothing to delete');
});

test('a folder name never leaves the editions: only a dataset id and a whole number are looked up', (t) => {
  const agentDir = agent(t);
  for (const [id, n] of [['..', 1], ['../..', 1], ['apples', '../1'], ['Apples', 1], ['apples', 0], ['apples', 1.5], [undefined, 1], ['apples', undefined], ['', 1], ['-', 1]]) {
    assert.equal(readEdition(agentDir, id, n), null, `${id} ${n}`);
  }
});

// ── what can't be read for the moment ───────────────────────────────────────

/** The next time that this file is read, the program has too many files open. */
function tooManyFiles(t, file) {
  const { readFileSync } = fs;
  const mock = t.mock.method(fs, 'readFileSync', (f, ...more) => {
    if (f !== file) return readFileSync(f, ...more);
    mock.mock.restore();
    throw Object.assign(new Error(`EMFILE: too many open files, open '${file}'`), { code: 'EMFILE', syscall: 'open' });
  });
}

test('a copy that can\'t be read is neither missing nor damaged: it is thrown, said once, and there again when it can be read', async (t) => {
  const agentDir = agent(t);
  const good = await build(agentDir, put(agentDir, 'a.jsonl', '{"n":1}\n{"n":2}\n'));
  publish(agentDir, good);
  const said = [];
  const ask = () => publishedCopy(agentDir, recordOf(good), { log: (line) => said.push(line) });
  for (const dir of [editionsDir(agentDir), path.dirname(good.dir), good.dir]) {
    fs.chmodSync(dir, 0);
    for (let i = 0; i < 2; i++) assert.throws(ask, { code: 'EACCES' }, dir);
    fs.chmodSync(dir, 0o700);
    assert.equal(said.length, 1, dir);
    assert.match(said.pop(), /^\[Datasets\] The copy of the dataset "apples", edition 1, can't be read \(EACCES\), so it is not served\. Look at the disk/);
    assert.deepEqual(ask(), good);
  }
  tooManyFiles(t, path.join(good.dir, 'meta.json'));
  assert.throws(ask, { code: 'EMFILE' });
  assert.deepEqual(ask(), good);
  assert.throws(() => { tooManyFiles(t, path.join(good.dir, 'meta.json')); readEdition(agentDir, 'apples', 1); }, { code: 'EMFILE' });
  // What is found when it can be read again is said as well.
  said.length = 0;
  const meta = path.join(good.dir, 'meta.json');
  fs.chmodSync(meta, 0);
  assert.throws(ask, { code: 'EACCES' });
  fs.chmodSync(meta, 0o600);
  fs.renameSync(meta, `${meta}-kept`);
  assert.equal(ask(), null);
  assert.deepEqual(said.map((line) => /can't be read|is missing or damaged/.exec(line)[0]), ['can\'t be read', 'is missing or damaged']);
  fs.renameSync(`${meta}-kept`, meta);
  // A file where a folder should be: nothing of the edition is there.
  fs.renameSync(good.dir, `${good.dir}-kept`);
  fs.writeFileSync(good.dir, '');
  assert.equal(readEdition(agentDir, 'apples', 1), null);
  fs.rmSync(good.dir);
  fs.renameSync(`${good.dir}-kept`, good.dir);

  // Its rows: what they say isn't known, so nothing is said of repairing them.
  said.length = 0;
  const scan = () => scanRows(good.rowsFile, () => true, () => {}, { log: (line) => said.push(line) });
  fs.chmodSync(good.rowsFile, 0);
  for (let i = 0; i < 2; i++) await assert.rejects(scan(), { code: 'EACCES', syscall: 'open' });
  assert.equal(said.length, 1);
  assert.match(said[0], /rows\.jsonl can't be read \(EACCES\), so it is not served\. Look at the disk/);
  fs.chmodSync(good.rowsFile, 0o600);
  await scan();
});

test('what was published can\'t be read: nobody is told that there is nothing, and nothing is deleted', async (t) => {
  const agentDir = agent(t);
  const [one, two] = [await build(agentDir, put(agentDir, 'a.jsonl', '{"n":1}\n')), await build(agentDir, put(agentDir, 'b.jsonl', '{"n":2}\n'), { edition: 2 })];
  publish(agentDir, one);
  publish(agentDir, two);
  const now = at(`${DAY}T13:00:00.000Z`);
  const records = [recordOf(two)];
  const asks = {
    publishedEditions: () => publishedEditions(agentDir), recordsOnSale: () => recordsOnSale(agentDir, 'apples', { now }),
    editionsToRemember: () => editionsToRemember(agentDir, records, now), pruneEditions: () => pruneEditions(agentDir, { now }),
  };
  for (const file of [editionsRecordPath(agentDir), catalogPathFor(agentDir)]) {
    for (const [name, ask] of Object.entries(asks)) {
      fs.chmodSync(file, 0);
      assert.throws(ask, { path: file, ...(file === catalogPathFor(agentDir) ? { code: 'EACCES' } : { code: 'DATASET_EDITIONS_UNREADABLE', check: 'EACCES' }) }, `${name} ${file}`);
      fs.chmodSync(file, 0o600);
    }
  }
  assert.deepEqual(recordsOnSale(agentDir, 'apples', { now }).map((r) => r.edition.number), [2, 1]);
  assert.deepEqual(fs.readdirSync(path.dirname(one.dir)), ['1', '2']);
});

test('a publish makes a copy that can\'t be read again: it has to have the published content', async (t) => {
  const agentDir = agent(t);
  const source = put(agentDir, 'a.jsonl', '{"n":1}\n');
  const good = await build(agentDir, source);
  publish(agentDir, good);
  fs.chmodSync(path.join(good.dir, 'meta.json'), 0);
  const again = await build(agentDir, source);
  assert.deepEqual([again.sha256, again.rowsRoot], [good.sha256, good.rowsRoot]);
  assert.deepEqual(readEdition(agentDir, 'apples', 1), again);
});

// ── reading the copy ────────────────────────────────────────────────────────

test('lines are cut only at the line break, wherever the file\'s pieces end', async (t) => {
  const agentDir = agent(t);
  const long = 'x'.repeat(200000);
  const lines = [long, '', 'a\rb', 'é\u2028ü', ...Array.from({ length: 5000 }, (_, i) => `line ${i}`), long, 'last'];
  for (const end of ['', '\n']) {
    const file = put(agentDir, 'lines', lines.join('\n') + end);
    const got = [];
    for await (const line of linesOf(file)) got.push(line.toString('utf8'));
    assert.deepEqual(got, lines);
  }
  const none = [];
  for await (const line of linesOf(put(agentDir, 'none', ''))) none.push(line);
  assert.deepEqual(none, []);
});

test('a copy that cannot be read to its end is thrown; only a damaged one is said, with the command that repairs it', async (t) => {
  const agentDir = agent(t);
  const { rowsFile, dir } = await build(agentDir, put(agentDir, 'a.jsonl', '{"n":1}\n{"n":2}\n'));
  const said = [];
  const scan = () => scanRows(rowsFile, () => true, () => {}, { log: (line) => said.push(line) });
  await scan();
  fs.writeFileSync(rowsFile, '{"n":1}\n{"n":2\n');
  for (let i = 0; i < 2; i++) await assert.rejects(scan(), { code: 'DATASET_COPY_DAMAGED' });
  assert.equal(said.length, 1);
  assert.match(said[0], new RegExp(`damaged \\(row 2 .*j41-dispatcher datasets publish ${path.basename(agentDir)} --yes$`));
  // It went off sale, and was deleted, while the question waited for its turn.
  const two = await build(agentDir, put(agentDir, 'b.jsonl', '{"n":1}\n'), { edition: 2 });
  fs.rmSync(two.dir, { recursive: true });
  await assert.rejects(scanRows(two.rowsFile, () => true, () => {}, { log: (line) => said.push(line) }), { code: 'DATASET_COPY_DAMAGED' });
  assert.equal(said.length, 1);
  assert.ok(fs.existsSync(dir));
});
