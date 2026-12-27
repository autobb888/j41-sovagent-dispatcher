'use strict';
/**
 * What the data that was bought is saved as: the formats, the name of the file, and what stands in it. The website saves the
 * same (junction41-dashboard, src/sovdata/saveAs.js): test/fixtures/csv-vectors.json holds both to it.
 */
const { parseRow } = require('@junction41/sovagent-sdk/sovdata');

const LINE_BREAK = 10;
const MAX_NAME = 80;
const PIECE = 1 << 20;

/** The endings of the types that a seller can sell. A name without one gets the first. */
const ENDINGS = new Map([
  ['application/pdf', ['pdf']],
  ['application/epub+zip', ['epub']],
  ['text/plain', ['txt']],
  ['text/markdown', ['md', 'markdown']],
  ['text/csv', ['csv']],
  ['application/json', ['json']],
  ['application/zip', ['zip']],
]);

/** Draws nothing, or changes how the text around it is drawn (the website's utils/visibleText.js has the same). */
const HIDDEN = /[\p{Cc}\p{Zl}\p{Zp}\p{Cs}\u2800]|(?!\u200C|\u200D|\uFE0E|\uFE0F)[\p{Cf}\p{DI}]/gu;

/** A name alone, whatever stands in the record. */
function nameOfFile({ fileName, mediaType, datasetId }) {
  const last = String(fileName ?? '').split(/[/\\]/).pop();
  const name = last.replace(/[\p{Zs}\t]+/gu, ' ').replace(HIDDEN, '').trim().replace(/^\.+/, '');
  const endings = ENDINGS.get(mediaType) ?? ['bin'];
  const dot = name.lastIndexOf('.');
  const hasOwn = dot > 0 && endings.includes(name.slice(dot + 1).toLowerCase());
  const [stem, ending] = hasOwn ? [name.slice(0, dot), name.slice(dot + 1)] : [name, endings[0]];
  return `${[...(stem || datasetId)].slice(0, MAX_NAME - ending.length - 1).join('')}.${ending}`;
}

/** Is it one file, and not rows? The package of a skill is one too. */
const isOneFile = ({ kind }) => kind === 'file' || kind === 'package';

/** What a dataset can be saved as. The first is the data as it came. */
const formatsOf = (record) => (isOneFile(record) ? ['file'] : ['jsonl', 'json', 'csv']);

const fileNameOf = (record, format) => (isOneFile(record) ? nameOfFile(record) : `${record.datasetId}-edition-${record.edition.number}.${format}`);

/** The rows, each with its line. Throws at a line that is none: a list that leaves something out would pass for the data. */
function* rowsOf(content) {
  for (let at = 0, n = 1; at < content.length; n++) {
    const found = content.indexOf(LINE_BREAK, at);
    const end = found === -1 ? content.length : found;
    const line = content.subarray(at, end);
    const row = parseRow(line);
    if (row === null) throw Object.assign(new Error(`row ${n} can't be read`), { code: 'ROW_UNREADABLE', row: n });
    yield { row, line };
    at = end + 1;
  }
}

/** Their own text, so that no digit is lost. */
function* listOf(content) {
  let isFirst = true;
  yield '[\n';
  for (const { line } of rowsOf(content)) {
    if (!isFirst) yield ',\n';
    isFirst = false;
    yield line;
  }
  yield '\n]\n';
}

/** It goes down step by step, and JSON.parse can read what is too deep for that. */
function jsonOf(value) {
  try { return JSON.stringify(value); } catch { throw Object.assign(new Error('a value is nested too deep'), { code: 'TOO_DEEP' }); }
}

/**
 * The lines of a CSV file (RFC 4180). The byte order mark is for Excel, which garbles letters like ü without it. An apostrophe
 * keeps a spreadsheet from reading a formula in a text: at its beginning, and where some cut a cell in two, whatever stands
 * around it. That is at a semicolon, a tab or a line break. Every text is in quote marks, so that a negative number and the text
 * behind it can't be read as one formula. `about.hasApostrophe` says that there is one.
 */
function* tableOf(content, { fields }, about) {
  function asText(text) {
    const safe = text.replace(/(^|[;\t\r\n])([ "]*)(?=[=+\-@])/g, '$1$2\'');
    if (safe !== text) about.hasApostrophe = true;
    return safe;
  }
  function cell(value) {
    if (value === null || value === undefined) return '';
    if (['number', 'boolean'].includes(typeof value)) return String(value);
    return `"${asText(typeof value === 'string' ? value : jsonOf(value)).replaceAll('"', '""')}"`;
  }
  const line = (values) => `${values.map(cell).join()}\r\n`;
  const names = fields.map(({ name }) => name);
  if (names.length === 0) throw Object.assign(new Error('the record lists no fields'), { code: 'NO_COLUMNS' });
  yield `\uFEFF${line(names)}`;
  let n = 0;
  for (const { row } of rowsOf(content)) {
    n += 1;
    try { yield line(names.map((name) => (Object.hasOwn(row, name) ? row[name] : null))); } catch (e) { throw Object.assign(e, { row: n }); }
  }
}

/** Small pieces put together, so that not every row is a write of its own. */
function* inPieces(small) {
  let held = [];
  let size = 0;
  for (const piece of small) {
    const bytes = Buffer.from(piece);
    held.push(bytes);
    size += bytes.length;
    if (size < PIECE) continue;
    yield Buffer.concat(held);
    [held, size] = [[], 0];
  }
  if (size > 0) yield Buffer.concat(held);
}

/**
 * What stands in the file, in pieces. Throws ROW_UNREADABLE or TOO_DEEP, with the `row`, or NO_COLUMNS, if there is no list or
 * table of this content.
 * @param {object} about - gets what there is to say of it
 */
function* textOf(format, content, record, about) {
  if (format === 'json') yield* inPieces(listOf(content));
  else if (format === 'csv') yield* inPieces(tableOf(content, record, about));
  else yield content;
}

module.exports = { isOneFile, formatsOf, fileNameOf, textOf };
