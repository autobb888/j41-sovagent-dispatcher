'use strict';
/**
 * Small files that must be right after a crash. A call that writes returns when the disk itself has the file, so it holds
 * up its thread for as long as the disk takes. An error names its file: one from a bad sector doesn't by itself.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

/** Nothing has that name. Every other error says nothing about the file: it may be good, and be read in an hour. */
const isMissing = (e) => e.code === 'ENOENT' || e.code === 'ENOTDIR';

/** What `look` finds, or null where nothing has that name. Throws when it can't be said. */
function ifThere(look) {
  try { return look(); } catch (e) {
    if (isMissing(e)) return null;
    throw e;
  }
}

/** Opens a file or folder for `work`, and closes it whatever happens. */
function withFile(file, flags, work) {
  const fd = fs.openSync(file, flags, 0o600);
  try { return work(fd); } catch (e) {
    if (e.syscall) e.path ??= file;
    throw e;
  } finally { fs.closeSync(fd); }
}

/** A folder's names, on the disk itself. */
const flushFolder = (folder) => withFile(folder, 'r', fs.fsyncSync);

/** A folder, only for its owner, with those above it. */
function makeFolder(folder) {
  const made = fs.mkdirSync(folder, { recursive: true, mode: 0o700 }); // the first of those that were missing
  for (let at = path.resolve(folder); made && at.startsWith(path.resolve(made)); at = path.dirname(at)) flushFolder(path.dirname(at));
}

/** A whole file, on the disk itself. */
function write(file, content, flags) {
  withFile(file, flags, (fd) => {
    fs.writeFileSync(fd, content);
    fs.fsyncSync(fd);
  });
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

/** A file that is whole from its first moment, on the disk itself. False if there is one: that one stays. */
function create(file, text) {
  const next = `${file}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    write(next, text, 'wx');
    fs.linkSync(next, file);
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    return false;
  } finally { cleanUp(() => fs.rmSync(next, { force: true })); }
  flushFolder(path.dirname(file));
  return true;
}

module.exports = { isMissing, ifThere, withFile, flushFolder, makeFolder, write, cleanUp, replace, create };
