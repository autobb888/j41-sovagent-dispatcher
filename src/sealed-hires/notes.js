'use strict';
/**
 * What the notes of a hire say about its messages and troubles. All of it is about codes, places and hashes: no text, no key and
 * no name of a file ever stands in them.
 */
const { SENTENCES } = require('./errors');

/** So many messages of this side are remembered by the caller's number; before that only ones that were sent are forgotten. */
const SAID_KEPT = 1000;
const LIST_KEPT = 500;
const HOUR = 3600 * 1000;

/** The entry of `said` for that number: ids come from outside, and `constructor` is no message. */
const saidOf = (notes, id) => (Object.hasOwn(notes.said, id) ? notes.said[id] : null);

/** Junction41 has the message with that hash, at that place. */
function noteSent(notes, hash, no) {
  for (const s of Object.values(notes.said)) if (s.hash === hash) Object.assign(s, { no, code: null, gone: undefined });
}

function forgetOldSaid(notes) {
  const ids = Object.keys(notes.said);
  for (const id of ids) {
    if (Object.keys(notes.said).length <= SAID_KEPT) return;
    if (notes.said[id].no !== null || notes.said[id].code) delete notes.said[id];
  }
}

/** Adds to a list of the notes, which keeps the newest. */
const keepIn = (list, item) => { list.push(item); list.splice(0, Math.max(0, list.length - LIST_KEPT)); };

/** Notes a trouble. A slot holds one at a time (what stops the sending now); without one each code has its own. True when it is new. */
function noteTrouble(notes, code, { no = null, slot = code, now }) {
  const before = notes.troubles[slot];
  const isNew = before?.code !== code;
  notes.troubles[slot] = { code, no, count: isNew ? 1 : before.count + 1, since: isNew ? now : before.since, at: now };
  return isNew;
}
const clearTrouble = (notes, slot) => { delete notes.troubles[slot]; };

/** Asks for this place again later: first after an hour, then ever more rarely, at least once a day. */
function lookAgain(notes, no, code, now) {
  const before = notes.look.find((l) => l.no === no);
  const tries = (before?.tries ?? 0) + 1;
  const next = now + Math.min(HOUR * 2 ** (tries - 1), 24 * HOUR);
  if (before) Object.assign(before, { code, tries, next });
  else keepIn(notes.look, { no, code, tries, next });
}

/** One line for the log, without anything of what was read or sent. */
const lineFor = ({ jobId, ref }, code, no, file, sentence = SENTENCES[code]) => `[Sealed hire] ${jobId || ref.slice(0, 16)} ${code}${no ? ` at ${no}` : ''}${sentence ? `: ${sentence}.` : ''}${file ? ` It is a file: j41-dispatcher sealed show|allow ${jobId} --message ${file}` : ''}`;

module.exports = { saidOf, noteSent, forgetOldSaid, keepIn, noteTrouble, clearTrouble, lookAgain, lineFor };
