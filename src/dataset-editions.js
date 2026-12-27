'use strict';
/**
 * The editions of a seller's datasets. `datasets publish` makes a copy of each dataset's file, and everything that serves
 * a dataset reads the copy of the published edition. So the seller may edit the file at any time, and a buyer gets what
 * the catalog names.
 *
 *   <agentDir>/datasets/editions/<datasetId>/<number>/
 *     rows.jsonl   one row a line, or file.bin, the file as it is; of a skill's package also files.json, the list of what is in it
 *     tree.bin     the tree over the rows (sovdata mmr: every layer, the rows' own first); not for 0 rows or over 2,000,000
 *     meta.json    what was copied, from where, and the hashes
 *   <agentDir>/datasets/row-salt.key   32 random bytes, made once. Each row's salt comes from it. If it is lost, nobody
 *                                      can prove a row of an edition that was published with it.
 *   <agentDir>/datasets/editions.json  of every dataset that was ever published: what its last number stands for, and of
 *                                      the last 48 hours the editions that went off sale and the prices that were replaced.
 *                                      Written just before the catalog.
 *
 * Which editions are on sale is said by the catalog beside them, not by these folders.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { parseRow, rowLeaf, layerSizes, hashPair, treeRoot, toHex, isStandardField, standardFieldProblem, MAX_ROW_BYTES, MAX_ROOT_ROWS } = require('@junction41/sovagent-sdk/sovdata');
const { hashes, treeHashes } = require('./sovdata-hashes');
const { validateCatalog } = require('./dataset-catalog');
const { catalogPathFor, DATASET_ID_RE, RESERVED_DATASET_IDS } = require('./data-setup');
const { isMissing, ifThere } = require('./disk-files');
const { factsHash, openPackage } = require('./skills/package');

const HASH_BYTES = 32;
/** A JSON document is read whole, so it has a limit. A file of lines has none. */
const MAX_DOCUMENT_BYTES = 32 * 1024 * 1024;
/** With the space around it, a seller's line is given up here: one without an end would fill the memory. */
const MAX_LINE_BYTES = 2 * MAX_ROW_BYTES;
const PIECE = 1024 * 1024;
const READ_BYTES = 256 * 1024;
const DAY_MS = 24 * 3600 * 1000;
/** What is no longer on sale can be ordered for a day more, and an order may wait a day for its answer. */
const REMEMBERED_MS = 2 * DAY_MS;
/** How long a broken file stays that a publish put aside: long enough for a seller who has a backup. */
const ASIDE_MS = 30 * DAY_MS;
const SCAN_YIELD_ROWS = 5000;
const NEWLINE = 0x0a;
/** The highest number that a catalog can name. */
const LAST_EDITION = 2147483647;

const refuse = (code, message) => { throw Object.assign(new Error(`${message} Nothing was published.`), { code }); };
const isObject = (x) => typeof x === 'object' && x !== null && !Array.isArray(x);
const isNumber = (n) => Number.isSafeInteger(n) && n >= 1;
const isDatasetId = (id) => typeof id === 'string' && DATASET_ID_RE.test(id) && !RESERVED_DATASET_IDS.has(id);

/** How to publish other content than edition `number`, after the words "in agent-config.json". */
const toNext = (number, dataset = 'it') => (number < LAST_EDITION ? `set "edition": ${number + 1}`
  : `publish ${dataset} under another id, because ${LAST_EDITION} is the highest number there is`);

const editionsDir = (agentDir) => path.join(agentDir, 'datasets', 'editions');
const editionDir = (agentDir, datasetId, number) => path.join(editionsDir(agentDir), datasetId, String(number));
const editionsRecordPath = (agentDir) => path.join(agentDir, 'datasets', 'editions.json');

/** Where a publish puts a broken file. The name says when that was: the file's own time is an older one. */
const asideName = (file, now) => `${file}.unreadable-${now().toISOString().replace(/[:.]/g, '-')}`;
const ASIDE = /\.json\.unreadable-(\d{4}-\d\d-\d\dT\d\d)-(\d\d)-(\d\d)-(\d{3})Z$/;
/** When that was, by the name. NaN for every other name. */
const asideAt = (name) => Date.parse(name.replace(ASIDE, '\n$1:$2:$3.$4Z').split('\n')[1]);
/** What a publish that was killed may have left beside its files (datasets-cli.js, writeFiles). */
const HALF_WRITTEN = /^(?:catalog|editions|published)\.json\.\d+\.[0-9a-f]{8}\.tmp$/;

const isThere = (file) => ifThere(() => fs.statSync(file)) !== null;

/** A whole file, or null when there is none. The error when it can't be read names it: one from a bad sector doesn't by itself. */
function readWhole(file) {
  try { return ifThere(() => fs.readFileSync(file)); } catch (e) {
    e.path ??= file;
    throw e;
  }
}

/** What a file says, or null when there is none or it isn't JSON. Throws when it can't be read. */
function readJson(file) {
  const bytes = readWhole(file);
  if (bytes === null) return null;
  try { return JSON.parse(bytes.toString('utf8')); } catch { return null; }
}

/** The fields as they count: their keys may be in any order. */
function fieldsHash(fields) {
  return toHex(hashes.sha256(Buffer.from(JSON.stringify(fields.map((f) => [f.name, f.type, f.values ?? null])))));
}

// ── the salts ───────────────────────────────────────────────────────────────

const saltKeyPath = (agentDir) => path.join(agentDir, 'datasets', 'row-salt.key');

/**
 * The key, or what is wrong with it. A link to nothing counts as missing. One that cannot be read may be good, so nothing
 * is said of making another.
 * @returns {{key: Buffer} | {code: string, message: string}}
 */
