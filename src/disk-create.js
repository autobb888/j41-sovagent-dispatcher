'use strict';
/** Apart from disk-files.js, which is in the job image too: in a container no hard link can be made. */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { cleanUp, flushFolder, write } = require('./disk-files');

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

module.exports = { create };
