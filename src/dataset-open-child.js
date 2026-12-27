'use strict';
/**
 * Opens data that was bought, checks it, and puts it into the person's folder. dataset-sale-open.js starts this file as a
 * program of its own for each piece of work, {what, ...}, and reads what it says: a line of JSON for each thing.
 *
 * - What came is a stranger's. A line of it can stop JSON.parse for minutes, or take all the memory there is. Then this
 *   program is stopped or dies, and nothing else with it.
 * - The key comes over its input, so it is in no list of programs.
 * - Only codes, numbers and the check's own words go back, never anything that was read.
 * - Who started it may be killed, and couldn't stop it then. So it looks after that itself.
 */
const fs = require('node:fs');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { withFile, flushFolder, cleanUp } = require('./disk-files');

const failure = (code, more) => Object.assign(new Error(code), { code, ...more });
const tell = (message) => fs.writeSync(1, `${JSON.stringify(message)}\n`);

/** A thread of its own, because nothing else here gets a turn while a line is read. */
function endWithParent() {
  const watch = `const { ppid } = process; setInterval(() => { if (process.ppid !== ppid) process.kill(process.pid, 'SIGKILL'); }, 500);`;
  new Worker(watch, { eval: true }).unref();
}

// ── opening ─────────────────────────────────────────────────────────────────

const sovdata = () => require('@junction41/sovagent-sdk/sovdata');
const verusLib = () => require('@junction41/sovagent-sdk/dist/crypto/seal-v2/verus-lib.js').sharedVerusLib();

/** A part as it was fetched. It was right when it came, so another one now is this computer's doing. */
function readPart(folder, no, { bytes: size, sha256 }) {
  const { hashes } = require('./sovdata-hashes');
  const bytes = new Uint8Array(size);
  withFile(path.join(folder, String(no)), 'r', (fd) => {
    let at = 0;
    for (let n = -1; n !== 0 && at < size; at += n) n = fs.readSync(fd, bytes, at, size - at, at);
  });
  if (sovdata().toHex(hashes.sha256(bytes)) !== sha256) throw failure('PART_CHANGED', { part: no });
  return bytes;
}

/**
 * Opens everything, checks it against what was ordered, and saves it: first as it came, and then in the other form that the
 * person wants, if they want one. Nothing that goes wrong with that one takes away what is saved by then.
 * @param {object[]} task.forms - {format, name, temp}
 * @returns {{opens: false}|{failures: object[]}|{}}
 */
async function check({ folder, ivk, manifest, terms, record, out, forms }) {
  const { openDelivery, checkContent, fromHex, SealError } = sovdata();
  const h = await require('./sovdata-hashes').treeHashes();
  const lib = await verusLib();
  let opened;
  try {
    opened = openDelivery(lib, fromHex(ivk), manifest, manifest.parts.map((part, i) => readPart(folder, i + 1, part)), h);
  } catch (e) {
    if (e instanceof SealError) return { opens: false };
    throw e;
  }
  const { ok, rows, failures } = checkContent({ terms, record, manifest, ...opened }, h, { packageFault: require('@junction41/sovagent-sdk/sovskills').packageFault });
  if (!ok) return { failures };
  tell({ rows });
  const [asItCame, other] = forms;
  tell({ saved: saveAs(opened.content, { out, record, ...asItCame }) });
  if (other) tell({ other: saveAs(opened.content, { out, record, ...other }) });
  return {};
}

/**
 * Does this part open, with nothing else in memory? It is the seller's fault only if it doesn't, and one of the same size
 * that is made here does: the library says the same when there is no memory left for it.
 */
async function openAlone({ folder, ivk, manifest, no }) {
  const { openPart, sealPart, fromHex, SealError, MAX_PART_CONTENT } = sovdata();
  const lib = await verusLib();
  const key = fromHex(ivk);
  const part = manifest.parts[no - 1];
  try {
    openPart(lib, key, readPart(folder, no, part));
    return { opens: true };
  } catch (e) {
    if (!(e instanceof SealError)) throw e;
  }
  try { openPart(lib, key, sealPart(lib, fromHex(manifest.sealTo), new Uint8Array(Math.min(part.bytes, MAX_PART_CONTENT)))); } catch { throw failure('CANT_OPEN_HERE'); }
  return { opens: false };
}

// ── the person's folder ─────────────────────────────────────────────────────

/** Is this file these pieces, and nothing else? Never one that is only a link to it. */
function isSame(file, pieces) {
  if (!fs.lstatSync(file).isFile()) return false;
  return withFile(file, 'r', (fd) => {
    for (const piece of pieces) {
      const there = Buffer.alloc(piece.length);
      let at = 0;
      for (let n = -1; n !== 0 && at < piece.length; at += n) n = fs.readSync(fd, there, at, piece.length - at, null);
      if (!there.equals(piece)) return false;
    }
    return fs.readSync(fd, Buffer.alloc(1), 0, 1, null) === 0;
  });
}

/** Gives a whole file its name. False if something has it: that stays. Not every disk has links, as a USB stick: there it is looked first. */
function giveName(temp, file) {
  try { fs.linkSync(temp, file); } catch (e) {
    if (e.code === 'EEXIST') return false;
    if (!['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS'].includes(e.code)) throw e;
    if (fs.lstatSync(file, { throwIfNoEntry: false })) return false;
    fs.renameSync(temp, file);
  }
  return true;
}

/** @returns {{bytes: number, hasApostrophe?: boolean, wasThere?: boolean}} */
function saveAs(content, { out, name, temp, format, record }) {
  const { textOf } = require('./dataset-save-as');
  const file = path.join(out, name);
  const about = {};
  const pieces = () => textOf(format, content, record, about);
  const next = path.join(out, temp);
  let bytes = 0;
  try {
    withFile(next, 'wx', (fd) => {
      for (const piece of pieces()) {
        fs.writeFileSync(fd, piece);
        bytes += piece.length;
      }
      fs.fsyncSync(fd);
    });
    if (!giveName(next, file)) {
      if (!isSame(file, pieces())) throw failure('FILE_EXISTS');
      about.wasThere = true;
    }
  } finally { cleanUp(() => fs.rmSync(next, { force: true })); }
  flushFolder(out);
  return { bytes, ...about };
}

// ── the program ─────────────────────────────────────────────────────────────

const WORK = { check, openAlone };

async function main() {
  endWithParent();
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  const { what, ...task } = JSON.parse(Buffer.concat(chunks).toString());
  try { tell({ done: await WORK[what](task) }); } catch (e) {
    tell({ failed: { code: e.code || e.name, syscall: e.syscall, path: e.path, part: e.part, row: e.row } });
  }
  process.exit(0);
}

main();
