'use strict';
/**
 * The files of a hire, both ways. They go sealed, in parts, and are never held in memory: 100 MB cost a buffer of 8 MB.
 *
 * Up: each file is sealed into the hire's folder, and its key saved, before Junction41 hears of it. So a crash or a broken line
 * costs the part that was under way. Once all are there, their list goes as one message, and the sealed copies are deleted.
 * Junction41 takes none before the hire is paid: until then they wait here.
 *
 * Down: the sealed bytes come into the hire's folder and go on from where they stopped. They are opened there, to the end,
 * where it shows whether this is the file that was sent; SovGuard looks at it; only then does it get to its place. That
 * place is named by the sender's program (32 hex digits). What the file is called is handed on as a text and never makes a path.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const { HIRE_FILE_MAX, HIRE_FILES_MAX, openFileInto, sealedFileSize, sealFile } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { filesFit } = require('../sealed-measure');
const { cleanUp, flushFolder, ifThere, isMissing, makeFolder } = require('../disk-files');
const { HireError, codeOf } = require('./errors');
const { replaceSoon } = require('./folder');
const { fateOf, waitOf, PART_BYTES } = require('./junction41');
const { heldError, lookedAt } = require('./look-at');
const { clearTrouble, keepIn } = require('./notes');
const { isTooLate, roomOf, sentenceFor } = require('./room');
const { tellLimit } = require('./sovguard-limit');
const { isOurs } = require('./send');

const STORED = /^[0-9a-f]{32}$/;
/** More than this is never sealed in one go: Junction41 wouldn't take it, and it would fill this disk. What it takes stands in its answer. */
const ALL_MAX = 2.5 * 104_883_224;
/** Files that nobody asked for yet leave this much of the disk free. */
const FREE_LEFT = 1024 ** 3;
/** Until a hire is paid, its files are tried this often. */
const UNPAID_MS = 60_000;
/** How often a file is sealed again, or read again from its start, in one go. */
const ROUNDS = 3;
/** Junction41 will never take the files of this list. */
const NEVER = new Set(['FILES_FULL', 'JOB_CLOSED', 'FILE_TOO_LARGE', 'TEXTS_REMOVED', 'HIRE_FILES_TOO_MANY']);
/** Junction41 has other bytes under this name, or the ones here aren't what was announced: another sealed copy is needed. */
const SEAL_ANEW = new Set(['FILE_NAME_TAKEN', 'PART_EXISTS', 'FILE_NOT_SEALED', 'PART_LENGTH', 'PART_HASH']);

/** These files as lists of which each fits into one message, in their order. */
function listsOf(files) {
  const lists = [[]];
  for (const f of files) {
    if (lists.at(-1).length && !filesFit([...lists.at(-1), f])) lists.push([]);
    lists.at(-1).push(f);
  }
  return lists;
}

const sizeOf = (file) => ifThere(() => fs.statSync(file).size) ?? 0;

