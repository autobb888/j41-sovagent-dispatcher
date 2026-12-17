'use strict';
/**
 * What the answer to a hire does with the disk, and the sealing itself. dataset-sale-seller.js starts this file as a
 * thread for each piece of work, {what, ...}, and gets one answer.
 *
 * - Sealing 100 MB takes seconds, and a file is on the disk when the disk says so. Neither may hold up the thread that
 *   serves everything else.
 * - Files are read and written here with the calls that wait for the disk. They keep this thread, and none of the four
 *   that Node has for all the files and names of the program.
 * - It never gets the seller's key. Of the key for the rows' salts, only the salts of the bought rows go further, sealed.
 * - Of an error only its code goes back, and which file it was: some texts quote what was read.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { parentPort, workerData } = require('node:worker_threads');

const HASH_BYTES = 32;
const READ_BYTES = 1024 * 1024;
const LINE_BREAK = 0x0a;
/** For the sale's own file, and for what a disk loses between files. */
const ROOM_BESIDE = 1024 * 1024;

const failure = (code, more) => Object.assign(new Error(code), { code, ...more });
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

// ── files ───────────────────────────────────────────────────────────────────

/** Opens a file or folder for `work`, and closes it whatever happens. An error names it: one from a bad sector doesn't by itself. */
function withFile(file, flags, work) {
  const fd = fs.openSync(file, flags, 0o600);
  try { return work(fd); } catch (e) {
    if (e.syscall) e.path ??= file;
    throw e;
  } finally { fs.closeSync(fd); }
}

/** A folder's names, on the disk itself. */
const flushFolder = (folder) => withFile(folder, 'r', fs.fsyncSync);

/** A whole file, on the disk itself. */
function write(file, content, flags) {
  withFile(file, flags, (fd) => {
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
  });
}

/** The bytes of a file of this size and sha256, or null if it isn't that. */
function readWhole(file, size, hash) {
  // A block of their own, to be handed to another thread. Where the file is too short they are zeros, and the hash is another.
  const bytes = new Uint8Array(size);
  withFile(file, 'r', (fd) => {
    let at = 0;
    for (let n = -1; n !== 0 && at < size; at += n) n = fs.readSync(fd, bytes, at, size - at, at);
  });
  return sha256(bytes) === hash ? bytes : null;
}

function hashOfFile({ file }) {
  const hash = crypto.createHash('sha256');
  const piece = Buffer.allocUnsafe(READ_BYTES);
  return withFile(file, 'r', (fd) => {
    for (let n; (n = fs.readSync(fd, piece, 0, READ_BYTES, null)) > 0;) hash.update(piece.subarray(0, n));
    return hash.digest('hex');
  });
}

/** Deletes what is in a folder. The folder stays: it says that the sale is open. */
function empty(folder) {
  for (const name of fs.readdirSync(folder)) fs.rmSync(path.join(folder, name), { recursive: true, force: true });
}

/** Cleans up after a failure. That one counts, and not what goes wrong here. */
function cleanUp(work) {
  try { work(); } catch { /* the next try does it */ }
}

/** A file in the place of the one before it, on the disk itself. */
function replace(file, text) {
  const next = `${file}.tmp`;
  try {
    write(next, text, 'w');
    fs.renameSync(next, file);
  } catch (e) {
    cleanUp(() => fs.rmSync(next, { force: true }));
    throw e;
  }
  flushFolder(path.dirname(file));
}

const isFull = (e) => e.code === 'ENOSPC' || e.code === 'EDQUOT';

/**
 * The sale's file, so that a program that is killed the next moment finds it. `hadParts`, `needsParts`: the parts in the
 * folder count by the file as it is, and by what is written now. Where they don't count they go, also to make room.
 */
function save({ file, text, folder, hadParts, needsParts, isDone }) {
  const made = fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (made) flushFolder(path.dirname(made));
  try { replace(file, text); } catch (e) {
    const helps = !needsParts && isFull(e);
    if (hadParts && !helps) throw e;
    cleanUp(() => empty(folder));
    if (!helps) throw e;
    replace(file, text);
  }
  if (isDone) fs.rmSync(folder, { recursive: true, force: true });
  else if (!needsParts) empty(folder);
}

// ── sealing ─────────────────────────────────────────────────────────────────

const verusLib = () => require('@junction41/sovagent-sdk/dist/crypto/seal-v2/verus-lib.js').sharedVerusLib();

/** Can anything be sealed to this address? If not even to one that was made here, the library is at fault and it throws. */
async function canSealTo({ address }) {
  const { sealPart, fromHex } = require('@junction41/sovagent-sdk/sovdata');
  const lib = await verusLib();
  const aByte = Uint8Array.of(0);
  sealPart(lib, lib.zGetEncryptionAddress(crypto.randomBytes(32), crypto.randomBytes(20), crypto.randomBytes(20), 1).address, aByte);
  try {
    sealPart(lib, fromHex(address), aByte);
    return true;
  } catch {
    return false;
  }
}

/** For linesOfPicks: fs.read, but waiting for the disk by itself. */
const HERE = {
  openSync: fs.openSync,
  closeSync: fs.closeSync,
  read(fd, buffer, offset, length, position, done) {
    let n;
    try { n = fs.readSync(fd, buffer, offset, length, position); } catch (e) { done(e); return; }
    done(null, n);
  },
};

/** The bought rows, each with its line break, in the order of the answer. */
async function boughtRows(copy, picks, size) {
  const { linesOfPicks } = require('./dataset-question');
  const content = new Uint8Array(size);
  let at = 0;
  for await (const line of linesOfPicks(copy, picks, { fileSystem: HERE, log: () => {} })) {
    content.set(line, at);
    at += line.length;
    content[at++] = LINE_BREAK;
  }
  return content;
}

