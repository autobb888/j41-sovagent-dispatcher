'use strict';
/**
 * Final review lane B, M1: writes that must survive a power loss, not only a process crash.
 *
 * A payment intent and a refund marker are written BEFORE money moves; a rerun that does not find
 * them pays again. rename() and link() order the name, not the data: after a host crash inside the
 * kernel's writeback window, the file can be missing or empty. So the content is fsynced before it
 * is published, and the directory after. These paths are not hot (one per buyer payment, one per
 * refund send); lock files and other gates do not use this.
 */
const fs = require('fs');
const path = require('path');

/** fsync a directory, so a rename or link inside it is on disk. Where a platform cannot, skip. */
function fsyncDir(dir) {
  let fd;
  try {
    fd = fs.openSync(dir, 'r');
  } catch (e) {
    if (e && (e.code === 'EISDIR' || e.code === 'EPERM' || e.code === 'EACCES')) return;
    throw e;
  }
  try {
    fs.fsyncSync(fd);
  } catch (e) {
    // Some filesystems (and Windows) refuse fsync on a directory: nothing more can be done there.
    if (!(e && (e.code === 'EINVAL' || e.code === 'EISDIR' || e.code === 'EPERM' || e.code === 'EBADF'))) throw e;
  } finally {
    fs.closeSync(fd);
  }
}

/** Write `content` to `file` (created or truncated) and fsync it before returning. */
function writeFileSynced(file, content, mode = 0o600) {
  const fd = fs.openSync(file, 'w', mode);
  try {
    fs.writeSync(fd, content);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

/** tmp → fsync → rename → fsync(dir): `file` holds `content` on disk, or the old content. */
function replaceFileDurable(file, content, { mode = 0o600, tmp = `${file}.${process.pid}.tmp` } = {}) {
  writeFileSynced(tmp, content, mode);
  fs.renameSync(tmp, file);
  fsyncDir(path.dirname(file));
}

module.exports = { fsyncDir, writeFileSynced, replaceFileDurable };
