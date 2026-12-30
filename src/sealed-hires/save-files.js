'use strict';
/**
 * Puts the files and the words of a delivery into the folder that a person or a program named. A file arrives under a number (files.js); here it gets a
 * name that can be read. That name was made up by the other side, so only letters, digits and a few marks of it are kept, it never
 * leaves the folder, and it never takes the place of a file that is there and is another one.
 */
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { makeFolder } = require('../disk-files');
const { HireError, codeOf, sentenceOf } = require('./errors');
const { isLater } = require('./later');
const { CHECKS, HELD } = require('./look-at');
const { plain } = require('./show');

const NAME_MAX = 120;

/** What of a file's name may be a name here. Never empty, never hidden. */
function nameOf(name, stored) {
  const is = String(name ?? '').normalize('NFC').replace(/[^\p{L}\p{N}._ -]/gu, '_').replace(/^[._ -]+/, '').slice(-NAME_MAX).replace(/^[._ -]+|[. ]+$/g, '');
  return is || stored;
}

function isSame(a, b) {
  const [x, y] = [fs.openSync(a, 'r'), fs.openSync(b, 'r')];
  try {
    if (fs.fstatSync(x).size !== fs.fstatSync(y).size) return false;
    const [p, q] = [Buffer.alloc(1 << 20), Buffer.alloc(1 << 20)];
    for (let n; (n = fs.readSync(x, p, 0, p.length, null)) > 0;) {
      if (fs.readSync(y, q, 0, n, null) !== n || !p.subarray(0, n).equals(q.subarray(0, n))) return false;
    }
    return true;
  } finally { fs.closeSync(x); fs.closeSync(y); }
}

/** A disk that has no second name for a file, like FAT, or one that another user owns. */
const NO_LINK = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EMLINK', 'EXDEV', 'EACCES', 'EINVAL']);
/** `from` gets the name `to`, only if nothing has it. Throws EEXIST where something does. */
function putAt(from, to) {
  try { fs.linkSync(from, to); } catch (e) {
    if (!NO_LINK.has(e.code)) throw e;
    fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL); // a rename would take the place of what is there
  }
}

/** Moves `from` to a name of its own in `into`. Gives the path. */
function place(from, into, { name, stored }) {
  const good = nameOf(name, stored);
  for (const n of [good, `${stored.slice(0, 8)}-${good}`, stored]) {
    const to = path.join(into, n);
    if (to === from) return from;
    try { putAt(from, to); } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (!fs.lstatSync(to).isFile() || !isSame(from, to)) continue;
    }
    fs.rmSync(from);
    return to;
  }
  return from;
}

function folder(into) {
  const root = path.resolve(into);
  try { makeFolder(root); } catch (e) { throw new HireError('HIRE_VALUE', { field: 'out', why: codeOf(e) }); }
  return root;
}
async function hashOf(file) {
  const hash = createHash('sha256');
  await pipeline(fs.createReadStream(file), hash);
  return hash.digest('hex');
}

/** The words of a delivery, as a file with this name beside its files. Gives { name, bytes, sha256, path }. */
async function saveText(text, into, name) {
  const root = folder(into);
  const sha256 = createHash('sha256').update(text).digest('hex');
  const from = path.join(root, `.${sha256.slice(0, 16)}-${process.pid}`);
  fs.writeFileSync(from, text, { mode: 0o600 });
  return { name, bytes: Buffer.byteLength(text), sha256, path: place(from, root, { name, stored: sha256.slice(0, 32) }) };
}

/**
 * Gets these files of a hire into `into`. One that can't be had doesn't hold up the others: it comes with its `code`.
 * @returns {Promise<{name: string, type: string|null, bytes: number, stored: string, path: string|null, sha256: string|null, code: string|null, check?: string, sentence?: string, retryable?: true}[]>}
 */
async function saveFiles(hire, files, into) {
  const root = files.length ? folder(into) : null;
  const saved = [];
  for (const { stored, name, type = null, size, ...rest } of files) {
    const is = { name, type, bytes: size, stored };
    try {
      const got = await hire.getFile({ file: { stored, name, type, size, ...rest }, into: root });
      const file = place(got.path, root, { name, stored });
      saved.push({ ...is, path: file, sha256: await hashOf(file), code: null, ...(got.check ? { check: got.check } : {}) });
    } catch (e) { saved.push({ ...is, path: null, sha256: null, code: codeOf(e), sentence: sentenceOf(e), ...(isLater(e) && { retryable: true }) }); }
  }
  return saved;
}

/** What became of one, for a person of this side. `jobId`: of the hire, for the command that lets a file through. */
function savedLines(f, jobId) {
  if (f.path) return [`Saved ${f.path}`, ...(Object.hasOwn(CHECKS, String(f.check)) ? [`   About it: ${CHECKS[f.check]}.`] : [])];
  return [`⚠️  ${plain(f.name)}: ${f.sentence}`, ...(HELD.has(f.code) || f.code === 'SOVGUARD_NOT_CHECKED' ? [`   Let it through all the same: j41-dispatcher sealed allow ${jobId} --message ${f.stored}`] : [])];
}

module.exports = { saveFiles, savedLines, saveText, nameOf };