/** The proof that these rows are in the edition or, for an edition without a root, only their numbers. */
function proofOf({ agentDir, copy, picks, contentSalt, h }) {
  const { encodeProof, proveRows, layerSizes } = require('@junction41/sovagent-sdk/sovdata');
  const indexes = picks.map((p) => p.index);
  if (!copy.rowsRoot) return encodeProof({ contentSalt, rowsInEdition: 0, indexes, salts: [], hashes: [] });
  const salts = require('./dataset-editions').rowSalts(agentDir, copy.datasetId, copy.number, indexes);
  const starts = [0]; // of each layer in tree.bin
  for (const size of layerSizes(copy.rows)) starts.push(starts.at(-1) + size);
  const hashes = withFile(copy.tree, 'r', (tree) => proveRows((layer, i) => {
    const node = new Uint8Array(HASH_BYTES);
    fs.readSync(tree, node, 0, HASH_BYTES, (starts[layer] + i) * HASH_BYTES);
    return node;
  }, copy.rows, [...indexes].sort((a, b) => a - b), h));
  return encodeProof({ contentSalt, rowsInEdition: copy.rows, indexes, salts, hashes });
}

/** What goes into the parts. Refuses a copy that isn't the edition that was sold. */
async function contentOf({ agentDir, copy, picks, h }, { terms, bytes }) {
  if (terms.buy === 'whole') {
    const content = readWhole(copy.rowsFile || copy.file, bytes, terms.editionSha256);
    if (!content) throw failure('DATASET_COPY_DAMAGED');
    return { content, contentSalt: null };
  }
  const content = await boughtRows(copy, picks, bytes);
  // With a root, the proof shows that each row is of the edition. Without one, only the whole copy can show it.
  if (!copy.rowsRoot && hashOfFile({ file: copy.rowsFile }) !== terms.editionSha256) throw failure('DATASET_COPY_DAMAGED');
  const contentSalt = new Uint8Array(crypto.randomBytes(HASH_BYTES));
  return { content, contentSalt, proof: proofOf({ agentDir, copy, picks, contentSalt, h }) };
}

/** Is there room for so many bytes? A disk that doesn't say it is found to be full when they are written. */
function checkRoom(folder, bytes) {
  let disk = null;
  try { disk = fs.statfsSync(folder); } catch { /* not every one can be asked */ }
  if (disk && disk.blocks > 0 && disk.bavail * disk.bsize < bytes + ROOM_BESIDE) throw failure('ENOSPC');
}

/**
 * Seals what was bought, writes the parts as <folder>/<number>, and returns the manifest: only when the check that the
 * buyer's program makes has passed on the very bytes that were sealed, and when the parts have been read back.
 */
async function sealInto(folder, { order, record, ...from }) {
  const { sealDelivery, contentHash, checkManifest, checkContent, fromHex } = require('@junction41/sovagent-sdk/sovdata');
  const h = await require('./sovdata-hashes').treeHashes();
  const { terms, termsHash, jobHash, rows, bytes } = order;

  const { content, contentSalt, proof } = await contentOf({ ...from, h }, order);
  checkRoom(folder, content.length + (proof ? proof.length : 0));
  const { parts, list } = sealDelivery(await verusLib(), { address: fromHex(terms.sealTo), content, proof }, h);
  const { dataset, edition, editionSha256, buy, sealTo } = terms;
  const checked = checkManifest({
    v: 1, job: jobHash, terms: termsHash, dataset, edition, editionSha256, buy, sealTo, rows, bytes, content: contentHash(content, contentSalt, h), parts: list,
  }, order);
  if (!checked.ok) throw failure('SALE_SELF_CHECK_FAILED', { check: checked.code });
  const { ok, failures } = checkContent({ terms, record, manifest: checked.manifest, content, proof }, h);
  if (!ok) throw failure('SALE_SELF_CHECK_FAILED', { check: failures[0].code });

  parts.forEach((part, i) => write(path.join(folder, String(i + 1)), part, 'wx'));
  flushFolder(folder);
  list.forEach((part, i) => readPart({ folder, no: i + 1, part }));
  return checked.manifest;
}

/** A sealing that fails leaves nothing on the disk. */
async function seal({ folder, ...task }) {
  fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
  empty(folder); // what a try that was killed left
  try { return await sealInto(folder, task); } catch (e) {
    cleanUp(() => empty(folder));
    throw e;
  }
}

/** A part as it was written, or SALE_PART_DAMAGED. `part` is its entry in the manifest. */
function readPart({ folder, no, part }) {
  let bytes = null;
  try { bytes = readWhole(path.join(folder, String(no)), part.bytes, part.sha256); } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  if (!bytes) throw failure('SALE_PART_DAMAGED');
  return bytes;
}

// ── the thread ──────────────────────────────────────────────────────────────

/** The files of sales that are long done. There may be many to read. */
function deletePast({ agentDir, now }) {
  const { deletePastSales } = require('./dataset-sale-files');
  return deletePastSales(agentDir, new Date(now));
}

const WORK = { save, canSealTo, seal, readPart, hashOfFile, deletePast };

async function main({ what, ...task }) {
  try {
    const answer = await WORK[what](task);
    parentPort.postMessage({ answer }, answer instanceof Uint8Array ? [answer.buffer] : []);
  } catch (e) {
    parentPort.postMessage({ failed: { code: e.code, syscall: e.syscall, path: e.path, check: e.check } });
  }
}

main(workerData);
