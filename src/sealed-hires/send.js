'use strict';
/**
 * What this side says in a hire. A message is sealed and kept before anybody is told of it, and stays until Junction41 has
 * it. So after a crash the same bytes go out again, and Junction41 takes them once.
 *
 * All messages of a hire go one after the other, whoever wrote them: the dispatcher, or a command beside it. Whoever holds
 * `send.lock` sends what all of them left. When the oldest can't go, none does, but for one case: while a hire rests, chat waits
 * and the steps of the hire go past it.
 */
const { hireFrameHash, parseHireFrame } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { isFit } = require('../sealed-measure');
const { HireError, codeOf } = require('./errors');
const { fateOf, waitOf } = require('./junction41');
const { clearTrouble, forgetOldSaid, noteSent, noteTrouble, saidOf } = require('./notes');

/** How often a whole queue is sealed again in one go, when Junction41 says of its numbers that they are taken. */
const ROUNDS = 3;
/** Nobody would read these any more once the other side has lost its keys. The others are named by a step of the hire. */
const ONLY_TO_READ = new Set(['chat', 'extension_reason', 'budget_reason', 'review_note']);
const ID = /^[\x21-\x7e]{1,200}$/;

/** Something is wrong on this computer, and not on the way to Junction41 or there. */
const isOurs = (e) => e?.name === 'SealedHireError' || (e?.name === 'HireError' && e.code !== 'HIRE_PAGE_WRONG' && e.code !== 'NO_CONNECTION') || Boolean(e?.syscall);
const isChat = (frame) => parseHireFrame(frame).header.kind === 'chat';
/** What was sold goes with its step (`ready`), and Junction41 has it only then. */
const goesWithStep = (h, frame) => h.kind === 'data' && h.role === 'seller' && parseHireFrame(frame).header.kind === 'delivery';

/** Throws for words that no message holds, before anything of them is kept or goes. */
function needFit(kind, text, about) { if (!isFit(kind, text, about)) throw new HireError('HIRE_MESSAGE_TOO_LONG'); }

