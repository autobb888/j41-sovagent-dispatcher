'use strict';
/**
 * Looks for words in everything that a run left: `createMarkers()` makes them, one of its own for each text of a hire, and `find(places)` says where one
 * stands: as it is, in capitals or small letters, as base64 at any place in a text, as hex, with % as in an address, and as the SHA-256 of the word
 * or of a whole text that was noted with `whole(name, text)`.
 *
 * A place is { name, file } or { name, bytes }. A file is read in pieces, so it may be large.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const PIECE = 16 * 1024 * 1024;

/** The parts of a base64 text that are the same wherever the word stands: for each of three places the whole groups of it. */
function base64Of(word) {
  const bytes = Buffer.from(word);
  return [0, 1, 2].map((at) => {
    const text = Buffer.concat([Buffer.alloc(at), bytes]).toString('base64').replace(/=+$/, '');
    return text.slice(Math.ceil((at * 8) / 6), Math.floor(((at + bytes.length) * 8) / 6));
  });
}

function formsOf(word) {
  const hex = Buffer.from(word).toString('hex');
  const forms = [['as it is', word], ['hex', hex], ['HEX', hex.toUpperCase()], ...base64Of(word).flatMap((t) => [['base64', t], ['base64url', t.replaceAll('+', '-').replaceAll('/', '_')]])];
  const url = encodeURIComponent(word);
  if (url !== word) forms.push(['%', url]);
  return forms;
}
const hashesOf = (text) => { const h = crypto.createHash('sha256').update(text).digest(); return [['its SHA-256', h.toString('hex')], ['its SHA-256, base64', h.toString('base64').replace(/=+$/, '')], ['its SHA-256, base64url', h.toString('base64url')]]; };

function createMarkers() {
  const needles = []; // { name, form, bytes }
  const words = new Map();
  const add = (name, forms) => { for (const [form, text] of forms) if (!needles.some((n) => n.text === text)) needles.push({ name, form, text, bytes: Buffer.from(text) }); };
  const m = {
    words,
    /** A new word for this text. */
    of(name) {
      if (!words.has(name)) {
        const word = `zq${crypto.randomBytes(9).toString('hex')}`;
        words.set(name, word);
        add(name, [...formsOf(word), ...hashesOf(word)]);
      }
      return words.get(name);
    },
    /** A text that a run has anyway. */
    text(text, name = text) { add(name, [...formsOf(text), ...hashesOf(text), ...hashesOf(`${text}\n`)]); },
    /** The hash of a whole text or a file would tell somebody who guesses it what it was. */
    whole(name, text) { add(name, hashesOf(text)); return text; },
    /** [{ name, form, place }] */
    find(places) {
      const found = [];
      const longest = Math.max(...needles.map((n) => n.bytes.length));
      for (const { name: place, file, bytes } of places) {
        const seen = new Set();
        const look = (piece) => { for (const n of needles) if (!seen.has(n) && piece.includes(n.bytes)) { seen.add(n); found.push({ name: n.name, form: n.form, place }); } };
        if (bytes) { look(Buffer.from(bytes)); continue; }
        let fd;
        try { fd = fs.openSync(file, 'r'); } catch { continue; }
        try {
          let rest = Buffer.alloc(0);
          const buffer = Buffer.alloc(PIECE);
          for (let n; (n = fs.readSync(fd, buffer)) > 0;) {
            const piece = Buffer.concat([rest, buffer.subarray(0, n)]);
            look(piece);
            rest = Buffer.from(piece.subarray(-longest));
          }
        } finally { fs.closeSync(fd); }
      }
      return found;
    },
  };
  return m;
}

/** Every file of a folder as a place, and each path as one too: a name can say something as well. `skip(path)`: not this one. */
function filesIn(folder, name, skip = () => false) {
  const places = [];
  const names = [];
  const walk = (dir) => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const at = path.join(dir, e.name);
      if (skip(at)) continue;
      names.push(path.relative(folder, at));
      if (e.isDirectory()) walk(at);
      else if (e.isFile()) places.push({ name: `${name}/${path.relative(folder, at)}`, file: at });
    }
  };
  walk(folder);
  return [...places, { name: `${name}: the names of its files`, bytes: names.join('\n') || ' ' }];
}

module.exports = { createMarkers, filesIn };