function lookForSaltKey(agentDir) {
  const file = saltKeyPath(agentDir);
  const ways = 'Restore it from a backup. If there is none, set a higher "edition" in agent-config.json for every rows dataset that is published, '
    + `and run j41-dispatcher datasets publish ${path.basename(agentDir)} --new-row-key --yes. The rows of the editions before can then no longer be proved, `
    + 'so sales of them that are not delivered yet will fail.';
  let key;
  try {
    key = fs.readFileSync(file);
  } catch (e) {
    if (e.code === 'ENOENT') return { code: 'DATASET_ROW_KEY_MISSING', message: `${file} is missing. ${ways}` };
    return { code: 'DATASET_ROW_KEY_UNREADABLE', message: `${file} cannot be read (${e.message}).` };
  }
  return key.length === HASH_BYTES ? { key } : { code: 'DATASET_ROW_KEY_DAMAGED', message: `${file} is damaged: it has ${key.length} bytes, not ${HASH_BYTES}. ${ways}` };
}

/** To the disk itself: a file's content, or the names in a folder. */
function flush(file) {
  const fd = fs.openSync(file, 'r');
  try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

/**
 * A new key. What was in its place, a damaged key or a link to nothing, is kept beside it. It is on the disk before
 * anything is made with it. Only called while the publish lock is held, so two programs never make one each.
 * @returns {string|null} the name of what was kept
 */
function makeSaltKey(agentDir) {
  const file = saltKeyPath(agentDir);
  const dir = path.dirname(file);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(`${file}.tmp`, crypto.randomBytes(HASH_BYTES), { mode: 0o600 });
  flush(`${file}.tmp`);
  const kept = fs.lstatSync(file, { throwIfNoEntry: false }) ? `${file}.old-${new Date().toISOString().replace(/[:.]/g, '-')}` : null;
  if (kept) fs.renameSync(file, kept);
  fs.renameSync(`${file}.tmp`, file);
  flush(dir);
  flush(path.dirname(dir));
  return kept && path.basename(kept);
}

/**
 * The key to publish with; asked before anything is copied. A first one is made without a word only while no edition with
 * a root was published: the rows of one that was can be proved with no other key.
 * @param {Map} published - publishedEditions(agentDir)
 * @throws {Error} with .code DATASET_ROW_KEY_MISSING, _DAMAGED or _UNREADABLE
 */
function saltKeyFor(agentDir, published) {
  const { key, code, message } = lookForSaltKey(agentDir);
  if (key) return key;
  if (code !== 'DATASET_ROW_KEY_MISSING' || [...published.values()].some((e) => e.rowsRoot !== undefined)) refuse(code, message);
  makeSaltKey(agentDir);
  return lookForSaltKey(agentDir).key;
}

/**
 * Refuses unless a new key may take the place of this one: the old one is missing or damaged, and no declared dataset
 * would keep the number of an edition whose rows only the old one proves. One whose file is gone (`isGone`) can't have a
 * higher number. If it is on sale, its disk may only not be there now; a retired one can be taken out.
 * @throws {Error} with .code DATASET_ROW_KEY_PRESENT, DATASET_ROW_KEY_UNREADABLE or DATASET_ROW_KEY
 */
function checkNewSaltKey(agentDir, published, datasets) {
  const { key, code, message } = lookForSaltKey(agentDir);
  if (key) refuse('DATASET_ROW_KEY_PRESENT', `${saltKeyPath(agentDir)} is there and whole, so no new one is made. Publish without --new-row-key.`);
  if (code === 'DATASET_ROW_KEY_UNREADABLE') refuse(code, message);
  const kept = datasets.map((d) => ({ ...d, last: published.get(d.id) }))
    .filter(({ last, edition, isGone }) => last && last.rowsRoot !== undefined && (isGone || edition <= last.number));
  if (kept.length > 0) {
    const ways = kept.map(({ id, last, edition, status, isGone }) => {
      if (isGone && status === 'retired') return `take "${id}" out, because its file is gone`;
      if (isGone) return `put the file of "${id}" back${edition > last.number ? '' : ` and ${toNext(last.number, `"${id}"`)}`}, or take it out`;
      return last.number < LAST_EDITION ? `raise "${id}" to "edition": ${last.number + 1}, or take it out` : toNext(last.number, `"${id}"`);
    });
    refuse('DATASET_ROW_KEY', `A new row-salt.key cannot prove the rows of an edition that is published already. First, in agent-config.json: ${ways.join('; ')}.`);
  }
}

const salt = (key, datasetId, number, index) => crypto.createHmac('sha256', key).update(`${datasetId}|${number}|${index}`).digest();

/** The salts of rows, which go to whoever buys those rows. `indexes` count from 0. Throws with .code DATASET_ROW_KEY_… */
function rowSalts(agentDir, datasetId, number, indexes) {
  const { key, code, message } = lookForSaltKey(agentDir);
  if (!key) throw Object.assign(new Error(message), { code });
  return indexes.map((index) => salt(key, datasetId, number, index));
}

// ── reading ─────────────────────────────────────────────────────────────────

/** Up to `length` bytes of an open file, from `position`. Nothing else waits for the disk. */
function readPiece(fd, length, position, fileSystem = fs) {
  const buffer = Buffer.allocUnsafe(length);
  return new Promise((resolve, reject) => {
    fileSystem.read(fd, buffer, 0, length, position, (e, n) => (e ? reject(e) : resolve(buffer.subarray(0, n))));
  });
}

/** An open file from its start, a piece at a time. It stays open. */
async function* piecesOf(fd, fileSystem) {
  for (let at = 0; ;) {
    const piece = await readPiece(fd, READ_BYTES, at, fileSystem);
    if (piece.length === 0) return;
    at += piece.length;
    yield piece;
  }
}

/** That many bytes, or fewer if the file ends before. */
function readAt(fd, length, position) {
  const bytes = Buffer.alloc(length);
  let done = 0;
  for (let n = -1; n !== 0 && done < length; done += n) n = fs.readSync(fd, bytes, done, length - done, position + done);
  return bytes.subarray(0, done);
}

/**
 * The lines of an open file, as bytes, without their line breaks: a list of those that end in each piece that is read.
 * They are cut only at \n, as in every program that reads an edition; readline also cuts at \r and at U+2028. The reading
 * ends with a line that is over MAX_LINE_BYTES.
 */
async function* lineListsIn(fd, fileSystem) {
  let start = [];
  let length = 0;
  for await (const piece of piecesOf(fd, fileSystem)) {
    const lines = [];
    let from = 0;
    for (let end = piece.indexOf(NEWLINE); end !== -1; end = piece.indexOf(NEWLINE, from)) {
      const rest = piece.subarray(from, end);
      lines.push(length === 0 ? rest : Buffer.concat([...start, rest]));
      start = [];
      length = 0;
      from = end + 1;
    }
    yield lines;
    if (from === piece.length) continue;
    start.push(piece.subarray(from));
    length += piece.length - from;
    if (length > MAX_LINE_BYTES) break;
  }
  if (length > 0) yield [Buffer.concat(start)];
}

async function* linesIn(fd) {
  for await (const lines of lineListsIn(fd)) yield* lines;
}

async function* linesOf(file) {
  const fd = fs.openSync(file, 'r');
  try { yield* linesIn(fd); } finally { fs.closeSync(fd); }
}

/** The same in lists, which is twice as fast for a file of short lines: they don't each wait for the next turn. */
async function* lineListsOf(file, fileSystem = fs) {
  const fd = fileSystem.openSync(file, 'r');
  try { yield* lineListsIn(fd, fileSystem); } finally { fileSystem.closeSync(fd); }
}

const isSpace = (byte) => byte === 0x20 || byte === 0x09 || byte === 0x0d;

function trimmed(line) {
  let from = 0;
  let to = line.length;
  while (from < to && isSpace(line[from])) from++;
  while (to > from && isSpace(line[to - 1])) to--;
  return line.subarray(from, to);
}

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const withoutBom = (bytes) => (bytes.subarray(0, 3).equals(BOM) ? bytes.subarray(3) : bytes);

/** One JSON object a line: by the file's name, or because its first two lines are that. */
function isLineFile(file, fd) {
  if (/\.(jsonl|ndjson)$/i.test(file)) return true;
  const text = withoutBom(readAt(fd, PIECE, 0)).toString('latin1');
  const lines = text.split('\n').map((l) => trimmed(Buffer.from(l, 'latin1'))).filter((l) => l.length > 0);
  return lines.length >= 2 && lines.slice(0, 2).every((l) => parseRow(l) !== null);
}

/** @yields {{at: string, line: Buffer}} the seller's rows as bytes, and where each is in the file */
async function* sellersRows({ id, file, fd, size }) {
  if (isLineFile(file, fd)) {
    let n = 0;
    for await (const raw of linesIn(fd)) {
      n++;
      const line = raw.length > MAX_LINE_BYTES ? raw : trimmed(n === 1 ? withoutBom(raw) : raw);
      if (line.length > 0) yield { at: `line ${n}`, line };
    }
    return;
  }
  if (size > MAX_DOCUMENT_BYTES) {
    refuse('DATASET_FILE_UNREADABLE', `The dataset "${id}" (${file}) is one JSON document of ${size} bytes, and one may have ${MAX_DOCUMENT_BYTES}. `
      + 'A file of one JSON object per line can be larger.');
  }
  let doc;
  try {
    doc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readAt(fd, size, 0)));
  } catch {
    refuse('DATASET_FILE_UNREADABLE', `The dataset "${id}" (${file}) is not JSON in UTF-8. A file of one JSON object per line is named .jsonl.`);
  }
  const items = Array.isArray(doc) ? doc : doc && doc.items;
  if (!Array.isArray(items)) {
    refuse('DATASET_FILE_UNREADABLE', `The dataset "${id}" (${file}) holds neither a list nor {"items": [...]}.`);
  }
  for (const [i, item] of items.entries()) yield { at: `item ${i + 1}`, line: Buffer.from(JSON.stringify(item), 'utf8') };
}

