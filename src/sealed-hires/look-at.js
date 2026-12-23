'use strict';
/**
 * SovGuard's place: every text and every file that this side opened goes through here before anybody gets it, a person, a
 * worker or a model.
 *
 *   lookAt({ hire, what: 'order' | 'message' | 'delivery', words: [text, …] })       every text that the other side wrote in it
 *   lookAt({ hire, what: 'file', name, type, size, read: () => the opened bytes })   the file still lies in the hire's folder
 *     → 'passed'        SovGuard read all of it and found nothing
 *       'flagged'       it read all of it and isn't sure: a text goes on, and whoever gets it hears of that; a file is held back
 *       'stopped'       it found something: held back until a person lets it through
 *       'not_checked'   nobody could say: it waits, and is asked for again
 *       'off'           whoever runs this sovagent doesn't want SovGuard for it
 *   or what askSovguard of the SDK gives: { result: one of these, code, retryAfter in seconds }. `hire`: { ref, jobId, role, line }.
 *
 * Until the questions to SovGuard are connected (task 6a) the settings answer. Where SovGuard is wanted that answer is
 * `not_checked`: nothing goes on as if it had been looked at. Task 6a gives `ask`:
 *
 *   async (q) => { const said = await askSovguard(guard, { ...q, mode, pass }, { timeoutMs });
 *                  return q.what === 'file' && said.result === 'passed' && !await isPassedFile(said, q.read) ? 'not_checked' : said; }
 *
 * The file is handed over right after that answer, from a folder where nobody else writes.
 */
const NOT_CHECKED_MS = 30_000;

/** @param {{isOn: (hire: object) => boolean, ask?: (question: object) => Promise<string|object>}} o */
const createLookAt = ({ isOn, ask }) => async (question) => {
  if (!isOn(question.hire)) return 'off';
  return ask ? ask(question) : 'not_checked';
};

/**
 * The answer for this one: `no` is null when it may go on, else { code, why, laterMs }. `isUnsure`: it goes on, with a warning. An error,
 * or a word that isn't one of these, is no yes.
 */
async function lookedAt(lookAt, question) {
  let said = null;
  try { said = await lookAt(question); } catch { /* not checked */ }
  const result = typeof said === 'string' ? said : said?.result;
  if (result === 'passed' || result === 'off') return { no: null, isUnsure: false };
  if (result === 'flagged' && question.what !== 'file') return { no: null, isUnsure: true };
  const why = typeof said?.code === 'string' && /^[a-z0-9_]{1,40}$/.test(said.code) ? said.code : null;
  if (result === 'stopped' || result === 'flagged') return { no: { code: 'SOVGUARD_STOPPED', why, laterMs: null } };
  return { no: { code: 'SOVGUARD_NOT_CHECKED', why, laterMs: Number.isFinite(said?.retryAfter) && said.retryAfter > 0 ? Math.min(said.retryAfter, 3600) * 1000 : NOT_CHECKED_MS } };
}

/** The question for a message: its words, those of its price, and what its files are called. */
const askAbout = (hire, { kind, text, about, files }) => ({
  hire,
  what: kind === 'delivery' ? 'delivery' : 'message',
  words: [text, about?.breakdown, ...(files || []).map((f) => f.name)].filter((w) => typeof w === 'string' && w !== ''),
});

module.exports = { createLookAt, lookedAt, askAbout };
