'use strict';
/**
 * The package of a skill: a folder packed into one zip, and what can be said of one before it is published or added. What a package
 * may hold is the SDK's to say (`sovskills`), for the seller here as for Junction41 and the buyer. Nothing in it is ever started here.
 *
 * The zip is made here and not by another program, so that the same files always give the same bytes, and with them the same
 * fingerprint: in one order, with one date, and as they are. Nothing is squeezed, because that comes out differently from one version of
 * Node to the next. No file is marked as one that can be started.
 */
const fs = require('node:fs');
const path = require('node:path');
const {
  LIMITS, checkNeeds, compareFiles, compareNeeds, fileList, isScript, ordersIn, readPackage, scriptsFirst,
} = require('@junction41/sovagent-sdk/sovskills');
const { hashes } = require('../sovdata-hashes');
const { untrusted } = require('../untrusted');

/** The one format that this program adds to an AI. A folder of another one is sold and saved with its name. */
const SKILL_MD = 'skill-md';
const NO_NEEDS = Object.freeze({ programs: [], websites: [], folders: [], keys: [] });
/** What a computer puts beside the files by itself. It never goes along. */
const LEFT_OUT = new Set(['.git', '.DS_Store', 'Thumbs.db', '__MACOSX']);

const hexOf = (bytes) => Buffer.from(hashes.sha256(bytes)).toString('hex');
const refusal = (code, message) => ({ ok: false, code, message });
/** A refusal of the reader. Its message names the file, with what can't be seen spelled out. */
const refused = ({ why, message }) => refusal(why, message);

// ── packing ─────────────────────────────────────────────────────────────────

const CRC = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let bit = 0; bit < 8; bit++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n;
});
function crcOf(bytes) {
  let crc = ~0;
  for (const byte of bytes) crc = CRC[(crc ^ byte) & 255] ^ (crc >>> 8);
  return ~crc >>> 0;
}

/** Version 1.0, names in UTF-8, stored as it is, 1 January 1980: the first day that a zip can say. */
const HOW = Buffer.from([10, 0, 0, 8, 0, 0, 0, 0, 0x21, 0]);

/** @param {Array<{path: string, bytes: Uint8Array}>} files */
function zipOf(files) {
  const parts = [];
  const list = [];
  let at = 0;
  for (const { path: name, bytes } of [...files].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    const nameBytes = Buffer.from(name);
    const facts = Buffer.alloc(16);
    facts.writeUInt32LE(crcOf(bytes), 0);
    facts.writeUInt32LE(bytes.length, 4);
    facts.writeUInt32LE(bytes.length, 8);
    facts.writeUInt16LE(nameBytes.length, 12);
    const rest = Buffer.alloc(14); // no comment, on the first disk, no rights of any system
    rest.writeUInt32LE(at, 10);
    const head = Buffer.concat([Buffer.from('PK\x03\x04'), HOW, facts, nameBytes]);
    parts.push(head, bytes);
    list.push(Buffer.concat([Buffer.from('PK\x01\x02'), Buffer.from([10, 0]), HOW, facts, rest, nameBytes]));
    at += head.length + bytes.length;
  }
  const end = Buffer.alloc(18);
  const listSize = list.reduce((sum, part) => sum + part.length, 0);
  end.writeUInt16LE(list.length, 4);
  end.writeUInt16LE(list.length, 6);
  end.writeUInt32LE(listSize, 8);
  end.writeUInt32LE(at, 12);
  return Buffer.concat([...parts, ...list, Buffer.from('PK\x05\x06'), end]);
}