// ── writing a copy ──────────────────────────────────────────────────────────

/** A new file, written a piece at a time. One byte over `maxBytes` throws, with .code DATASET_COPY_LIMIT. */
function writer(file, maxBytes = Infinity) {
  const fd = fs.openSync(file, 'wx', 0o600);
  let waiting = [];
  let length = 0;
  let total = 0;
  const flush = () => {
    if (length > 0) fs.writeFileSync(fd, Buffer.concat(waiting));
    waiting = [];
    length = 0;
  };
  return {
    add(bytes) {
      total += bytes.length;
      if (total > maxBytes) throw Object.assign(new Error(`The copy would have more than ${maxBytes} bytes.`), { code: 'DATASET_COPY_LIMIT' });
      waiting.push(bytes);
      length += bytes.length;
      if (length >= PIECE) flush();
    },
    close() {
      try { flush(); } finally { fs.closeSync(fd); }
    },
  };
}

/**
 * The layers above the rows' leaves, which are in the file. The shared buildTree makes the same bytes, but holds the
 * leaves twice: 192 MB for 2,000,000 rows.
 */
function addLayers(file, rows, h) {
  const fd = fs.openSync(file, 'r+');
  const pair = 2 * HASH_BYTES;
  try {
    let below = 0;
    let next = rows * HASH_BYTES;
    for (const size of layerSizes(rows).slice(1)) {
      const start = next;
      for (let done = 0; done < size;) {
        const bytes = readAt(fd, Math.min(size - done, PIECE / pair) * pair, below + done * pair);
        const nodes = [];
        for (let i = 0; i < bytes.length; i += pair) nodes.push(hashPair(bytes.subarray(i, i + HASH_BYTES), bytes.subarray(i + HASH_BYTES, i + pair), h));
        next += fs.writeSync(fd, Buffer.concat(nodes), 0, nodes.length * HASH_BYTES, next);
        done += nodes.length;
      }
      below = start;
    }
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The seller's rows into `dir`. The leaves go into tree.bin at once: how many there are is known only at the end.
 * `checked`: the columns whose values must be what they are in every dataset (`source_url`, `observed_at`), `at` in seconds.
 */
async function copyRows({ source, dir, number, key, h, maxBytes, checked, at: today }) {
  const rowsFile = writer(path.join(dir, 'rows.jsonl'), maxBytes);
  const tree = writer(path.join(dir, 'tree.bin'));
  const sha = crypto.createHash('sha256');
  let rows = 0;
  let bytes = 0;
  try {
    for await (const { at, line } of sellersRows(source)) {
      const row = parseRow(line);
      if (row === null) {
        refuse('DATASET_LINE_UNREADABLE', `The dataset "${source.id}": ${at} of ${source.file} ${line.length > MAX_ROW_BYTES
          ? `is ${line.length > MAX_LINE_BYTES ? `over ${MAX_LINE_BYTES}` : line.length} bytes; a row is at most ${MAX_ROW_BYTES}. A longer text can be sold as a file.`
          : 'is not one JSON object in UTF-8.'}`);
      }
      for (const name of checked) {
        const wrong = standardFieldProblem(name, Object.hasOwn(row, name) ? row[name] : undefined, today);
        if (wrong) refuse('DATASET_FIELD_WRONG', `The dataset "${source.id}": in ${at} of ${source.file} the ${name} ${wrong}. Put it right, or leave it out of that row.`);
      }
      const ended = Buffer.concat([line, Buffer.from('\n')]);
      rowsFile.add(ended);
      sha.update(ended);
      bytes += ended.length;
      if (rows < MAX_ROOT_ROWS) tree.add(rowLeaf(line, salt(key, source.id, number, rows), h));
      rows++;
    }
  } finally {
    rowsFile.close();
    tree.close();
  }
  return { rows, bytes, sha256: sha.digest('hex') };
}

async function copyFile({ source, dir, maxBytes }) {
  const out = writer(path.join(dir, 'file.bin'), maxBytes);
  const sha = crypto.createHash('sha256');
  let bytes = 0;
  try {
    for await (const piece of piecesOf(source.fd)) {
      out.add(piece);
      sha.update(piece);
      bytes += piece.length;
    }
  } finally {
    out.close();
  }
  return { rows: 0, bytes, sha256: sha.digest('hex') };
}

/** Looks into the copy of a skill's package as its buyers do, and writes the list of its files beside it. Its fingerprint. */
function listOfPackage(dir, { id, format }) {
  const open = openPackage(fs.readFileSync(path.join(dir, 'file.bin')), { format });
  if (!open.ok) refuse('DATASET_SKILL_REFUSED', `The skill "${id}": ${open.message}`);
  fs.writeFileSync(path.join(dir, 'files.json'), open.list.text, { mode: 0o600 });
  return open.list.sha256;
}

async function hashFile(file) {
  const sha = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try { for await (const piece of piecesOf(fd)) sha.update(piece); } catch (e) {
    e.path ??= file;
    throw e;
  } finally { fs.closeSync(fd); }
  return sha.digest('hex');
}

const writeMeta = (dir, meta) => {
  const file = path.join(dir, 'meta.json');
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(meta, null, 2), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
};

/** Into its place in one step. What was there, a damaged copy or one that was never published, goes. */
function putInPlace(temp, dir) {
  const old = `${temp}-old`;
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  if (isThere(dir)) fs.renameSync(dir, old);
  fs.renameSync(temp, dir);
  fs.rmSync(old, { recursive: true, force: true });
}

/** What a stopped publish left. Only called while the publish lock is held. */
function removeTemporary(agentDir) {
  let names;
  try { names = fs.readdirSync(editionsDir(agentDir)); } catch { return; }
  for (const name of names) if (name.startsWith('.tmp-')) fs.rmSync(path.join(editionsDir(agentDir), name), { recursive: true, force: true });
}

// ── what is published ───────────────────────────────────────────────────────

/** What was logged last of each file: a door asks again for each request. */
const said = new Map();

function sayOnce(key, text, log) {
  if (said.get(key) === text) return;
  said.set(key, text);
  log(`[Datasets] ${text}`);
}

/** Why none of a catalog's datasets can be served, and what to do, or null. `v` is the validator's verdict on it. */
function catalogTrouble(agentDir, bytes, v = validateCatalog(bytes)) {
  if (v.ok) return null;
  let doc;
  try { doc = JSON.parse(bytes.toString('utf8')); } catch { doc = null; }
  const name = path.basename(agentDir);
  const isOld = isObject(doc) && Array.isArray(doc.datasets) && doc.datasets.some((d) => isObject(d) && d.edition === undefined);
  return `${isOld ? `The catalog of ${name} is from before editions` : `The catalog of ${name} is refused (${v.code}: ${v.detail})`}, so none of its datasets is served. `
    + `${isOld ? 'Give every dataset in agent-config.json an "edition" number, starting with 1, and publish again' : 'Publish it again'}: j41-dispatcher datasets publish ${name} --yes`;
}

const recordsOf = (v) => new Map(v.datasets.map((d) => [d.datasetId, d]));

/** Says once that a catalog is there and can't be read: which file it is, and what to do. */
function sayUnreadable(agentDir, e, { log = console.error } = {}) {
  if (isMissing(e)) return;
  const name = path.basename(agentDir);
  sayOnce(`${agentDir}|unreadable`, `${catalogPathFor(agentDir)} can't be read (${e.code}), so none of the datasets of ${name} is served. Look at the disk, and at who owns the file. `
    + `If it can't be mended, this makes a new one: j41-dispatcher datasets publish ${name} --yes`, log);
}

/** The records in the bytes of a published catalog, by id. Null when it is refused, which is said once. */
function catalogRecords(agentDir, bytes, { log = console.error } = {}) {
  said.delete(`${agentDir}|unreadable`);
  const v = validateCatalog(bytes);
  if (v.ok) return recordsOf(v);
  sayOnce(`${agentDir}|${toHex(hashes.sha256(bytes))}`, catalogTrouble(agentDir, bytes, v), log);
  return null;
}

/** The records of the catalog that the door serves, by id. Null when there is none, or it is refused. Throws when it can't be read. */
function publishedRecords(agentDir) {
  const bytes = readWhole(catalogPathFor(agentDir));
  if (bytes === null) return null;
  const v = validateCatalog(bytes);
  return v.ok ? recordsOf(v) : null;
}

/**
 * What editions.json says, also of datasets that the catalog no longer has.
 * @throws {Error} with .code DATASET_EDITIONS_UNREADABLE when it is there and can't be read, or was damaged: what it says
 *   isn't known then. `check` is why.
 */
function rememberedEditions(agentDir) {
  const file = editionsRecordPath(agentDir);
  const unknown = (check) => Object.assign(new Error(`${file} can't be read (${check})`), { code: 'DATASET_EDITIONS_UNREADABLE', check, path: file });
  let bytes;
  try { bytes = readWhole(file); } catch (e) { throw unknown(e.code); }
  let saved;
  try { saved = bytes && JSON.parse(bytes.toString('utf8')); } catch { throw unknown('NOT_JSON'); }
  const entries = isObject(saved) ? Object.entries(saved) : [];
  return new Map(entries.filter(([id, e]) => isDatasetId(id) && isObject(e) && isNumber(e.number)));
}

/** Errors that say nothing about the file: there was too much to do at once. The next try can read it. */
const TOO_BUSY = new Set(['EMFILE', 'ENFILE', 'EAGAIN', 'EBUSY', 'EINTR', 'ENOMEM']);

/**
 * What the two files say: {records, remembered, broken}. Throws when one can't be read. With `withoutBroken` one that is
 * broken counts as none, as if somebody had deleted it, and is in `broken` ({file, why}): so a publish can make it again.
 */
function whatIsPublished(agentDir, { withoutBroken = false } = {}) {
  const broken = [];
  const look = (read, none) => {
    try { return read(agentDir); } catch (e) {
      const why = e.check || e.code;
      if (!withoutBroken || TOO_BUSY.has(why)) throw e;
      broken.push({ file: e.path, why });
      return none;
    }
  };
  return { records: look(publishedRecords, null), remembered: look(rememberedEditions, new Map()), broken };
}

const editionOf = (record) => ({
  number: record.edition.number, date: record.edition.date, kind: record.kind, sha256: record.edition.sha256,
  rowsRoot: record.edition.rowsRoot, fieldsSha256: fieldsHash(record.fields), ...(record.kind === 'package' && { factsSha256: factsHash(record) }),
});

/**
 * The last published edition of each dataset, by id: what its number stands for from then on. editions.json is never
 * behind the catalog, unless somebody deleted it or put an old one back. Throws when one of the two can't be read.
 */
function publishedEditions(agentDir, { records, remembered } = whatIsPublished(agentDir)) {
  const out = new Map(remembered);
  for (const [id, record] of records || []) {
    if (!out.has(id) || out.get(id).number < record.edition.number) out.set(id, editionOf(record));
  }
  return out;
}

/** Of a dataset in editions.json: the editions that went off sale in the last 48 hours, `{number, since, isOver?}`. */
const offSaleOf = (entry, now) => (entry && Array.isArray(entry.offSale) ? entry.offSale : [])
  .filter((e) => isObject(e) && isNumber(e.number) && !(now().getTime() - Date.parse(e.since) >= REMEMBERED_MS));

/** Of a record, what a hire and what is sealed for it are held against, or null when the dataset isn't on sale. */
const saleOf = (record) => {
  if (!record || record.status !== 'active') return null;
  const { datasetId, kind, fields, rows, bytes, edition, pricing, wholePrice, format, filesSha256 } = record;
  return { datasetId, kind, fields, rows, bytes, edition, pricing, wholePrice, ...(kind === 'package' && { format, filesSha256 }) };
};
const sameSale = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Of a dataset in editions.json: what was on sale until something of it changed, less than `ms` ago, `{since, record, isOver?}`. */
const replacedOf = (id, entry, now, ms) => (entry && Array.isArray(entry.replaced) ? entry.replaced : [])
  .filter((e) => isObject(e) && isObject(e.record) && e.record.datasetId === id && isObject(e.record.edition) && now().getTime() - Date.parse(e.since) < ms);

/** The record of a dataset that is on sale now, in a list, or an empty one. Null without a catalog that counts. Throws when it can't be read. */
function recordsNow(agentDir, id) {
  const records = publishedRecords(agentDir);
  return records && [saleOf(records.get(id))].filter((r) => r !== null);
}

/**
 * The records of a dataset that were replaced in the 24 hours before `now`, the newest first: what could be ordered then
 * beside what is on sale. They are known for 48 hours. Throws when editions.json can't be read.
 */
const recordsBefore = (agentDir, id, { now = () => new Date() } = {}) => replacedOf(id, rememberedEditions(agentDir).get(id), now, DAY_MS).map((e) => e.record).reverse();

/**
 * The records of a dataset that a hire may name: the one on sale and those before it. A buyer signs what they saw, and
 * that may be the price of a minute ago.
 * @returns {object[]|null} null without a catalog that counts. Throws when it, or editions.json, can't be read
 */
function recordsOnSale(agentDir, id, options) {
  const onSale = recordsNow(agentDir, id);
  return onSale && [...onSale, ...recordsBefore(agentDir, id, options)];
}

/**
 * What editions.json says once these records are the catalog. Ask while the catalog before is still in its place: what
 * that one names and the new one doesn't was on sale until now, and joins its dataset's `offSale`. So does a price that
 * the new one doesn't have, in `replaced`. `isOver`: nobody can order it any more.
 */
function editionsToRemember(agentDir, records, now, known = whatIsPublished(agentDir)) {
  const out = publishedEditions(agentDir, known);
  const onSale = new Map(records.map((r) => [r.datasetId, r]));
  const before = known.records || new Map();
  const noted = (e) => (now().getTime() - Date.parse(e.since) >= DAY_MS ? { ...e, isOver: true } : e);
  for (const id of new Set([...out.keys(), ...onSale.keys()])) {
    const record = onSale.get(id);
    const was = before.has(id) ? before.get(id).edition.number : null;
    const isOver = was !== null && !(record && record.edition.number === was);
    // Neither a number that is on sale nor the one that was until now has an older time.
    const offSale = offSaleOf(out.get(id), now).filter((e) => e.number !== was && !(record && e.number === record.edition.number));
    if (isOver) offSale.push({ number: was, since: now().toISOString() });
    const [sold, sells] = [saleOf(before.get(id)), saleOf(record)];
    const replaced = replacedOf(id, out.get(id), now, REMEMBERED_MS).filter((e) => !sameSale(e.record, sold) && !sameSale(e.record, sells));
    if (sold && !sameSale(sold, sells)) replaced.push({ since: now().toISOString(), record: sold });
    out.set(id, {
      ...(record ? editionOf(record) : out.get(id)), offSale: offSale.length > 0 ? offSale.map(noted) : undefined, replaced: replaced.length > 0 ? replaced.map(noted) : undefined,
    });
  }
  return Object.fromEntries(out);
}

/**
 * editions.json when an update before this one never arrived: the chain went on naming the catalog that was sold then, so
 * what went off sale with it counts as on sale until now. What was over when it was sent stays over. `old` is what
 * editions.json said before this publish, or null.
 */
function stillOnSale(agentDir, old, now) {
  const remembered = rememberedEditions(agentDir);
  const saved = JSON.parse(old);
  const since = now().toISOString();
  const listOf = (entry, key) => (isObject(entry) && Array.isArray(entry[key]) ? entry[key].filter(isObject) : []);
  for (const [id, entry] of remembered) {
    const before = isObject(saved) ? saved[id] : null;
    /** The entries of both, once each. What the older list says counts: `isOver` there was so when the update was sent. */
    const again = (key, nameOf) => {
      const out = new Map();
      for (const e of [...listOf(entry, key), ...listOf(before, key)]) out.set(nameOf(e), e.isOver ? e : { ...e, since });
      return [...out.values()];
    };
    remembered.set(id, { ...entry, offSale: again('offSale', (e) => e.number), replaced: again('replaced', (e) => JSON.stringify(e.record)) });
  }
  return Object.fromEntries(remembered);
}

// ── reading a copy ──────────────────────────────────────────────────────────

const sizeOf = (file) => {
  const st = ifThere(() => fs.statSync(file));
  return st && st.isFile() ? st.size : -1;
};

/**
 * The copy of an edition, or null when it is missing or clearly damaged. Throws when that can't be said. Only names and
 * sizes are looked at: this runs for each question to the door.
 * @returns {null|{v, datasetId, number, date, kind, sha256, rowsRoot?, treeSha256?, rows, bytes, fields, checked?, source, at, dir,
 *   rowsFile?, file?, tree?, list?}} `rowsFile` and `tree` for rows, `file` for a file, and `file` and `list` for a skill's package
 */
function readEdition(agentDir, datasetId, number) {
  if (!isDatasetId(datasetId) || !isNumber(number)) return null;
  const dir = editionDir(agentDir, datasetId, number);
  const meta = readJson(path.join(dir, 'meta.json'));
  if (!isObject(meta) || meta.v !== 1 || meta.datasetId !== datasetId || meta.number !== number || !Array.isArray(meta.fields)) return null;
  if (meta.kind === 'file') {
    const file = path.join(dir, 'file.bin');
    return sizeOf(file) === meta.bytes ? { ...meta, dir, file } : null;
  }
  if (meta.kind === 'package') {
    const [file, list] = ['file.bin', 'files.json'].map((name) => path.join(dir, name));
    return sizeOf(file) === meta.bytes && sizeOf(list) > 0 ? { ...meta, dir, file, list } : null;
  }
  const rowsFile = path.join(dir, 'rows.jsonl');
  if (meta.kind !== 'rows' || sizeOf(rowsFile) !== meta.bytes) return null;
  if (meta.rowsRoot === undefined) return { ...meta, dir, rowsFile };
  if (!isNumber(meta.rows) || meta.rows > MAX_ROOT_ROWS) return null;
  const tree = path.join(dir, 'tree.bin');
  return sizeOf(tree) === layerSizes(meta.rows).reduce((a, b) => a + b) * HASH_BYTES ? { ...meta, dir, rowsFile, tree } : null;
}

const isSame = (copy, published) => ['number', 'kind', 'sha256', 'rowsRoot'].every((k) => copy[k] === published[k]);

const toRepair = (agentDir) => `so it is not served. Repair it: j41-dispatcher datasets publish ${path.basename(agentDir)} --yes`;
const isUnreadable = (e) => `can't be read (${e.code}), so it is not served. Look at the disk, and at who owns the folder datasets`;

/**
 * The copy of what a record of the published catalog names, or null. A copy that is missing or not that edition's is
 * said once, with the command that repairs it. One that can't be read is said too, and throws.
 */
function publishedCopy(agentDir, record, { log = console.error } = {}) {
  const { number } = record.edition;
  const key = `${agentDir}|${record.datasetId}|${number}`;
  let copy;
  try { copy = readEdition(agentDir, record.datasetId, number); } catch (e) {
    sayOnce(key, `The copy of the dataset "${record.datasetId}", edition ${number}, ${isUnreadable(e)}`, log);
    throw e;
  }
  if (copy && isSame(copy, { ...record.edition, kind: record.kind }) && copy.bytes === record.bytes) {
    said.delete(key);
    return copy;
  }
  sayOnce(key, `The copy of the dataset "${record.datasetId}", edition ${number}, is missing or damaged, ${toRepair(agentDir)}`, log);
  return null;
}

const yieldToLoop = () => new Promise((resolve) => setImmediate(resolve));

const damaged = (what) => Object.assign(new Error(what), { code: 'DATASET_COPY_DAMAGED' });

/**
 * What to throw for an error that reading a copy gave. One whose rows aren't what they should be is said once and thrown,
 * with .code DATASET_COPY_DAMAGED: part of an answer would be a wrong answer. One that is gone is thrown and not said: it
 * was there when the question came, and went off sale while the question waited. If it is still on sale, the next question
 * says it. One that can't be read may be good: it is said, and thrown as the error that it gave, with its .syscall.
 */
function copyError(rowsFile, e, log = console.error) {
  if (!e || !(e.syscall || e.code === 'DATASET_COPY_DAMAGED')) return e;
  if (e.syscall && !isMissing(e)) {
    sayOnce(rowsFile, `The copy ${rowsFile} ${isUnreadable(e)}`, log);
    return e;
  }
  // <agentDir>/datasets/editions/<id>/<number>/rows.jsonl
  if (!e.syscall) sayOnce(rowsFile, `The copy ${rowsFile} is damaged (${e.message}), ${toRepair(path.resolve(rowsFile, '../../../../..'))}`, log);
  return damaged('the copy is damaged or gone');
}

const notARow = (number) => damaged(`row ${number} is not one JSON object`);

/**
 * One pass over the rows of a copy, in their order: visit(row) for each that matches, until it returns false. The event
 * loop gets a turn every SCAN_YIELD_ROWS rows. Throws what `copyError` gives.
 */
async function scanRows(rowsFile, match, visit, { log = console.error } = {}) {
  let n = 0;
  try {
    for await (const line of linesOf(rowsFile)) {
      if (n > 0 && n % SCAN_YIELD_ROWS === 0) await yieldToLoop();
      n++;
      const row = parseRow(line);
      if (row === null) throw notARow(n);
      if (match(row) && visit(row) === false) return;
    }
  } catch (e) {
    throw copyError(rowsFile, e, log);
  }
}

/** Every byte of a copy against its hashes, and the key against its first row. */
async function isWhole(copy, key) {
  if (await hashFile(copy.rowsFile || copy.file) !== copy.sha256) return false;
  if (copy.list && await hashFile(copy.list) !== copy.filesSha256) return false;
  if (!copy.tree) return true;
  if (await hashFile(copy.tree) !== copy.treeSha256) return false;
  for await (const line of linesOf(copy.rowsFile)) {
    const fd = fs.openSync(copy.tree, 'r');
    try {
      return readAt(fd, HASH_BYTES, 0).equals(rowLeaf(line, salt(key, copy.datasetId, copy.number, 0), hashes));
    } finally {
      fs.closeSync(fd);
    }
  }
  return false;
}

// ── making an edition ───────────────────────────────────────────────────────

const sourceOf = (file, st) => ({ path: file, size: st.size, mtimeMs: st.mtimeMs, ino: st.ino });
const sameSource = (a, b) => isObject(a) && ['path', 'size', 'mtimeMs', 'ino'].every((k) => a[k] === b[k]);

/**
 * The published copy of a retired dataset, which can do without its file: nobody buys it any more. For any other dataset
 * without its file this refuses, and says what the seller can do.
 * @param {object|undefined} last - what publishedEditions has of it
 */
function copyWithoutFile(agentDir, { id, edition, status }, last, file) {
  const copy = last ? readEdition(agentDir, id, last.number) : null;
  const hasCopy = copy !== null && isSame(copy, last);
  if (hasCopy && status === 'retired' && edition === last.number) return copy;
  return refuse('DATASET_FILE_MISSING', `The dataset "${id}" names the file ${file}, which does not exist or cannot be read. Put the file back, or ${hasCopy
    ? `take the dataset off sale with "status": "retired" and "edition": ${last.number}: its copy is then published as it is.`
    : 'take the dataset out of agent-config.json.'}`);
}

/**
 * The copy of `dataset.edition`, made from the seller's file, or the one that is there if the file hasn't changed. A
 * published number stands for one content and one set of fields: another is refused before anything is replaced. The date
 * is the day the number was first published; one that isn't published yet is dated today. A retired dataset whose file is
 * gone keeps its published copy.
 *
 * Run it while holding the publish lock, and never in the process that serves: 1,000,000 rows keep it busy for
 * 10 to 30 s.
 * @param {object} o
 * @param {{id: string, kind: string, edition: number, fields: object[]}} o.dataset - from readDatasetsConfig
 * @param {Map} [o.published] - publishedEditions(agentDir), when many are made
 * @param {number} [o.maxBytes] - a copy with more stops there, with .code DATASET_COPY_LIMIT; one that is there already is returned
 * @returns {Promise<object>} what readEdition gives
 * @throws {Error} with .code: DATASET_FILE_MISSING, _FILE_UNREADABLE, _FILE_CHANGED, _LINE_UNREADABLE, _EDITION_LOWER,
 *   _EDITION_CHANGED_FILE, _FIELD_WRONG, _SKILL_REFUSED, and those of saltKeyFor
 */
async function buildEdition({ agentDir, dataset, sourceFile = dataset.file, now = () => new Date(), published = publishedEditions(agentDir), maxBytes }) {
  const { id, kind, edition: number, fields } = dataset;
  const last = published.get(id);
  if (last && number < last.number) {
    refuse('DATASET_EDITION_LOWER', `The dataset "${id}" has edition ${number} in agent-config.json, but edition ${last.number} is published already. `
      + `For the same file, set "edition": ${last.number}. For another, ${toNext(last.number)}.`);
  }
  const same = last && last.number === number ? last : null;
  const useNext = `A number stands for one content: in agent-config.json, ${toNext(number)}.`;
  if (same && (same.kind !== kind || same.fieldsSha256 !== fieldsHash(fields))) {
    refuse('DATASET_EDITION_CHANGED_FILE', `The ${same.kind !== kind ? 'kind' : 'fields'} of "${id}" changed since edition ${number} was published. ${useNext}`);
  }
  const at = now().toISOString();
  if (same && same.factsSha256 !== (kind === 'package' ? factsHash(dataset) : undefined)) {
    refuse('DATASET_EDITION_CHANGED_FILE', `What "${id}" says of its needs, its licence or its format changed since edition ${number} was published. ${useNext}`);
  }
  // Only a new edition is held to it: one that is published already stays for sale as it is.
  const checked = same || kind !== 'rows' ? [] : fields.filter(isStandardField).map((f) => f.name);
  const finished = { fields, date: same ? same.date : at.slice(0, 10), ...(checked.length > 0 && { checked }) };

  let fd;
  try { fd = fs.openSync(sourceFile, 'r'); } catch { fd = null; }
  let temp = null;
  try {
    const st = fd === null ? null : fs.fstatSync(fd);
    const source = st && st.isFile() ? sourceOf(sourceFile, st) : null;
    if (!source) copyWithoutFile(agentDir, dataset, last, sourceFile);
    const key = saltKeyFor(agentDir, published);

    /** The copy that is there, if it is whole and what was published: with today's facts about it. */
    let there = null;
    let usable = false;
    try {
      there = readEdition(agentDir, id, number);
      usable = there && there.kind === kind && (!same || isSame(there, same)) && await isWhole(there, key);
    } catch (e) {
      // One that can't be read is made again, and must have the published content. Without its file it can't be.
      if (!source) throw e;
    }
    const use = () => {
      const { dir, rowsFile, file, tree, list, ...meta } = there;
      const next = { ...meta, ...finished, source: source || meta.source, at: same ? meta.at : at };
      if (JSON.stringify({ ...next, at: meta.at }) !== JSON.stringify(meta)) writeMeta(dir, next);
      return readEdition(agentDir, id, number);
    };
    // A preview may have copied it before the fields were named that are looked at.
    const isChecked = checked.every((name) => there?.checked?.includes(name));
    if (usable && (!source || (isChecked && sameSource(there.source, source)))) return use();
    if (!source) {
      refuse('DATASET_FILE_MISSING', `The file of the retired dataset "${id}" (${sourceFile}) is gone, and its copy of edition ${number} is damaged or was made with another row-salt.key. `
        + 'Put the file back, or take the dataset out of agent-config.json.');
    }

    temp = path.join(editionsDir(agentDir), `.tmp-${id}-${number}-${process.pid}-${crypto.randomBytes(4).toString('hex')}`);
    fs.mkdirSync(temp, { recursive: true, mode: 0o700 });
    const h = await treeHashes();
    const copied = kind !== 'rows'
      ? await copyFile({ source: { fd }, dir: temp, maxBytes })
      : await copyRows({ source: { id, file: sourceFile, fd, size: st.size }, dir: temp, number, key, h, maxBytes, checked, at: Math.floor(Date.parse(at) / 1000) });
    if (!sameSource(sourceOf(sourceFile, fs.fstatSync(fd)), source)) {
      refuse('DATASET_FILE_CHANGED', `The file of "${id}" (${sourceFile}) changed while it was read. Publish again when it is finished.`);
    }
    if (same && copied.sha256 !== same.sha256) {
      refuse('DATASET_EDITION_CHANGED_FILE', `The file of "${id}" (${sourceFile}) changed since edition ${number} was published. ${useNext}`);
    }
    if (usable && copied.sha256 === there.sha256) return use();

    if (kind === 'package') copied.filesSha256 = listOfPackage(temp, dataset);
    const treeFile = path.join(temp, 'tree.bin');
    if (kind === 'rows' && copied.rows >= 1 && copied.rows <= MAX_ROOT_ROWS) {
      addLayers(treeFile, copied.rows, h);
      const tree = fs.readFileSync(treeFile);
      copied.rowsRoot = toHex(treeRoot(tree, copied.rows, h));
      copied.treeSha256 = toHex(h.sha256(tree));
    } else {
      fs.rmSync(treeFile, { force: true });
    }
    if (same && copied.rowsRoot !== same.rowsRoot) {
      refuse('DATASET_ROW_KEY', `${saltKeyPath(agentDir)} is not the key that edition ${number} of "${id}" was published with, so its rows can no longer be proved. `
        + `Put the key back from a backup and publish again. If it is lost: in agent-config.json, ${toNext(number)}.`);
    }
    writeMeta(temp, { v: 1, datasetId: id, number, kind, ...copied, ...finished, source, at });
    putInPlace(temp, editionDir(agentDir, id, number));
    return readEdition(agentDir, id, number);
  } finally {
    if (fd !== null) fs.closeSync(fd);
    if (temp) fs.rmSync(temp, { recursive: true, force: true });
  }
}

// ── pruning ─────────────────────────────────────────────────────────────────

/**
 * Delete the editions that nobody needs: all but the one on sale, each that went off sale for 48 hours from then, and
 * those in `keep`.
 * Without a catalog that can be read, nothing is known to be unneeded. Nor for 48 hours after a broken one, or a broken
 * editions.json, was put aside: what went off sale before that isn't known. Run it while holding the publish lock.
 * @param {{keep?: {datasetId: string, number: number}[], now?: () => Date}} [o]
 * @returns {{datasetId: string, number: number}[]} what was deleted
 */
function pruneEditions(agentDir, { keep = [], now = () => new Date() } = {}) {
  const { records, remembered } = whatIsPublished(agentDir);
  if (!records) return [];
  const names = fs.readdirSync(path.dirname(editionsRecordPath(agentDir)));
  if (names.some((name) => now().getTime() - asideAt(name) < REMEMBERED_MS)) return [];
  const folders = (dir) => {
    try { return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return []; }
  };
  const gone = [];
  for (const id of folders(editionsDir(agentDir)).filter(isDatasetId)) {
    const numbers = folders(path.join(editionsDir(agentDir), id)).filter((n) => /^[1-9]\d*$/.test(n)).map(Number).filter(isNumber);
    const record = records.get(id);
    const offSale = offSaleOf(remembered.get(id), now);
    for (const number of numbers.sort((a, b) => a - b)) {
      if (record && record.edition.number === number) continue;
      if (offSale.some((e) => e.number === number)) continue;
      if (keep.some((k) => k.datasetId === id && k.number === number)) continue;
      fs.rmSync(editionDir(agentDir, id, number), { recursive: true, force: true });
      gone.push({ datasetId: id, number });
    }
  }
  return gone;
}

/** Deletes what killed publishes left beside the catalog, after a day, and the broken files that were put aside, after 30. */
function removeLeftovers(agentDir, now) {
  const dir = path.dirname(editionsRecordPath(agentDir));
  for (const { name } of fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile())) {
    const file = path.join(dir, name);
    const isPast = HALF_WRITTEN.test(name) ? now().getTime() - fs.statSync(file).mtimeMs > DAY_MS : now().getTime() - asideAt(name) > ASIDE_MS;
    if (isPast) fs.rmSync(file, { force: true });
  }
}

module.exports = {
  editionDir, buildEdition, readEdition, publishedCopy, copyWithoutFile, whatIsPublished, publishedEditions, editionsToRemember, stillOnSale, editionsRecordPath,
  recordsOnSale, recordsNow, recordsBefore,
  ifThere, isThere, toNext, rowSalts, checkNewSaltKey, makeSaltKey, saltKeyPath, pruneEditions, removeLeftovers, asideName, removeTemporary, linesOf, scanRows, SCAN_YIELD_ROWS,
  sameSource, sourceOf, fieldsHash, catalogRecords, catalogTrouble, sayUnreadable, lineListsOf, readPiece, yieldToLoop, copyError, damaged, notARow,
};