/** A plain file, opened to read. A link in its place, a pipe or a device is none. */
async function openPlain(file) {
  let f = null;
  try {
    f = await fsp.open(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
    const s = await f.stat();
    if (!s.isFile()) throw new HireError('HIRE_SOURCE');
    return { f, size: s.size, changed: s.mtimeMs };
  } catch (e) {
    await f?.close();
    throw e instanceof HireError ? e : new HireError('HIRE_SOURCE', { why: codeOf(e) });
  }
}

/** Writes all pieces to a new file, on the disk itself when this resolves. */
async function writeAll(file, pieces, flags) {
  const f = await fsp.open(file, flags, 0o600);
  try {
    try { for await (const piece of pieces) await f.writeFile(piece); } finally { await f.sync(); }
  } finally { await f.close(); }
}

async function hashOf(file) {
  const hash = crypto.createHash('sha256');
  for await (const piece of fs.createReadStream(file)) hash.update(piece);
  return hash.digest('hex');
}

/** @param {object} h - the hire, as hire.js makes it for its parts */
function createFiles(h, { say, said, flush }) {
  const up = path.join(h.folder.dir, 'up');
  const down = path.join(h.folder.dir, 'down');
  let lastAt = 0; // lists go in the order in which they were given
  const recordOf = (id) => path.join(up, `${crypto.createHash('sha256').update(id).digest('hex').slice(0, 32)}.json`);

  const save = (record) => replaceSoon(recordOf(record.id), JSON.stringify({ v: 1, encrypted: h.folder.encrypted(record) }));
  function load(file) {
    const text = ifThere(() => fs.readFileSync(file, 'utf8'));
    return text === null ? null : h.folder.decrypted(JSON.parse(text).encrypted);
  }

  /** What a list needs no more: its sealed copies, and last the note about them. */
  function forget(record) {
    for (const { sealed } of record.files) if (sealed) fs.rmSync(path.join(up, sealed.stored), { force: true });
    fs.rmSync(recordOf(record.id), { force: true });
  }

  /** A list that waits here with these very files, unchanged since: whoever gives them once more, because a command broke off, means that one. `not`: numbers that are taken. */
  function waiting(files, not) {
    const is = (list) => JSON.stringify(list.map((f) => [f.path, f.name, f.type, f.was]));
    const names = ifThere(() => fs.readdirSync(up)) ?? [];
    return names.filter((n) => n.endsWith('.json')).map((n) => load(path.join(up, n))).find((r) => !not.includes(r.id) && is(r.files) === is(files)) ?? null;
  }

  /** Copies that no note knows: a program was killed while it sealed. Only under the lock. */
  function sweepUp() {
    const names = ifThere(() => fs.readdirSync(up)) ?? [];
    const known = new Set(names.filter((n) => n.endsWith('.json')).flatMap((n) => load(path.join(up, n)).files.map((f) => f.sealed?.stored)));
    for (const n of names) if (!/^[0-9a-f]{32}\.json$/.test(n) && !known.has(n)) fs.rmSync(path.join(up, n), { force: true });
  }

  async function seal(item) {
    const next = path.join(up, `.${crypto.randomBytes(8).toString('hex')}.tmp`);
    const { f } = await openPlain(item.path);
    try {
      const { sealed, file } = sealFile(f.createReadStream({ autoClose: false }), { name: item.name, type: item.type });
      await writeAll(next, sealed, 'wx');
      const entry = file();
      fs.renameSync(next, path.join(up, entry.stored));
      flushFolder(up);
      item.sealed = { ...entry, bytes: sealedFileSize(entry.size) };
    } catch (e) {
      cleanUp(() => fs.rmSync(next, { force: true }));
      throw e;
    } finally { await f.close(); }
  }

  /** Gives up a list that Junction41 never takes, or not in time (then `why` is what kept it). What it has of it makes room again. */
  async function giveUp(record, e, why) {
    const code = why ? 'HIRE_FILES_LATE' : codeOf(e);
    const room = roomOf(e);
    const sentence = sentenceFor(code, room);
    for (const { sealed } of record.files) {
      // One that is complete stays, and one that can't be taken back now goes by itself after a day.
      if (sealed) await h.junction41().dropFile(h.jobId(), sealed.stored).catch(() => {});
    }
    forget(record);
    await h.batch((frames, notes) => { clearTrouble(notes, 'up'); h.note(notes, code, { sentence }); });
    throw new HireError(code, { sentence, room, why });
  }

  async function sendParts(sealed) {
    const file = path.join(up, sealed.stored);
    const f = await fsp.open(file, 'r');
    try {
      const buffer = Buffer.allocUnsafe(Math.min(PART_BYTES, sealed.bytes));
      const parts = Math.ceil(sealed.bytes / PART_BYTES);
      let state = await h.junction41().beginFile(h.jobId(), { stored: sealed.stored, bytes: sealed.bytes, sha256: sealed.hash });
      for (let no = 1; no <= parts && !state.complete; no++) {
        if (state.have.has(no)) continue;
        const { bytesRead } = await f.read(buffer, 0, buffer.length, (no - 1) * PART_BYTES);
        const part = buffer.subarray(0, bytesRead);
        state = await h.junction41().putPart(h.jobId(), sealed.stored, no, part, crypto.createHash('sha256').update(part).digest('hex'));
      }
      if (!state.complete) throw new HireError('HIRE_PAGE_WRONG');
    } finally { await f.close(); }
  }

  /** Seals, announces and sends what is missing of a list. Throws the error of the step that didn't go. */
  async function bring(record) {
    const j41 = h.junction41();
    for (let round = 1; ; round++) {
      for (const item of record.files) {
        if (item.sealed) continue;
        await seal(item);
        await save(record); // from here on its key is safe
      }
      let item = null;
      try {
        // All are announced first: when there isn't room for one, none is sent.
        for (item of record.files) await j41.beginFile(h.jobId(), { stored: item.sealed.stored, bytes: item.sealed.bytes, sha256: item.sealed.hash });
        for (item of record.files) await sendParts(item.sealed);
        return;
      } catch (e) {
        const code = codeOf(e);
        const isBad = SEAL_ANEW.has(code) || (code === 'FILE_HASH' && await hashOf(path.join(up, item.sealed.stored)) !== item.sealed.hash) || (isMissing(e) && Boolean(e.syscall));
        if (round >= ROUNDS || !(isBad || code === 'FILE_HASH')) throw e;
        if (!isBad) continue; // Junction41 dropped all parts of it: they go once more
        await j41.dropFile(h.jobId(), item.sealed.stored).catch(() => {});
        fs.rmSync(path.join(up, item.sealed.stored), { force: true });
        item.sealed = null;
        await save(record);
      }
    }
  }

  /** Does Junction41 answer at all? If it doesn't, the words couldn't go without the files either, so nothing is given up. */
  const isThere = () => h.junction41().entries(h.jobId(), 0, 1).then(() => true, () => false);

  /** The next steps of one list, up to its message. `by`, `since`: as for sendFiles. */
  async function push(record, waitMs, { by, since } = {}) {
    if (!await said(record.id)) {
      try { await bring(record); } catch (e) {
        const code = codeOf(e);
        if (isOurs(e)) throw e;
        const room = roomOf(e);
        if (NEVER.has(code)) return giveUp(record, e);
        if (by !== undefined && isTooLate(code, room, { by, since, now: h.now() }) && await isThere()) return giveUp(record, e, code === 'STORAGE_ALLOWANCE' ? undefined : code);
        const isRefused = fateOf(e) !== 'later';
        await h.batch((frames, notes) => h.note(notes, code, { slot: 'up', sentence: sentenceFor(code, room) }));
        return { id: record.id, hash: null, commit: null, no: null, sent: false, code: 'HIRE_NOT_SENT_YET', why: code, laterMs: code === 'HIRE_NOT_PAID' ? UNPAID_MS : waitOf(e), isRefused };
      }
    }
    await h.batch((frames, notes) => clearTrouble(notes, 'up'));
    const list = record.files.map(({ sealed: { stored, key, size, hash, name, type } }) => ({ stored, key, size, hash, name, type }));
    let now;
    try { now = await say({ id: record.id, kind: 'file', files: list, waitMs }); } catch (e) {
      if (NEVER.has(codeOf(e))) return giveUp(record, e);
      throw e;
    }
    forget(record);
    return now;
  }

  /**
   * Sends files and then their list. The same `id` again goes on where it stopped, also after a crash; then the files themselves are
   * read again only if one wasn't sealed yet. Names that don't fit into one message go in several, each with its files. `isOne`: for a
   * delivery, which names one list by the `hash` that this gives, once `sent` is true. `isAgain`: nobody gave a number, so the same
   * files that still wait here are gone on with, under the number they have. `by`: when the hire ends, in ms (Infinity: nothing
   * ends it), `since`: since when they wait. If they don't get through in time, they are given up: with STORAGE_ALLOWANCE where this person's room
   * is used up, else with HIRE_FILES_LATE and the code behind it (`why`). Without `by` they wait as long as it takes.
   */
  async function sendFiles({ id, files, waitMs = 5000, isOne = false, isAgain = false, by, since }) {
    if (!Array.isArray(files) || files.length === 0) throw new HireError('HIRE_FILE_NONE');
    if (files.length > HIRE_FILES_MAX) throw new HireError('FILES_FULL');
    if (files.some((f) => typeof f?.name !== 'string')) throw new HireError('HIRE_VALUE', { field: 'name' });
    // Measured before anything is opened, so with the size that takes the most room.
    const lists = listsOf(files.map(({ path: from, name, type }) => ({ path: from, name, type: type || 'application/octet-stream', size: HIRE_FILE_MAX })));
    if ((isOne && lists.length > 1) || !lists.every(filesFit)) throw new HireError('HIRE_FILES_TOO_MANY');
    const parts = lists.map((list, i) => ({
      id: lists.length === 1 ? id : `${id}-${i + 1}of${lists.length}`,
      files: list.map(({ path: from, name, type }) => {
        if (typeof from !== 'string' || !path.isAbsolute(from)) throw new HireError('HIRE_VALUE', { field: 'path' });
        return { path: from, name, type, sealed: null };
      }),
    }));
    if (!h.isAccepted()) throw new HireError('HIRE_NOT_ACCEPTED');
    const letGo = await h.folder.hold('up', { waitMs: Math.max(waitMs, 1000) });
    try {
      makeFolder(up);
      sweepUp();
      const due = [];
      let all = 0;
      for (const part of parts) {
        for (const item of isAgain ? part.files : []) {
          const { f, size, changed } = await openPlain(item.path);
          await f.close();
          item.was = [size, changed];
        }
        const same = isAgain ? waiting(part.files, due.map((d) => d.id)) : null;
        if (same) part.id = same.id;
        const record = same ?? load(recordOf(part.id));
        if (record && JSON.stringify(record.files.map((f) => [f.name, f.type])) !== JSON.stringify(part.files.map((f) => [f.name, f.type]))) throw new HireError('HIRE_ID_USED');
        const before = record ? null : await said(part.id);
        if (before && before.kind !== 'file') throw new HireError('HIRE_ID_USED');
        due.push({ id: part.id, record: record ?? (before ? null : { ...part, at: lastAt = Math.max(h.now(), lastAt + 1) }), isNew: !record && !before });
        for (const item of due.at(-1).isNew ? part.files : []) {
          const { f, size } = await openPlain(item.path);
          await f.close();
          if (size > HIRE_FILE_MAX) throw new HireError('FILE_TOO_LARGE');
          all += sealedFileSize(size);
        }
      }
      if (all > ALL_MAX) throw new HireError('FILES_FULL');
      for (const { record, isNew } of due) if (isNew) await save(record); // all of them, so none is left out when this program ends now
      let now = null;
      while (due.length) {
        const { id: its, record } = due.shift();
        try { now = record ? await push(record, waitMs, { by, since }) : await flush({ waitMs }).then(() => said(its)); } catch (e) {
          for (const d of due) if (d.isNew) forget(d.record); // whoever hears of an error doesn't expect that the rest goes later
          throw e;
        }
        if (!now.sent) return now;
      }
      return now;
    } finally { letGo(); }
  }

  /**
   * Goes on with all lists that a crash or a broken line left. The code of the first that has to wait, or null. One that can't go for a
   * reason of its own, because its file is gone or it will never be taken, holds up nothing else: neither the other lists nor the messages.
   */
  async function goOn() {
    if (!hasMore()) return { code: null };
    const letGo = await h.folder.hold('up', { waitMs: 100 });
    try {
      sweepUp();
      let wrong = { code: null };
      const records = fs.readdirSync(up).filter((n) => n.endsWith('.json')).map((n) => load(path.join(up, n))).sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
      for (const record of records) {
        let now;
        try { now = await push(record, 5000); } catch (e) {
          const code = codeOf(e);
          if (NEVER.has(code)) continue; // given up, and noted
          await h.batch((frames, notes) => h.note(notes, code, { slot: 'up' }));
          wrong = { code };
          continue;
        }
        if (!now.sent) return { code: now.why, laterMs: now.laterMs, isRefused: now.isRefused };
      }
      return wrong;
    } finally { letGo(); }
  }

  /** The sealed bytes that aren't here yet. */
  async function fetchRest(part, file) {
    const size = sealedFileSize(file.size);
    for (let round = 1; ; round++) {
      let have = sizeOf(part);
      if (have > size) { fs.rmSync(part); have = 0; }
      if (have === size) return;
      const before = have;
      try {
        const stream = await h.junction41().getFile(h.jobId(), file.stored, have, size);
        await writeAll(part, (async function* fitting() {
          for await (const piece of stream) {
            have += piece.length;
            if (have > size) throw new HireError('HIRE_PAGE_WRONG');
            yield piece;
          }
        }()), 'a');
        if (have === size) return;
        throw new HireError('HIRE_FILE_WAITS');
      } catch (e) {
        const code = codeOf(e, 'NO_CONNECTION');
        if (e?.syscall && e.path) throw e;
        if (code === 'FILE_NOT_FOUND' || code === 'FORBIDDEN') throw new HireError('HIRE_FILE_ABSENT');
        if (code === 'RANGE_NOT_SATISFIABLE' || have > size) fs.rmSync(part, { force: true });
        const isMoving = sizeOf(part) > before;
        if (!isMoving && round >= ROUNDS) throw new HireError('HIRE_FILE_WAITS', { why: code, laterMs: waitOf(e) ?? undefined });
        if (!isMoving && waitOf(e) !== null) throw new HireError('HIRE_FILE_WAITS', { why: code, laterMs: waitOf(e) });
        if (isMoving) round = 0;
      }
    }
  }

  /**
   * Brings the sealed bytes of these files here, as Junction41 deletes them some days after the end of the hire. They stay sealed, SovGuard
   * isn't asked, and nobody is given anything: getFile goes on from here. One that was handed on before isn't fetched again.
   */
  async function bringHere(files) {
    const { got = [] } = await h.folder.notes();
    const wanted = files.filter((f) => !got.includes(f.stored) && sizeOf(path.join(down, f.stored)) !== sealedFileSize(f.size));
    if (!wanted.length) return 0;
    const letGo = await h.folder.hold('down', { waitMs: 100 });
    try {
      makeFolder(down);
      for (const file of wanted) {
        const { bavail, bsize } = fs.statfsSync(down);
        if (bavail * bsize - sealedFileSize(file.size) < FREE_LEFT) throw new HireError('HIRE_DISK_FULL');
        await fetchRest(path.join(down, file.stored), file);
      }
      return wanted.length;
    } finally { letGo(); }
  }

  const openAt = async (part, file, plain) => {
    const f = await fsp.open(plain, 'wx', 0o600);
    try {
      await openFileInto(fs.createReadStream(part), file, {
        write: (piece) => f.writeFile(piece),
        finish: () => f.sync(),
        discard: () => fsp.rm(plain, { force: true }),
      });
    } finally { await f.close(); }
  };

  /** Into its place in one step, also when that is on another disk. */
  async function moveTo(plain, into, stored) {
    const place = path.join(into, stored);
    try { fs.renameSync(plain, place); } catch (e) {
      if (e.code !== 'EXDEV') throw e;
      const next = path.join(into, `.${stored}.${crypto.randomBytes(6).toString('hex')}.tmp`);
      try {
        await writeAll(next, fs.createReadStream(plain), 'wx');
        fs.renameSync(next, place);
      } catch (x) {
        cleanUp(() => fs.rmSync(next, { force: true }));
        throw x;
      }
      fs.rmSync(plain);
    }
    flushFolder(into);
    return place;
  }

  /**
   * Gets a file of the other side, or one of this side. `file` is its entry in the `files` of a message, `into` a folder that is
   * there. Gives where it lies (`into/<32 hex digits>`), and its name and type as texts of the other side. `check`: SovGuard couldn't
   * look at all of it, see look-at.js. One that it holds back isn't fetched or asked about again before a person lets it through.
   */
  async function getFile({ file, into, waitMs = 5000 }) {
    const isFile = STORED.test(String(file?.stored)) && Number.isSafeInteger(file.size) && file.size >= 0 && file.size <= HIRE_FILE_MAX;
    if (!isFile) throw new HireError('HIRE_VALUE', { field: 'file' });
    if (typeof into !== 'string' || !path.isAbsolute(into) || !ifThere(() => fs.statSync(into).isDirectory())) throw new HireError('HIRE_VALUE', { field: 'into' });
    const letGo = await h.folder.hold('down', { waitMs: Math.max(waitMs, 1000) });
    try {
      const held = (await h.folder.notes()).held.find((x) => x.hash === file.stored);
      if (held) throw heldError(held);
      makeFolder(down);
      for (const n of fs.readdirSync(down)) if (n.endsWith('.open')) fs.rmSync(path.join(down, n), { force: true }); // opened by a program that was killed
      const part = path.join(down, file.stored);
      const plain = path.join(down, `${file.stored}.open`);
      for (let round = 1; ; round++) {
        await fetchRest(part, file);
        try { await openAt(part, file, plain); break; } catch (e) {
          if (e?.name !== 'SealedHireError') throw e;
          fs.rmSync(part, { force: true }); // other bytes than the ones that were sent: once more from the start
          if (round >= 2) throw e;
        }
      }
      try {
        const { name, type, size, stored } = file;
        const { allowed } = await h.folder.notes();
        const { no, check = null } = allowed.includes(stored) ? { check: 'allowed' } : await lookedAt(h.lookAt, { hire: h.about(), what: 'file', name, type, size, read: () => fs.createReadStream(plain) });
        if (no) {
          await h.batch((frames, notes) => {
            const isHeld = no.code !== 'SOVGUARD_NOT_CHECKED';
            h.note(notes, no.code, isHeld ? { file: stored } : { slot: 'down' });
            if (isHeld) keepIn(notes.held, { hash: stored, no: null, kind: 'file', at: new Date(h.now()).toISOString(), code: no.code, why: no.why });
          });
          if (no.code === 'SOVGUARD_TOO_LARGE') await tellLimit(say, 'file');
          throw heldError(no);
        }
        const place = await moveTo(plain, into, stored);
        await h.batch((frames, notes) => {
          clearTrouble(notes, 'down');
          notes.got ??= [];
          if (!notes.got.includes(stored)) keepIn(notes.got, stored);
        });
        fs.rmSync(part, { force: true });
        return { path: place, name, type, size, check };
      } finally { fs.rmSync(plain, { force: true }); }
    } finally { letGo(); }
  }

  /** Is there a list that didn't go yet? */
  const hasMore = () => (ifThere(() => fs.readdirSync(up)) ?? []).some((n) => n.endsWith('.json'));

  return { sendFiles, getFile, bringHere, goOn, hasMore };
}

module.exports = { createFiles };
