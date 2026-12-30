'use strict';
/**
 * The files of the door's purchases: <dispatcher's folder>/purchases/<id>/<delivery>/. A program gets them by number and never by a path,
 * and a name that a seller made up can't lead out of the folder. They and the texts go 90 days after the end of the purchase.
 */
const fs = require('node:fs');
const path = require('node:path');
const { LATER_CODES } = require('../buy/ending');
const { keptFor } = require('../junction41-rules');
const { callError, isOver } = require('./codes');

const KEEP_MS = keptFor();
/** Of a file: it couldn't be had just now. */
const LATER = new Set([...LATER_CODES, 'HIRE_FILE_WAITS', 'NO_CONNECTION']);

/** @param {{book: object, now?: () => number}} o */
function createFiles({ book, now = Date.now }) {
  const inside = (id, at) => {
    const root = book.filesOf(id);
    const file = path.resolve(root, String(at));
    if (!file.startsWith(root + path.sep)) throw callError('not_found', 'No such file');
    return file;
  };
  /** The number of a delivery's folder: the same delivery again goes into the same one. */
  const roundOf = (p, key) => (p.delivery?.key === key ? p.delivery.round : (p.delivery?.round ?? 0) + 1);

  return {
    /** Fetches a delivery and notes its files. Gives null, or why it isn't here: {code}, `retryable` where they couldn't be had just now. What came stays for the next try. */
    async save(p, delivery, hire) {
      const round = roundOf(p, delivery.key);
      const into = path.join(book.filesOf(p.id), String(round));
      let got;
      try { got = await hire.fetch(into); } catch (e) { return e; }
      const missing = got.find((f) => f.code || !f.path);
      if (missing) return { code: missing.code ?? 'HIRE_FILE_ABSENT', retryable: LATER.has(missing.code) };
      const root = book.filesOf(p.id);
      const files = got.map((f, i) => {
        const at = path.relative(root, path.resolve(f.path));
        inside(p.id, at);
        return { no: i + 1, name: f.name, size: f.size, sha256: f.sha256, at };
      });
      book.change(p.id, { files, delivery: { key: delivery.key, round } });
      return null;
    },
    /** `name` is the seller's, and `safeName` the one that it lies under here: that one can be part of a path. */
    list: (p) => p.files.map(({ no, name, size, sha256, at }) => ({ no, name, safeName: path.basename(at), size, sha256 })),
    /** One file, open to be read: {name, size, sha256, fd}. The caller closes it. */
    open(p, no) {
      const f = p.files.find((x) => String(x.no) === String(no));
      if (!f) throw callError('not_found', 'No such file');
      const file = inside(p.id, f.at);
      let fd;
      try { fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); } catch { throw callError('not_found', 'This file isn\'t here any more'); }
      const is = fs.fstatSync(fd);
      if (is.isFile() && is.size === f.size) return { ...f, fd };
      fs.closeSync(fd);
      throw callError('not_found', 'This file isn\'t as it came any more');
    },
    /**
     * What is over for 90 days: its files and texts go, and all of it where it was never ordered. Of an order the rest stays, so that its
     * key never buys a second time. `forget` takes away what lies elsewhere.
     */
    sweep(forget = () => {}) {
      for (const p of book.list((x) => isOver(x.state) && !x.textsRemovedAt && now() - Date.parse(x.endedAt) >= KEEP_MS)) {
        forget(p);
        fs.rmSync(book.filesOf(p.id), { recursive: true, force: true });
        if (!p.begun) { book.remove(p.id); continue; }
        book.change(p.id, { text: null, purpose: null, question: null, files: [], textsRemovedAt: new Date(now()).toISOString() });
      }
    },
  };
}

module.exports = { createFiles, KEEP_MS };
