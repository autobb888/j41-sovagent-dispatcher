'use strict';
/**
 * Part 3 of SovData sales, Task 8c: what the data that was bought is saved as. The website saves the same: the CSV vectors
 * and the names of the files are copied from it (junction41-dashboard, src/sovdata/saveAs.test.js).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const { fileNameOf, formatsOf, textOf } = require('../src/dataset-save-as');
const { cases } = require('./fixtures/csv-vectors.json');

const utf8 = (text) => Buffer.from(text);
const named = (...names) => names.map((name) => ({ name, type: 'string' }));
const ROWS = { datasetId: 'orchard-2026', kind: 'rows', fields: named('a', 'b'), edition: { number: 3 } };
const file = (fileName, mediaType = 'application/pdf') => ({ datasetId: 'the-guide', kind: 'file', fields: [], edition: { number: 1 }, fileName, mediaType });
const saved = (format, content, record = ROWS) => {
  const about = {};
  return { text: Buffer.concat([...textOf(format, utf8(content), record, about)].map((piece) => Buffer.from(piece))).toString(), ...about };
};

for (const { name, fields, rows, csv } of cases) {
  test(`CSV, as everybody writes it: ${name}`, () => {
    assert.equal(saved('csv', rows.map((row) => `${row}\n`).join(''), { ...ROWS, fields: named(...fields) }).text, csv);
  });
}

test('it knows whether a text got an apostrophe', () => {
  assert.equal(saved('csv', '{"a":"=1"}\n').hasApostrophe, true);
  assert.equal(saved('csv', '{"a":-1,"b":"a=1"}\n').hasApostrophe, undefined);
});

test('rows are saved as JSON Lines, JSON or CSV, and a file as itself', () => {
  assert.deepEqual(formatsOf(ROWS), ['jsonl', 'json', 'csv']);
  assert.deepEqual(formatsOf(ROWS).map((f) => fileNameOf(ROWS, f)), ['orchard-2026-edition-3.jsonl', 'orchard-2026-edition-3.json', 'orchard-2026-edition-3.csv']);
  assert.deepEqual([formatsOf(file('x.pdf')), fileNameOf(file('Harbour guide.pdf'), 'file')], [['file'], 'Harbour guide.pdf']);
  assert.throws(() => saved('csv', '{"a":1}\n', { ...ROWS, fields: [] }), { code: 'NO_COLUMNS' }, 'a table without columns is none');
});

test('a name is one name: no path, no hidden character, 80 characters, and the ending of its type', () => {
  const nameOf = (...given) => fileNameOf(file(...given), 'file');
  assert.equal(nameOf(`${'x'.repeat(296)}.pdf`), `${'x'.repeat(76)}.pdf`);
  assert.equal([...nameOf(`${'🎬'.repeat(100)}.pdf`)].length, 80, 'counted in characters, and none is cut in two');
  assert.ok(nameOf(`${'🎬'.repeat(100)}.pdf`).isWellFormed());
  for (const [given, expected, type] of [
    ['../../x.pdf', 'x.pdf'],
    ['..\\..\\x.pdf', 'x.pdf'],
    ['C:\\guides/x.pdf', 'x.pdf'],
    ['/', 'the-guide.pdf'],
    ['..', 'the-guide.pdf'],
    ['', 'the-guide.pdf'],
    [undefined, 'the-guide.pdf'],
    ['.pdf', 'pdf.pdf'],
    ['.bashrc', 'bashrc.pdf'],
    ['guide\u202Efdp.exe', 'guidefdp.exe.pdf'],
    ['a\u0000b\nc\td\u200B\u2066e.pdf', 'abc de.pdf'],
    ['Guide.PDF', 'Guide.PDF'],
    ['Guide.PDF', 'Guide.PDF.txt', 'text/plain'],
    ['notes.markdown', 'notes.markdown', 'text/markdown'],
    ['notes', 'notes.md', 'text/markdown'],
    ['v1.2', 'v1.2.pdf'],
    ['Führer für Häfen.pdf', 'Führer für Häfen.pdf'],
    ['page.html', 'page.html.bin', 'text/html'],
    ['page.html', 'page.html.bin', 'constructor'],
  ]) assert.equal(nameOf(given, type), expected, JSON.stringify(given));
});

const LINES = '{"a":12345678901234567890,"b":"=1"}\n{"b":"x","a":1.50, "c":[1]}\n';

test('the bytes as they came, the same rows as one list with every digit, and a table', () => {
  assert.equal(saved('jsonl', LINES).text, LINES);
  assert.equal(saved('json', LINES).text, '[\n{"a":12345678901234567890,"b":"=1"},\n{"b":"x","a":1.50, "c":[1]}\n]\n');
  assert.equal(saved('csv', LINES).text, '\uFEFF"a","b"\r\n12345678901234567000,"\'=1"\r\n1.5,"x"\r\n');
  const odd = Uint8Array.from({ length: 5000 }, (_, i) => (i * 7) % 256);
  assert.deepEqual(Buffer.concat([...textOf('file', odd, file('x.pdf'), {})]), Buffer.from(odd));
});

test('a last line without its line break is a row too, and no rows are an empty list', () => {
  assert.equal(saved('json', '{"a":1}\n{"a":2}').text, '[\n{"a":1},\n{"a":2}\n]\n');
  assert.deepEqual([saved('jsonl', '').text, JSON.parse(saved('json', '').text), saved('csv', '').text], ['', [], '\uFEFF"a","b"\r\n']);
});

test('a line that can\'t be read as a row: no list and no table, because they would pass for the data', () => {
  for (const [bad, row] of [['{"a":1}\nnot json\n', 2], ['not json\n{"a":1}\n', 1], ['{"a":1}\n\n', 2], ['[1]\n', 1], ['\uFEFF{"a":1}\n', 1]]) {
    for (const format of ['json', 'csv']) assert.throws(() => saved(format, bad), { code: 'ROW_UNREADABLE', row }, `${format}: ${JSON.stringify(bad)}`);
    assert.equal(saved('jsonl', bad).text, bad);
  }
});

test('a value that is nested too deep to be written: no table, and the list has it as it is', () => {
  const deep = `{"a":1}\n{"a":${'['.repeat(100_000)}${']'.repeat(100_000)}}\n`;
  assert.throws(() => saved('csv', deep), { code: 'TOO_DEEP', row: 2 });
  assert.equal(saved('json', deep).text.length, deep.length + 5);
});

test('a large list and a large table come in pieces', () => {
  const pieces = (format) => [...textOf(format, utf8('{"a":1}\n'.repeat(300_000)), ROWS, {})].map((p) => Buffer.byteLength(p));
  for (const format of ['json', 'csv']) {
    const sizes = pieces(format);
    assert.ok(sizes.length > 1 && Math.max(...sizes) < 3_000_000, `${format}: ${sizes.length} pieces, the largest ${Math.max(...sizes)}`);
    assert.equal(sizes.reduce((a, b) => a + b, 0), format === 'json' ? 7 * 300_000 + 2 * 299_999 + 5 : 4 * 300_000 + 12);
  }
});
