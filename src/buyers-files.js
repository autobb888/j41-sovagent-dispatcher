'use strict';
/**
 * The files that a buyer sends in a hire from before every hire was sealed: fetched from Junction41, held against its checksum, kept in the hire's folder, and
 * put into words for the model (files-for-model.js) and, where it couldn't read one, for the buyer. (A sealed hire's files come
 * through sealed-door.js.)
 *
 * Junction41 writes a line into the chat for each file ("📎 Uploaded file: notes.txt (2.1 KB)"), and that line is the message that the
 * worker answers: its number stands for the file, in the journal too. Where SovGuard is on for what the seller gets, Junction41 asks it
 * as the file is sent and refuses one that is flagged. So such a file never gets here.
 */
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { ifThere, makeFolder, replace } = require('./disk-files');
const { kb, showFiles, SHOWN_BYTES } = require('./files-for-model');

/** So much of the files of before is told to a worker that goes on with a hire, the newest first. */
const HISTORY_BYTES = 2 * SHOWN_BYTES;
/** What Junction41 won't give at the next try either. */
const FINAL = new Set([400, 403, 404, 410]);
const TRIES = 3;
/** More of them only where Junction41 says "too many downloads": it counts them by the minute. */
const TRIES_IF_BUSY = 5;
/** After so long with one message each file is only tried once more. */
const PATIENCE_MS = 90_000;
/** What no model reads as text, also where it begins with letters, as a PDF does. */
const NO_TEXT = /^(?:image|audio|video|font)\/|^application\/(?:pdf|postscript|zip|gzip|x-gzip|x-tar|octet-stream|vnd\.adobe\.)/i;

const LINE = /^(?:📎 )?Uploaded file: *(\S.*?)(?: \([\d.]+ [KM]?B\))?$/su;
const isJunction41s = (text) => text.startsWith('📎 ');
const isLine = (text) => LINE.test(String(text ?? ''));

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');
/** What a stranger wrote, on one line and without what can't be seen. */
const oneLine = (text) => String(text ?? '').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/gu, '').trim();
const short = (id) => String(id).replace(/[^\w-]/g, '').slice(0, 8);

/** The buyer's name for a file, as one that a folder takes: no path, no way up, not too long. */
function plainName(name, id) {
  const is = oneLine(String(name ?? '').split(/[\\/]/).at(-1));
  if (!is || /^\.+$/.test(is)) return `file-${short(id)}`;
  if (Buffer.byteLength(is) <= 200) return is;
  const { name: stem, ext } = path.parse(is);
  return [...stem].slice(0, 40).join('') + (ext.length <= 12 ? ext : '');
}

const PART = `${Math.floor(SHOWN_BYTES / 1024)} KB`;
const SAYS = {
  lost: ({ name }) => `I couldn't get ${name} from Junction41. Please send it again, or write what stands in it here.`,
  no_text: ({ name }) => `I can't read ${name}, because it isn't plain text. Please send what matters in it as text, here in the chat or as a .txt, .md or .csv file.`,
  no_room: ({ name }) => `I haven't read ${name}: together these files are too long for one message. Please send it again by itself.`,
  cut: ({ name, size, shown }) => `I have read only the first ${kb(shown)} of ${name} (${kb(size)}). Please send the rest as text files of up to ${PART}, one after the other.`,
};
SAYS.away = SAYS.lost;
const NOTE = 'A note on your file';

/** What the buyer reads below the answer about what the model didn't get, or ''. */
function noteOn(unread) {
  const lines = unread.map((is) => SAYS[is.why](is));
  if (lines.length === 0) return '';
  return lines.length === 1 ? `${NOTE}: ${lines[0]}` : `${NOTE}s:\n${lines.map((l) => `- ${l}`).join('\n')}`;
}
const withNote = (text, note) => (note ? `${text}\n\n${note}` : text);
/** Such an answer without that note. */
const withoutNote = (text) => String(text ?? '').replace(new RegExp(`(?:^|\\n\\n)${NOTE}(?:: |s:\\n- )[^]*$`), '');

class BuyersFiles {
  /** `retry(fn, label, { maxAttempts, baseDelayMs, isFinal })`; `clean`: what is taken out of every text of the buyer's before the model reads it. */
  constructor({ agent, jobId, buyerId, folder, retry, clean = (text) => text, now = Date.now }) {
    Object.assign(this, { agent, jobId, buyerId, folder, retry, clean, now });
    this.names = new Map(); // number of a file -> its name here
    this.here = new Set();
    this.told = new Set(); // to the model, in a message that it answers
  }

  /** The number of the message that a file is. Where both sides have a seal address Junction41 writes no line about it. */
  idOf(file) { return file.messageId ?? `#file-${file.id}`; }

  /** The buyer's files at Junction41, the oldest first. Throws when it doesn't say. */
  async look() {
    if (typeof this.agent.listFiles !== 'function') return [];
    const is = await this.#ask(() => this.agent.listFiles(this.jobId), 'the list of files');
    const files = (is?.data ?? []).filter((f) => f?.id && f.uploaderVerusId === this.buyerId);
    for (const f of files) this.#name(f);
    return files;
  }

