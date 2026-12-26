'use strict';
/**
 * The purchases of the local door, one file each: <dispatcher's folder>/purchases/<id>.json, readable by its owner only. A change is on
 * the disk before anybody hears of it, and before what it allows is done.
 *
 * A purchase's number is made of the program's own id and its key, so the same request is the same purchase for ever, also with a new
 * token. A file that can't be read is never taken for one that isn't there: its number stays used.
 */
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { flushFolder, makeFolder, replace, write } = require('../disk-files');
const { isOver } = require('./codes');

const ID = /^pur_[0-9a-f]{32}$/;
const idOf = (harnessId, key) => `pur_${createHash('sha256').update(`${harnessId}\0${key}`).digest('hex').slice(0, 32)}`;

/** @param {{dir: string, now?: () => number, log?: (line: string) => void}} o - `dir`: the dispatcher's folder */
function createBook({ dir, now = Date.now, log = () => {} }) {
  const folder = path.join(dir, 'purchases');
  const all = new Map();
  const damaged = new Set();
  const waiting = new Map(); // id -> those who want to hear of a change
  const fileOf = (id) => path.join(folder, `${id}.json`);
  const time = () => new Date(now()).toISOString();

  if (fs.existsSync(folder)) {
    for (const name of fs.readdirSync(folder).filter((n) => ID.test(n.slice(0, -5)) && n.endsWith('.json'))) {
      const id = name.slice(0, -5);
      try {
        const p = JSON.parse(fs.readFileSync(path.join(folder, name), 'utf8'));
        if (p?.v !== 1 || p.id !== id) throw new Error('it says nothing');
        all.set(id, p);
      } catch (e) {
        damaged.add(id);
        log(`[Door] ${path.join(folder, name)} can't be read (${e.code ?? 'it says nothing'}). That purchase stands still, and its key buys nothing else. Put the file back from a copy.`);
      }
    }
  }

  function keep(p) {
    all.set(p.id, p);
    for (const tell of waiting.get(p.id) ?? []) tell();
  }

  return {
    idOf,
    folder,
    /** Where the files of a purchase lie. */
    filesOf: (id) => path.join(folder, id),
    isDamaged: (id) => damaged.has(id),
    damaged: () => [...damaged].map(fileOf),
    get: (id) => all.get(id) ?? null,
    /** The newest first. */
    list: (wanted = () => true) => [...all.values()].filter(wanted).sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : a.id < b.id ? 1 : -1)),
    open: () => [...all.values()].filter((p) => !isOver(p.state)),

    /** A new purchase. Throws where its number is taken: nothing takes the place of a file that is there. */
    create(p) {
      makeFolder(folder);
      const made = { v: 1, version: 1, createdAt: time(), updatedAt: time(), ...p };
      try { write(fileOf(p.id), JSON.stringify(made), 'wx'); } catch (e) {
        if (e.code !== 'EEXIST') fs.rmSync(fileOf(p.id), { force: true });
        throw e;
      }
      flushFolder(folder);
      keep(made);
      return made;
    },
    /** What changed. Nothing is written, and nobody hears of it, where nothing did. */
    change(id, more) {
      const p = all.get(id);
      const next = { ...p, ...more };
      if (JSON.stringify(next) === JSON.stringify(p)) return p;
      Object.assign(next, { version: p.version + 1, updatedAt: time() });
      replace(fileOf(id), JSON.stringify(next));
      keep(next);
      return next;
    },
    /** One that is over for long, and bought nothing: its number can be used again. */
    remove(id) {
      fs.rmSync(fileOf(id), { force: true });
      flushFolder(folder);
      all.delete(id);
      for (const tell of waiting.get(id) ?? []) tell();
    },
    /** Resolves once the purchase has a later version than `since`, or after `ms`. */
    whenLater: (id, since, ms) => new Promise((resolve) => {
      if (!(all.get(id)?.version <= since) || !(ms > 0)) { resolve(); return; }
      const tell = () => {
        clearTimeout(timer);
        waiting.get(id)?.delete(tell);
        if (!waiting.get(id)?.size) waiting.delete(id);
        resolve();
      };
      const timer = setTimeout(tell, ms);
      if (!waiting.has(id)) waiting.set(id, new Set());
      waiting.get(id).add(tell);
    }),
  };
}

module.exports = { createBook, idOf };
