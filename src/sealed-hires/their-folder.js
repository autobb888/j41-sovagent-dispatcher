'use strict';
/**
 * Reads what lies in a folder where a worker writes. The worker isn't trusted: it runs a model that reads strangers' words. So a link
 * in there leads nowhere, whatever it stands for: every folder is opened from the one above it, and the file from its folder, each
 * without following a link. Only plain files are read, and never more than `most` bytes of one. Nothing is ever written or deleted in there.
 */
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { HireError } = require('./errors');

const { O_CREAT, O_DIRECTORY, O_EXCL, O_NOFOLLOW, O_NONBLOCK, O_RDONLY, O_WRONLY } = fs.constants;
const FOLDER = O_RDONLY | O_DIRECTORY | O_NOFOLLOW;
const PLAIN = O_RDONLY | O_NOFOLLOW | O_NONBLOCK;
/** So many names of a folder are looked at. Whoever puts more in there hides their own files. */
const NAMES_MAX = 5000;
const CHUNK = 1024 * 1024;

/** On Linux an open folder has a path of its own, that nobody can put a link into. Elsewhere it is looked at before and after. */
const IS_LINUX = process.platform === 'linux';
const wrong = () => new HireError('WORKER_FOLDER_WRONG');

/** @param {string} root - the worker's folder; its place is in a folder of ours */
function theirFolder(root) {
  /** Opens a folder below the root and does `work` with a path that is that folder. Null where there is none. */
  function inFolder(folders, work) {
    const open = [];
    try {
      let at = root;
      for (const name of [null, ...folders]) {
        if (name !== null) at = path.join(at, name);
        const fd = fs.openSync(at, FOLDER);
        open.push(fd);
        if (IS_LINUX) at = `/proc/self/fd/${fd}`;
      }
      if (!IS_LINUX && fs.realpathSync(at) !== path.join(fs.realpathSync(root), ...folders)) throw wrong();
      return work(at);
    } catch (e) {
      if (e.code === 'ENOENT') return null;
      if (['ELOOP', 'ENOTDIR', 'EACCES', 'EPERM'].includes(e.code)) throw wrong();
      throw e;
    } finally { for (const fd of open) fs.closeSync(fd); }
  }

  /** An open plain file and its size, or null. The caller closes it. */
  function openFile(folders, name, most) {
    return inFolder(folders, (at) => {
      const fd = fs.openSync(path.join(at, name), PLAIN);
      try {
        const s = fs.fstatSync(fd);
        if (!s.isFile() || s.size > most) throw wrong();
        return { fd, size: s.size };
      } catch (e) { fs.closeSync(fd); throw e; }
    });
  }

  return {
    /** The names in a folder that `isOne` takes. */
    names: (folders, isOne) => inFolder(folders, (at) => {
      const dir = fs.opendirSync(at);
      const names = [];
      try {
        for (let i = 0; i < NAMES_MAX; i++) {
          const entry = dir.readSync();
          if (!entry) break;
          if (isOne(entry.name)) names.push(entry.name);
        }
      } finally { dir.closeSync(); }
      return names.sort();
    }) ?? [],

    /** A small file, whole. Null where there is none. */
    read(folders, name, most) {
      const file = openFile(folders, name, most);
      if (!file) return null;
      try {
        const bytes = Buffer.alloc(most + 1); // it may grow while it is read
        let size = 0;
        for (let got = 1; got > 0 && size <= most; size += got) got = fs.readSync(file.fd, bytes, size, bytes.length - size, size);
        if (size > most) throw wrong();
        return bytes.subarray(0, size);
      } finally { fs.closeSync(file.fd); }
    },

    /** A copy of a file, on our own disk under `to` when this resolves: { size }. */
    async copy(folders, name, to, most) {
      const file = openFile(folders, name, most);
      if (!file) throw wrong();
      let out = null;
      try {
        await fsp.rm(`${to}.tmp`, { force: true });
        out = await fsp.open(`${to}.tmp`, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600);
        const bytes = Buffer.alloc(CHUNK);
        let size = 0;
        for (;;) {
          const got = await new Promise((resolve, reject) => { fs.read(file.fd, bytes, 0, CHUNK, size, (e, n) => (e ? reject(e) : resolve(n))); });
          if (!got) break;
          size += got;
          if (size > most) throw wrong();
          await out.writeFile(bytes.subarray(0, got));
        }
        await out.sync();
        await out.close();
        out = null;
        await fsp.rename(`${to}.tmp`, to);
        return { size };
      } catch (e) {
        await out?.close();
        await fsp.rm(`${to}.tmp`, { force: true });
        throw e;
      } finally { fs.closeSync(file.fd); }
    },
  };
}

module.exports = { theirFolder };