  #ask(fn, label, { isOnce = false } = {}) {
    let failed = 0;
    const isFinal = (e) => FINAL.has(e.statusCode) || (e.statusCode !== 429 && (failed += 1) >= TRIES);
    return this.retry(fn, label, { maxAttempts: isOnce ? 1 : TRIES_IF_BUSY, baseDelayMs: 2000, isFinal });
  }

  /** The same name twice is two files, also on a disk that takes A.txt and a.txt for one. */
  #name(file) {
    if (this.names.has(file.id)) return;
    const same = (name) => name.normalize('NFC').toLowerCase();
    const is = plainName(file.filename, file.id);
    const isTaken = [...this.names.values()].some((name) => same(name) === same(is));
    this.names.set(file.id, isTaken ? `${short(file.id)}-${is}` : is);
  }

  /** In the hire's folder, whole. False where it can't be had. The name that the download comes with counts for nothing. */
  async #get(file, isOnce) {
    if (this.here.has(file.id)) return true;
    const name = this.names.get(file.id);
    const to = path.join(this.folder, name);
    try {
      if (!file.checksum || ifThere(() => sha256(fs.readFileSync(to))) !== file.checksum) { // else an earlier worker fetched it
        const bytes = await this.#ask(async () => {
          const is = Buffer.from((await this.agent.downloadFile(this.jobId, file.id)).data);
          if (file.checksum && sha256(is) !== file.checksum) throw new Error('it came broken');
          return is;
        }, `file ${short(file.id)}`, { isOnce });
        makeFolder(this.folder);
        replace(to, bytes, { tmp: `${this.folder}.part` });
      }
      this.here.add(file.id);
      console.log(`[FILES] File ${short(file.id)} is here (${kb(file.sizeBytes)})`);
      return true;
    } catch (e) {
      console.error(`[FILES] File ${short(file.id)} can't be had: ${oneLine(e.message)}`);
      return false;
    }
  }

  async #show(files, most) {
    const until = this.now() + PATIENCE_MS;
    const rows = [];
    for (const f of files) {
      const isLost = !await this.#get(f, this.now() > until);
      rows.push({ name: this.names.get(f.id), type: oneLine(f.mimeType).slice(0, 100), size: f.sizeBytes, file: path.join(this.folder, this.names.get(f.id)), isLost, isNoText: NO_TEXT.test(f.mimeType) });
    }
    return this.#words(rows, most);
  }
  #words(rows, most) {
    const { text, unread, bytes } = showFiles(rows, { most });
    return { text: this.clean(text), note: noteOn(unread), bytes };
  }

  /** What the model is told of these files, all in one message, and the note for the buyer. */
  async tell(files) {
    for (const f of files) this.told.add(f.id);
    return this.#show(files, SHOWN_BYTES);
  }

  /**
   * The same for one line of the chat about a file. `isOld`: the model has that file already. Null where the buyer only wrote a
   * line that looks like one.
   */
  async ofLine({ id, content, file = null }) {
    const name = LINE.exec(content)?.[1];
    let f = file;
    try {
      // Junction41 notes the line's number beside the file a moment after it wrote the line.
      if (!f) { const files = await this.look(); f = files.find((x) => x.messageId === id) ?? files.find((x) => !x.messageId && x.filename === name && !this.told.has(x.id)); }
    } catch (e) { console.error(`[FILES] Junction41 didn't say which files there are: ${oneLine(e.message)}`); return this.#gone(name); }
    if (!f) return isJunction41s(content) ? this.#gone(name) : null;
    return this.told.has(f.id) ? { isOld: true } : this.tell([f]);
  }
  /** One of which nothing but its line is known: its buyer took it back, or the list can't be had. */
  #gone(name) { return this.#words([{ name: plainName(name, ''), isLost: true }]); }

  /**
   * The chat of before, for a worker that goes on with the hire: each line about a file of the buyer's has that file's words in it.
   * `skip`: the numbers of those that the model is told of in a message of their own.
   */
  async inHistory(rows, skip = new Set()) {
    let files;
    try { files = await this.look(); } catch (e) { console.error(`[FILES] Junction41 didn't say which files there are: ${oneLine(e.message)}`); }
    const byLine = new Map((files ?? []).map((f) => [this.idOf(f), f]));
    const noLine = [...byLine].filter(([id, f]) => !f.messageId && !skip.has(id)).map(([id, f]) => ({ id, senderVerusId: this.buyerId, content: '', createdAt: f.createdAt }));
    const all = [...rows, ...noLine];
    let left = HISTORY_BYTES;
    for (const [i, m] of [...all.entries()].reverse()) {
      if (m.senderVerusId !== this.buyerId || skip.has(m.id)) continue;
      const f = byLine.get(m.id);
      if (!f && !(isLine(m.content) && isJunction41s(m.content))) continue;
      const is = f ? await this.#show([f], Math.min(left, SHOWN_BYTES)) : this.#gone(LINE.exec(m.content)[1]);
      left -= is.bytes;
      all[i] = { ...m, content: is.text };
    }
    return all;
  }
}

module.exports = { BuyersFiles, HISTORY_BYTES, isLine, noteOn, plainName, withNote, withoutNote };