/** The files of a folder. It stops as soon as there is more than a package can have, and the reader says what is too much. */
function filesIn(folder) {
  const files = [];
  const leftOut = [];
  let size = 0;
  const isTooMuch = () => files.length > LIMITS.files || size > LIMITS.packedBytes;
  const walk = (dir, above) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      const name = above + entry.name;
      const file = path.join(dir, entry.name);
      if (LEFT_OUT.has(entry.name)) leftOut.push(name);
      else if (entry.isDirectory()) walk(file, `${name}/`);
      else if (!entry.isFile()) throw Object.assign(new Error(`${untrusted(name)} is a link or another special file.`), { code: 'LINK' });
      else {
        size += fs.statSync(file).size;
        files.push({ path: name, bytes: isTooMuch() ? Buffer.alloc(0) : fs.readFileSync(file) });
      }
      if (isTooMuch()) return;
    }
  };
  walk(folder, '');
  return { files, leftOut, isTooLarge: size > LIMITS.packedBytes };
}

/** Every file or folder that a person doesn't see where they look at a folder. */
const isHidden = (name) => name.split('/').some((part) => part.startsWith('.'));

// ── what is said of one ─────────────────────────────────────────────────────

/**
 * What these bytes are: {ok: true, files, texts, sha256, bytes, list}, or {ok: false, code, message}.
 * @param {string} [format] - one that isn't `skill-md` needs no SKILL.md
 */
function openPackage(zip, { format = SKILL_MD } = {}) {
  const read = readPackage(zip, { format });
  if (!read.ok) return refused(read);
  return { ok: true, files: read.files, texts: read.texts, sha256: hexOf(zip), bytes: zip.length, list: fileList(read.files, hashes) };
}

/** Is it, file by file, what the seller's list says? What isn't is said, up to a few. */
function fitsList(open, { files }) {
  const others = compareFiles(open.list.files, files);
  if (others.length === 0) return { ok: true };
  const more = others.length > 5 ? ` And ${others.length - 5} more.` : '';
  return refusal('PACKAGE_DIFFERS', `The package isn't what the seller's list of files says. ${others.slice(0, 5).map((o) => o.message).join(' ')}${more}`);
}

/** What a person has to know before they say yes: the scripts first, what nobody said, and what acts by itself. */
function lookAt({ texts, list }, needs) {
  const { found, more } = compareNeeds(texts, needs);
  const { orders, more: isMoreOrders } = ordersIn(texts);
  return {
    files: scriptsFirst(list.files).map((f) => ({ ...f, isScript: isScript(f.path) })), hidden: list.files.map((f) => f.path).filter(isHidden),
    found, isMoreFound: more, orders, isMoreOrders,
  };
}

/**
 * Packs a folder, and says of it what its buyers will read.
 * @param {string} folder
 * @param {{needs: object, format?: string}} o
 * @returns {{ok: true, zip: Buffer, sha256: string, bytes: number, list: object, files: object[], found: object[], orders: object[], …} | {ok: false, code: string, message: string}}
 */
function packFolder(folder, { needs, format = SKILL_MD }) {
  let there;
  try {
    if (!fs.statSync(folder).isDirectory()) return refusal('NO_FOLDER', `${folder} isn't a folder. Name the one that has the SKILL.md in it.`);
    there = filesIn(folder);
  } catch (e) {
    if (e.code === 'LINK') return refusal(e.code, e.message);
    return refusal('NO_FOLDER', `${e.path ?? folder} can't be read (${e.code ?? e.message}).`);
  }
  const zip = there.isTooLarge ? Buffer.alloc(LIMITS.packedBytes + 1) : zipOf(there.files);
  const open = openPackage(zip, { format });
  if (!open.ok) return open;
  const { files: _, texts, ...facts } = open;
  return { ...facts, zip, texts, leftOut: there.leftOut, ...lookAt(open, needs) };
}

/** What an edition says beside its files, as one fingerprint: Junction41 keeps it for good, so another one needs another number. */
const factsHash = ({ format, licence, needs }) => hexOf(Buffer.from(JSON.stringify([format, licence, ...['programs', 'websites', 'folders', 'keys'].map((key) => needs[key])])));

module.exports = { SKILL_MD, NO_NEEDS, checkNeeds, hexOf, openPackage, fitsList, lookAt, packFolder, factsHash };
