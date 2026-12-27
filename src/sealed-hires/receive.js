'use strict';
/**
 * What comes in a hire: messages of the other side, their steps, and this side's own, in Junction41's order.
 *
 * One after the other, and the next only once the caller has the one before. A message is opened, looked at by SovGuard,
 * handed to the caller, and counts as done when the caller's promise resolves. Until then a crash or an error brings the same one
 * again, with `repeated`. What must not hold up the others goes to the side with a code, is told, and is asked for again later:
 * a message that doesn't open, one that Junction41 leaves out, one that SovGuard holds back.
 *
 * Junction41 can hold back, repeat, reorder, swap and make up. What it passes on counts only with the other side's signature
 * on it, and what it leaves out is seen by the numbers.
 */
const crypto = require('node:crypto');
const { hireFrameHash, parseHireFrame } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { readDisputeAnswerV1 } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { awayLine, isAway } = require('./away');
const { HireError, codeOf } = require('./errors');
const { askAbout, lookedAt } = require('./look-at');
const { tellLimit } = require('./sovguard-limit');
const { waitOf } = require('./junction41');
const { clearTrouble, keepIn, lookAgain, noteSent } = require('./notes');

/** How each step begins that a side signs, and that this hire has to be named in it. The answer and the yes to it have a second form, which names the money. */
const SIGNED = {
  dispute_opened: (ref) => [`J41-DISPUTE|v:2|${ref}|`],
  dispute_answered: (ref) => [`J41-DISPUTE-RESPOND|Job:${ref}|`, `J41-DISPUTE-ANSWER|v:1|${ref}|`],
  rework_accepted: (ref) => [`J41-REWORK-ACCEPT|Job:${ref}|`, `J41-REWORK-YES|v:1|${ref}|`],
  dispute_withdrawn: (ref) => [`J41-DISPUTE-WITHDRAW|Job:${ref}|`],
  keys_lost: (ref) => [`J41-KEYS-LOST|v:2|${ref}|`],
};
/** Money back, or work again for a price. An answer that can't be read could be one. */
function costsOwner(answer) {
  if (answer.startsWith('J41-DISPUTE-RESPOND|')) return !/\|Action:(?:rework|rejected)\|/.test(answer);
  try { const { action, amount } = readDisputeAnswerV1(answer); return action === 'refund' || Number(amount ?? 0) > 0; } catch { return true; }
}
/** The same bytes stay what they are: asking for them again at once changes nothing. */
const FOR_GOOD = new Set(['HIRE_FRAME_AGAIN', 'HIRE_FRAME_TOO_LATE']);
const NOT_YET = new Set(['HIRE_FRAME_GAPS', 'HIRE_FRAME_VERSION']);
/** These say that the notes of this side are wrong, and nothing about the message. */
const STOPS = new Set(['HIRE_FRAME_NOTES', 'HIRE_FRAMES_WAITING', 'HIRE_VALUE']);
const UNCHECKED_MS = 30_000;
/** So many places that were left open are asked for again in one pass. */
const LOOKS = 20;

