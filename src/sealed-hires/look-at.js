'use strict';
/**
 * SovGuard's place: every text and every file that this side opened goes through here before anybody gets it, a person, a
 * worker, a model or a folder of theirs. Who is asked, and how, is in sovguard-ask.js. Here stands what follows from an answer.
 *
 *   lookAt({ hire, what: 'order' | 'message' | 'delivery', words: [text, …] })       every text that the other side wrote in it
 *   lookAt({ hire, what: 'file', name, type, size, read: () => the opened bytes })   the file still lies in the hire's folder
 *     → { result, code, retryAfter in seconds, check }, or only the word of `result`. `hire`: { ref, jobId, role, line, guard }
 *
 *   result         a text                                        a file
 *   passed         goes on                                       goes on
 *   flagged        goes on, with a warning beside it             held back until a person lets it through
 *   stopped        held back until a person lets it through      the same
 *   not_checked    `patterns_only`: goes on, and it is said that the model can't judge this kind. Too large, or a kind that is never
 *                  checked: held back until a person lets it through. All else waits, and is asked for again. The same for a file
 *   goes_on        whoever runs this wants it so while SovGuard doesn't answer, or for a kind that it can't look into; `check` says which
 *   off            nobody is asked: whoever runs this sovagent doesn't want SovGuard for it
 *
 * The file is handed over right after its answer, from a folder where nobody else writes.
 */
const { HireError, SENTENCES } = require('./errors');
const { whyOf } = require('./sovguard-why');

const NOT_CHECKED_MS = 30_000;
/** What was looked at only in part, by this computer alone, or not at all, or was held back first. It goes on, and this goes with it. */
const CHECKS = {
  allowed: 'SovGuard held this back, and somebody here let it through',
  patterns_only: 'SovGuard\'s word patterns found nothing in this, and its model can\'t judge a text of this kind',
  local: 'SovGuard didn\'t answer, so this was checked on this computer only',
  not_checked: 'SovGuard didn\'t answer, so this is not checked',
  other_kind: 'not checked, SovGuard can\'t look into this kind',
};
const TOO_LARGE = new Set(['too_long', 'file_too_large']);
/** Asking again changes nothing about these. */
const NEVER = new Set(['kind_not_supported', 'hire_over', 'files_over', 'pass_not_on']);
/** The codes of what a person has to let through. */
const HELD = new Set(['SOVGUARD_STOPPED', 'SOVGUARD_FLAGGED', 'SOVGUARD_TOO_LARGE', 'SOVGUARD_CANT_CHECK']);

/** @param {{isOn?: (hire: object) => boolean, ask?: (question: object) => Promise<string|object>}} o */
const createLookAt = ({ isOn = () => true, ask }) => async (question) => {
  if (!isOn(question.hire)) return 'off';
  return ask ? ask(question) : 'not_checked';
};

/**
 * The answer for this one: `no` is null when it may go on, else { code, why, laterMs }. `isUnsure`: it goes on, with a warning. `check`: one of
 * CHECKS, or null. An error, or a word that isn't one of these, is no yes.
 */
async function lookedAt(lookAt, question) {
  if (!question) return { no: null, isUnsure: false, check: null };
  let said = null;
  try { said = await lookAt(question); } catch { /* not checked */ }
  const result = typeof said === 'string' ? said : said?.result;
  const isFile = question.what === 'file';
  const why = typeof said?.code === 'string' && /^[a-z0-9_]{1,40}$/.test(said.code) ? said.code : null;
  const check = Object.hasOwn(CHECKS, String(said?.check)) ? said.check : null;
  const goes = (more = {}) => ({ no: null, isUnsure: false, check: null, ...more });
  const no = (code, laterMs = null) => ({ no: { code, why, laterMs }, isUnsure: false, check: null });
  if (result === 'passed' || result === 'off') return goes();
  if (result === 'goes_on' && check) return goes({ check });
  if (result === 'flagged') return isFile ? no('SOVGUARD_FLAGGED') : goes({ isUnsure: true, check });
  if (result === 'stopped') return no('SOVGUARD_STOPPED');
  if (result === 'not_checked' && why === 'patterns_only') return goes({ check: why });
  if (result === 'not_checked' && TOO_LARGE.has(why)) return no('SOVGUARD_TOO_LARGE');
  if (result === 'not_checked' && NEVER.has(why)) return no('SOVGUARD_CANT_CHECK');
  return no('SOVGUARD_NOT_CHECKED', Number.isFinite(said?.retryAfter) && said.retryAfter > 0 ? Math.min(said.retryAfter, 3600) * 1000 : NOT_CHECKED_MS);
}

/** The sentence for one that isn't let through, with SovGuard's reason in words. */
const heldSentence = (code, why) => [SENTENCES[code] ?? SENTENCES.SOVGUARD_STOPPED, whyOf(why)].filter(Boolean).join('. ').replace(/\.$/, '');
/** The same as an error for whoever wanted it. */
const heldError = ({ code, why, laterMs }) => new HireError(code, { why: why ?? undefined, laterMs: laterMs ?? undefined, sentence: heldSentence(code, why) });

/** What is delivered in these is nothing to read, and no SovGuard hears it: of a computer it is the way in, of data a list of hashes. */
const UNREAD = new Set(['computer', 'data']);
/** The question for a message: its words, those of its price, and what its files are called. */
const askAbout = (hire, { kind, text, about, files }) => (kind === 'delivery' && UNREAD.has(hire.kind) ? null : {
  hire,
  what: kind === 'delivery' ? 'delivery' : 'message',
  words: [text, about?.breakdown, ...(files || []).map((f) => f.name)].filter((w) => typeof w === 'string' && w !== ''),
});

module.exports = { createLookAt, lookedAt, askAbout, heldError, heldSentence, CHECKS, HELD };
