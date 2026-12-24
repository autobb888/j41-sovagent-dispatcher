'use strict';
/**
 * Whether a text, or a list of files, fits into one message of a hire. It is measured as the SDK writes it before it seals it: some kinds
 * are JSON that holds more than the words, and there a line end takes two bytes. No other place of this program has a number for it.
 *
 * It is asked before anything is written down, sealed or sent: refused later, it would be refused for good.
 */
const { MAX_FRAME_PLAINTEXT } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/index.js');
const { writeContent } = require('@junction41/sovagent-sdk/dist/sealed-hire/format/frame.js');
const { writeManifest } = require('@junction41/sovagent-sdk/dist/sealed-hire/manifest.js');

const isFit = (kind, text, about) => Buffer.byteLength(writeContent(kind, text, about)) <= MAX_FRAME_PLAINTEXT;

/** As long as every hash. */
const HASH = '0'.repeat(64);
const KEY = Buffer.alloc(32).toString('base64url');
/** What a delivery names besides its words. Its list of files gets its hash later. */
const deliveryWith = (files) => ({ manifest: files.length ? HASH : null });

/** @param {{name: string, type?: string, size: number}[]} files */
function filesFit(files) {
  try {
    writeManifest(files.map(({ name, type, size }, i) => ({ stored: i.toString(16).padStart(32, '0'), key: KEY, size, hash: HASH, name, type: type || 'application/octet-stream' })));
    return true;
  } catch (e) {
    if (e.code === 'HIRE_FILES_TOO_MANY') return false;
    throw e;
  }
}

const head = (no, of) => `(part ${no}/${of})\n`;
/** Room for the head, whatever its numbers will be. */
const ROOM = head(99_999, 99_999);
const letters = new Intl.Segmenter();
/** What people take for one letter may be many signs. None that means something is longer. */
const LETTER_MAX = 200;

/** How much of the text goes into one message with its head. */
function longest(kind, text) {
  let [fits, more] = [0, Math.min(text.length, MAX_FRAME_PLAINTEXT) + 1];
  while (more - fits > 1) {
    const at = (fits + more) >> 1;
    if (isFit(kind, ROOM + text.slice(0, at))) fits = at; else more = at;
  }
  return fits;
}

/** Where to cut, at `most` or before: behind a paragraph, a line, a sentence or a word if one ends in the second half, else between two letters. */
function cutAt(text, most) {
  for (const end of ['\n\n', '\n', '。', '. ', ' ']) {
    const at = text.lastIndexOf(end, most - end.length) + end.length;
    if (at > most / 2 && at <= most) return at;
  }
  const from = Math.max(0, most - LETTER_MAX);
  const starts = [...letters.segment(text.slice(from, most + LETTER_MAX))].map(({ index }) => from + index).filter((at) => at > from && at <= most);
  return starts.at(-1) ?? (/[\ud800-\udbff]/.test(text[most - 1]) ? most - 1 : most);
}

/** The text itself, or its parts in order: each fits into a message, and together, without their heads, they are the whole text. */
function partsOf(text, kind = 'chat') {
  if (isFit(kind, text)) return [text];
  const parts = [];
  for (let rest = text; rest; rest = rest.slice(parts.at(-1).length)) {
    const most = longest(kind, rest);
    parts.push(rest.slice(0, most === rest.length ? most : cutAt(rest, most)));
  }
  return parts.map((part, i) => head(i + 1, parts.length) + part);
}

module.exports = { deliveryWith, filesFit, isFit, partsOf };