/** @param {object} h - the hire, as hire.js makes it for its parts */
function createReceiver(h, { say, flush, close }) {
  let isFirst = true;

  /** This entry is dealt with: on with the next. `work` is saved with it, in one. */
  const goOn = (entry, isLate, work = async () => {}) => h.batch(async (frames, notes) => {
    await work(frames, notes);
    if (isLate) notes.look = notes.look.filter((l) => l.no !== entry.no);
    else notes.place = Math.max(notes.place, entry.no);
    clearTrouble(notes, 'take');
    delete notes.waits;
  });

  /** This entry has to wait, and all behind it. */
  async function stay(entry, code, { laterMs = null, hash, kind, why } = {}) {
    await h.batch((frames, notes) => {
      h.note(notes, code, { no: entry.no, slot: 'take' });
      notes.waits = { no: entry.no, code, why: why ?? null, hash: hash ?? null, kind: kind ?? null };
    });
    return { code, laterMs };
  }

  /** This one can't be used. It is told once, and asked for again where that can help. */
  async function setAside(entry, code, isLate, on) {
    await h.batch((frames, notes) => {
      if (!FOR_GOOD.has(code)) lookAgain(notes, entry.no, code, h.now());
      else notes.look = notes.look.filter((l) => l.no !== entry.no);
      if (!isLate) { notes.place = Math.max(notes.place, entry.no); h.note(notes, code, { no: entry.no }); }
    });
    if (!isLate || FOR_GOOD.has(code)) await on.notice?.({ code, no: entry.no });
    return null;
  }

  async function takeOwn(entry, isLate, on) {
    const hash = hireFrameHash(entry.frame);
    let isOld = false;
    await goOn(entry, isLate, async (frames, notes) => {
      isOld = (await frames.noteOwn(entry.frame)).oldCopy;
      if (notes.frames.unsent.includes(entry.frame)) await frames.sent(entry.frame); // the answer to it was lost on the way
      noteSent(notes, hash, entry.no);
      if (isOld) h.note(notes, 'HIRE_OLD_COPY', { no: entry.no });
    });
    if (isOld) await on.notice?.({ code: 'HIRE_OLD_COPY', no: entry.no });
    return null;
  }

  /** Opens a message of the other side; null when it was handled before. */
  async function open(entry, hash, commit) {
    const { allowed } = await h.folder.notes();
    try {
      return { isAllowed: allowed.includes(hash), m: await h.batch((frames) => frames.open(entry.frame)) };
    } catch (e) {
      if (e.code !== 'HIRE_FRAME_DONE') throw e;
      // SovGuard held it back, so it was noted as done; now a person wants it.
      if (!allowed.includes(hash)) return null;
      return { isAllowed: true, m: { ...h.frames().read(entry.frame), commit, repeated: false, missing: 0, broken: false, unseen: 0, oldCopy: false } };
    }
  }

  async function takeOther(entry, header, isLate, on) {
    const hash = hireFrameHash(entry.frame);
    const opened = await open(entry, hash, header.commit);
    if (!opened) { await goOn(entry, isLate); return null; }
    const { m, isAllowed } = opened;
    const codes = [m.missing && 'HIRE_MISSING', m.broken && 'HIRE_BROKEN', m.unseen && 'HIRE_UNSEEN', m.oldCopy && 'HIRE_OLD_COPY'].filter(Boolean);
    if (codes.length && !m.repeated) {
      await h.batch((frames, notes) => { for (const c of codes) h.note(notes, c, { no: entry.no }); });
      if (m.oldCopy) await on.notice?.({ code: 'HIRE_OLD_COPY', no: entry.no });
    }
    // Each of their messages may say it from now on, so it has a slot: then it is said once.
    if (m.oldCopyDoubted) await h.batch((frames, notes) => { h.note(notes, 'HIRE_OLD_COPY_DOUBTED', { no: entry.no, slot: 'HIRE_OLD_COPY_DOUBTED' }); });

    const { kind } = m;
    const { no, isUnsure = false, check = null } = isAllowed ? { check: 'allowed' } : await lookedAt(h.lookAt, askAbout(h.about(), m));
    if (no?.code === 'SOVGUARD_NOT_CHECKED') return stay(entry, no.code, { ...no, hash, kind });
    if (no) {
      await goOn(entry, isLate, async (frames, notes) => {
        await frames.done(hash);
        keepIn(notes.held, { hash, no: entry.no, kind, at: entry.at, code: no.code, why: no.why });
        h.note(notes, no.code, { no: entry.no });
      });
      if (no.code === 'SOVGUARD_TOO_LARGE') await tellLimit(say, 'text');
      await on.notice?.({ code: no.code, why: no.why, no: entry.no, hash, kind });
      return null;
    }

    const { oldUntil } = await h.folder.notes();
    const { ts, text, about, files, commit, missing, broken, unseen } = m;
    try {
      await on.message({ no: entry.no, at: entry.at, ts, kind, text, about, files, hash, commit, frame: entry.frame, repeated: m.repeated || entry.no <= oldUntil, isLate, missing, broken, unseen, flagged: isUnsure, check, codes });
    } catch (e) {
      return stay(entry, 'HIRE_NOT_HANDLED', { hash, kind, laterMs: waitOf(e) });
    }
    await goOn(entry, isLate, async (frames, notes) => {
      await frames.done(hash);
      notes.allowed = notes.allowed.filter((x) => x !== hash);
      if (!(await frames.status()).missing) clearTrouble(notes, 'HIRE_MISSING');
      if (!unseen) clearTrouble(notes, 'HIRE_UNSEEN');
      if (isUnsure) keepIn(notes.unsure, entry.no);
      if (check) keepIn(notes.checks ??= [], { no: entry.no, check });
    });
    return null;
  }

  /** Was this step signed by who is said to have taken it, for this hire? Null when nobody can say just now. */
  async function isProven({ event, text, signature }, by) {
    const begins = SIGNED[event];
    if (text === null) return !begins;
    // Where somebody runs the seller for its owner, what costs the owner money is the owner's to say, and that is all that they sign in a hire.
    if (h.owner && (by === h.owner ? event !== 'dispute_answered' : event === 'dispute_answered' && costsOwner(text))) return false;
    if (signature === null || !(begins ? begins(h.ref).some((b) => text.startsWith(b)) : text.includes(h.ref))) return false;
    try { return await h.checkSigned({ by, text, signature }); } catch { return null; }
  }

  async function takeEvent(entry, isLate, on) {
    if (isAway(entry)) { // nobody signs it, so it is told and changes nothing
      await goOn(entry, isLate);
      await on.notice?.({ code: 'SOVGUARD_AWAY', no: entry.no, text: awayLine(entry.text) });
      return null;
    }
    const { event, text, signature, by, no, at } = entry;
    const side = h.sideOf(by);
    const mark = text === null ? null : crypto.createHash('sha256').update(`${event}|${text}`).digest('hex').slice(0, 32);
    const { events, oldUntil } = await h.folder.notes();
    if (mark && events.includes(mark)) {
      await goOn(entry, isLate, (frames, notes) => h.note(notes, 'HIRE_EVENT_AGAIN', { no }));
      return null;
    }
    const proven = side ? await isProven(entry, by) : false;
    if (proven === null || proven === undefined) return stay(entry, 'HIRE_SIGNATURE_UNCHECKED', { laterMs: UNCHECKED_MS });
    if (!proven) return setAside(entry, 'HIRE_EVENT_UNPROVEN', isLate, on);
    try {
      await on.event({ no, at, event, by: side, isMine: side === h.role, text, signature, isSigned: text !== null, isOwners: h.owner !== null && by === h.owner, repeated: no <= oldUntil, isLate });
    } catch { return stay(entry, 'HIRE_NOT_HANDLED'); }
    await goOn(entry, isLate, (frames, notes) => {
      if (mark) keepIn(notes.events, mark);
      if (event !== 'keys_lost') return;
      if (side === h.role) h.note(notes, 'HIRE_KEYS_LOST_HERE', { no });
      else { notes.lostThere = true; h.note(notes, 'HIRE_KEYS_LOST_THERE', { no }); }
    });
    return null;
  }

  /** Null when it is dealt with, or why everything has to wait. */
  async function take(entry, on, { isLate = false, isSecond = false } = {}) {
    if (!entry.frame) return takeEvent(entry, isLate, on);
    try {
      const { header } = parseHireFrame(entry.frame);
      return await (header.sender === h.role ? takeOwn(entry, isLate, on) : takeOther(entry, header, isLate, on));
    } catch (e) {
      const code = codeOf(e);
      if (e?.name !== 'SealedHireError' || STOPS.has(code)) throw e;
      if (FOR_GOOD.has(code) || NOT_YET.has(code) || isSecond || isLate) return setAside(entry, code, isLate, on);
      // It may have been damaged on its way. Asked once more, at once.
      const again = await h.junction41().entry(h.jobId(), entry.no);
      return again?.frame && again.frame !== entry.frame ? take(again, on, { isSecond: true }) : setAside(entry, code, isLate, on);
    }
  }

  /** What was left open before: each at the start of this program, then ever more rarely. */
  async function lookBack(on) {
    const now = h.now();
    const { look } = await h.folder.notes();
    const due = look.filter((l) => isFirst || l.next <= now).slice(0, LOOKS);
    isFirst = false;
    for (const { no, code } of due) {
      const entry = await h.junction41().entry(h.jobId(), no);
      if (!entry) { await h.batch((frames, notes) => lookAgain(notes, no, code, now)); continue; }
      const stopped = await take(entry, on, { isLate: true });
      if (stopped) return stopped;
    }
    return null;
  }

  /** Junction41 has fewer entries than were handled here: it went back to a copy of its data. All are read again; what was done is known. */
  const startOver = () => h.batch((frames, notes) => {
    h.note(notes, 'HIRE_LAST_BEFORE', { no: notes.place });
    Object.assign(notes, { oldUntil: Math.max(notes.oldUntil ?? 0, notes.place), place: 0, look: [] });
    for (const s of Object.values(notes.said)) if (s.no !== null) s.gone = true; // until it is seen again
  });

  /** Places that Junction41 leaves out are noted, told, and asked for later. */
  async function noteHole(from, to, on) {
    await h.batch((frames, notes) => {
      for (let no = from; no <= to && no < from + 100; no++) lookAgain(notes, no, 'HIRE_ENTRY_MISSING', h.now());
      h.note(notes, 'HIRE_ENTRY_MISSING', { no: from });
    });
    await on.notice?.({ code: 'HIRE_ENTRY_MISSING', no: from, to });
  }

  /**
   * One pass over all that is new. `on`: { message(m), event(e), notice(n) }, see hire.js. Gives `code`: null when all is
   * done, else why it stopped; `laterMs` in milliseconds where a time is known.
   */
  async function receive(on, { waitMs = 100 } = {}) {
    if (typeof on?.message !== 'function' || typeof on.event !== 'function') throw new HireError('HIRE_VALUE', { field: 'message or event' });
    if (!h.isAccepted()) return { code: 'HIRE_NOT_ACCEPTED' };
    const letGo = await h.folder.hold('receive', { waitMs });
    let result = null;
    try {
      result = await lookBack(on) ?? await readOn(on);
    } finally { letGo(); }
    // An old copy is mended at once: until then the other side can't trust a number from here.
    if ((await h.folder.notes()).frames?.again.length) await flush({ notice: on.notice });
    return result;
  }

  async function readOn(on) {
    for (let last = null; ;) {
      const { place, oldUntil } = await h.folder.notes();
      const page = await h.junction41().entries(h.jobId(), place);
      if (page.removed) { await close('TEXTS_REMOVED'); return { code: 'TEXTS_REMOVED' }; }
      if (oldUntil === null) await h.batch((frames, notes) => { notes.oldUntil = page.last; });
      if (page.last < place) {
        if (last !== null) throw new HireError('HIRE_PAGE_WRONG'); // it says something else each time
        last = page.last;
        await startOver();
        continue;
      }
      let before = place;
      for (const entry of page.entries) {
        if (entry.no > before + 1) await noteHole(before + 1, entry.no - 1, on);
        const stopped = await take(entry, on);
        if (stopped) return stopped;
        before = entry.no;
      }
      if (page.more) continue;
      if (before < page.last) {
        // The newest are held back. They stay before the place, so each look at this hire asks for them.
        await h.batch((frames, notes) => h.note(notes, 'HIRE_ENTRY_MISSING', { no: before + 1, slot: 'end' }));
        return { code: 'HIRE_ENTRY_MISSING' };
      }
      await h.batch((frames, notes) => {
        clearTrouble(notes, 'end');
        const gone = Object.values(notes.said).filter((s) => s.gone);
        for (const s of gone) s.gone = undefined;
        if (gone.length) h.note(notes, 'HIRE_OWN_MISSING');
      });
      return { code: null };
    }
  }

  return { receive };
}

module.exports = { createReceiver };