/** @param {object} h - the hire, as hire.js makes it for its parts */
function createSender(h) {
  /** What became of the message with this number of the caller's. */
  async function said(id) {
    const s = saidOf(await h.folder.notes(), id);
    return s && { id, kind: s.kind, hash: s.hash, commit: s.commit, no: s.no, sent: s.no !== null, code: s.code };
  }

  /** Seals a message and keeps it with what waits to be sent. The same `id` again is the same message, whatever happened in between. */
  async function keep({ id, kind, text, about, files }) {
    if (!ID.test(String(id))) throw new HireError('HIRE_VALUE', { field: 'id' });
    if (typeof text === 'string') needFit(kind, text, about);
    const { manifest: _, ...rest } = about ?? {}; // a list of files gets another hash when it has to be sealed again
    const what = h.mark([kind, text ?? null, Object.entries(rest).sort(([a], [b]) => (a < b ? -1 : 1)), files ? files.map((f) => f.hash) : null]);
    await h.batch(async (frames, notes) => {
      const before = saidOf(notes, id);
      if (before && before.what !== what) throw new HireError('HIRE_ID_USED');
      if (before) return;
      if (notes.closed) throw new HireError(notes.closed);
      if (notes.lostThere && ONLY_TO_READ.has(kind)) throw new HireError('HIRE_KEYS_LOST_THERE');
      if (kind === 'review_note' && Object.values(notes.said).some((s) => s.kind === kind && !s.code)) throw new HireError('NOTE_EXISTS');
      const { hash, commit } = files ? await frames.sealManifest(files) : await frames.seal(kind, text, about);
      notes.said[id] = { what, kind, hash, commit, no: null, code: null, at: h.now() };
      forgetOldSaid(notes);
    });
  }

  /** The same, and it is sent with all that waits before it. Throws when it can never go; `sent: false` says that it is kept and goes later. */
  async function say({ waitMs = 5000, ...message }) {
    await keep(message);
    const { code: why, laterMs = null } = await flush({ waitMs });
    const now = await said(message.id);
    if (now.code) throw new HireError(now.code);
    return now.sent ? now : { ...now, code: 'HIRE_NOT_SENT_YET', why, laterMs };
  }

  /**
   * For the message with what was sold, which goes with the seller's signature under it and never by itself: seals and keeps it as `say` does, and gives
   * { hash, frame }. `frame` is null once Junction41 has it.
   */
  async function ready(message) {
    await keep(message);
    const { said: all, frames } = await h.folder.notes();
    const { hash } = all[message.id];
    return { hash, frame: frames.unsent.find((f) => hireFrameHash(f) === hash) ?? null };
  }

  /** Seals these and all that waits once more, in their order and in one change, so that none overtakes another. `lost`: hashes that nobody has any more. */
  async function sealAgain(older, lost, notice) {
    const told = [];
    await h.batch(async (frames, notes) => {
      const before = JSON.stringify(notes);
      try {
        notes.frames.again = notes.frames.again.filter((x) => !lost.includes(x));
        for (const frame of [...older, ...await frames.unsent()]) {
          const was = hireFrameHash(frame);
          const { hash } = await frames.sealAgain(frame);
          const [id, s] = Object.entries(notes.said).find(([, x]) => x.hash === was) ?? [];
          if (s) Object.assign(s, { hash, no: null });
          told.push({ code: 'HIRE_SEALED_AGAIN', id: id ?? null, kind: parseHireFrame(frame).header.kind, was, hash });
        }
      } catch (e) {
        Object.assign(notes, JSON.parse(before)); // half a queue would go out in the wrong order
        throw e;
      }
      if (lost.length) h.note(notes, 'HIRE_OWN_LOST');
      if (told.length) h.note(notes, 'HIRE_SEALED_AGAIN');
    });
    if (lost.length) told.push({ code: 'HIRE_OWN_LOST', count: lost.length });
    for (const t of told) await notice?.(t);
  }

  /** This folder was an old copy: what may not have come is fetched from Junction41, sealed again and sent before all else. */
  async function mendOldCopy(notice) {
    const { frames } = await h.folder.notes();
    if (!frames?.again.length) return;
    const waiting = new Set(frames.unsent.map(hireFrameHash));
    const wanted = new Set(frames.again.filter((x) => !waiting.has(x)));
    const found = [];
    for (let after = 0; wanted.size;) {
      const page = await h.junction41().entries(h.jobId(), after);
      for (const e of page.entries) if (e.frame && wanted.delete(hireFrameHash(e.frame))) found.push(e.frame);
      if (!page.more) break;
      after = page.entries.at(-1).no;
    }
    await sealAgain(found, [...wanted], notice);
  }

  /** Nothing more can be written in this hire: what waits won't go either. */
  const close = (code) => h.batch(async (frames, notes) => {
    notes.closed = code;
    for (const frame of await frames.unsent()) await frames.sent(frame);
    for (const s of Object.values(notes.said)) if (s.no === null) s.code ??= code;
    clearTrouble(notes, 'send');
  });

  /** One attempt at the oldest message. Null when it went, or was dealt with. */
  async function sendOne(frame, state, notice) {
    const hash = hireFrameHash(frame);
    let refused = null;
    try {
      const { no } = await h.junction41().send(h.jobId(), frame, hash);
      await h.batch(async (frames, notes) => {
        await frames.sent(frame);
        noteSent(notes, hash, no);
        clearTrouble(notes, 'send');
      });
      return null;
    } catch (e) {
      if (isOurs(e)) throw e;
      refused = e;
    }
    const fate = fateOf(refused);
    const code = codeOf(refused);
    if (fate === 'number' && state.rounds++ < ROUNDS) { await sealAgain([], [], notice); return null; }
    if (fate === 'paused' && isChat(frame)) { state.isPaused = true; return null; }
    if (fate === 'removed') { await close(code); return { code }; }
    if (fate === 'full') {
      await h.batch(async (frames, notes) => {
        await frames.sent(frame); // it doesn't wait any more
        for (const s of Object.values(notes.said)) if (s.hash === hash) s.code = code;
        h.note(notes, code);
      });
      await notice?.({ code, hash });
      return null;
    }
    await h.batch((frames, notes) => h.note(notes, code, { slot: 'send' }));
    return { code, laterMs: waitOf(refused), isRefused: fate !== 'later' };
  }

  /**
   * Sends all that waits. `code` is null when nothing waits any more, else why; `laterMs` in milliseconds when Junction41
   * named a time. Throws only what is wrong on this computer.
   */
  async function flush({ waitMs = 5000, notice } = {}) {
    if (!h.isAccepted()) return { code: null };
    let letGo;
    try { letGo = await h.folder.hold('send', { waitMs }); } catch (e) {
      if (e.code !== 'HIRE_BUSY') throw e;
      return { code: 'HIRE_BUSY' }; // whoever has it sends this too
    }
    const state = { rounds: 0, isPaused: false };
    try {
      try { await mendOldCopy(notice); } catch (e) {
        if (isOurs(e)) throw e;
        return { code: codeOf(e), laterMs: waitOf(e) };
      }
      for (;;) {
        const unsent = (await h.folder.notes()).frames?.unsent ?? [];
        const mine = unsent.filter((f) => !goesWithStep(h, f));
        const next = mine.find((f) => !(state.isPaused && isChat(f)));
        if (!next) return { code: mine.length ? 'SESSION_PAUSED' : null };
        const stopped = await sendOne(next, state, notice);
        if (stopped) return stopped;
      }
    } finally { letGo(); }
  }

  return { say, said, ready, sealAgain: () => sealAgain([], []), flush, close };
}

module.exports = { createSender, isOurs, needFit };
