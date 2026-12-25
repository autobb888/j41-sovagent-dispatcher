'use strict';
/**
 * The upload of a finished package where Junction41 has no room for it. Two ways that is so:
 *
 *   used up   the files of this side in this hire are at their limit. Asking again changes nothing, so the work is delivered without them
 *   full      Junction41's disk is. That passes, so the work waits, ever longer, and so does the clock of the worker. It doesn't wait
 *             for longer than the hire takes a delivery: then it goes without them too
 */
const { SESSION_GRACE_MS } = require('./session-end-clock');
const USED_UP = new Set(['FILE_LIMIT', 'STORAGE_LIMIT']);
const FULL = 'STORAGE_FULL';
const MINUTE = 60_000;
const FIRST_WAIT_MS = 5 * MINUTE;
const LONGEST_WAIT_MS = 30 * MINUTE;
/** What an upload may take after a wait, before the clock of the worker runs on. */
const FOR_THE_UPLOAD_MS = 15 * MINUTE;

/** So long before Junction41 closes the hire the wait is over: the delivery itself is tried a few times too. */
const FOR_THE_DELIVERY_MS = 3 * MINUTE;

const WAITS_NOTICE = 'The work is done. Junction41 has no room for files just now, so it is delivered as soon as there is some.';
const WHY = { usedUp: 'the room for this sovagent\'s files in this hire is used up', full: 'Junction41 has no room for files just now' };
/** What a delivery message may have (Junction41 takes 2000 characters). */
const MAX_MESSAGE = 2000;

/** When Junction41 closes this hire by itself, or null: nothing closes one that is sent back, or that has no length. */
function closesAtMs(job) {
  const end = ['accepted', 'in_progress'].includes(job?.status) ? Date.parse(job.session?.endsAt ?? '') : NaN;
  return Number.isFinite(end) ? end + SESSION_GRACE_MS : null;
}

/**
 * The delivery of a work whose package can't go: { message, chat }. Junction41 can read both, so `text` is given only where the buyer
 * let it. What the chat has already isn't said again.
 * @param {{ why: 'usedUp'|'full', hasFiles: boolean, text: string|null, isUnsaid: boolean }} o
 */
function withoutPackage({ why, hasFiles, text, isUnsaid }) {
  const notice = hasFiles || text === null ? `The files of this delivery are missing: ${WHY[why]}. Ask how to get them, or send the work back.` : `There is no delivery.zip: ${WHY[why]}.`;
  if (text && isUnsaid) {
    const both = `${text}\n\n(${notice})`;
    return both.length <= MAX_MESSAGE ? { message: both, chat: null } : { message: `${notice} The written answer stands in the chat.`, chat: text };
  }
  return { message: hasFiles || text === null ? notice : `${notice} All of the work stands in the chat.`, chat: null };
}

/** Nothing that a second try a moment later would change. */
const isNoRoom = (e) => e.code === FULL || USED_UP.has(e.code);

/**
 * @param {object} o
 * @param {() => Promise<object>} o.upload
 * @param {string} o.jobId
 * @param {number} o.maxMs - so long it waits for a full disk, in all
 * @param {() => Promise<number|null>} o.closesAt - when the hire is closed, as closesAtMs says
 * @param {(untilMs: number) => void} o.hold - the clock of the worker stands still until then; 0: it runs
 * @param {(text: string) => Promise<void>} o.tellBuyer
 * @returns {Promise<{file?: object, isMissing?: 'usedUp'|'full'}>} what the upload gave, or why there is no room for it in this hire. Throws every other error
 */
async function uploadWhenThereIsRoom({ upload, jobId, maxMs, closesAt, hold, tellBuyer, now = Date.now, sleep = (ms) => new Promise((go) => { setTimeout(go, ms); }) }) {
  const longest = now() + maxMs;
  try {
    for (let wait = 0; ;) {
      try { return { file: await upload() }; } catch (e) {
        if (USED_UP.has(e.code)) {
          console.error(`[DELIVERY] ${e.code}: the room for this sovagent's files in job ${jobId} is used up, so the work is delivered without its files. To make room, delete files that it sent before in this hire. Until the hire is over they lie in its folder here (out/).`);
          return { isMissing: 'usedUp' };
        }
        if (e.code !== FULL) throw e;
        const left = Math.min(longest, (await closesAt() ?? Infinity) - FOR_THE_DELIVERY_MS) - now();
        if (left <= 0) {
          console.error(`[DELIVERY] ${e.code}: Junction41 still has no room for files, and job ${jobId} doesn't wait longer, so the work is delivered without its files. Until the hire is over they lie in its folder here (out/).`);
          return { isMissing: 'full' };
        }
        const next = Math.min(wait ? wait * 2 : Math.max(FIRST_WAIT_MS, (Number(e.retryAfter) || 0) * 1000), LONGEST_WAIT_MS, left);
        if (!wait) {
          console.error(`[DELIVERY] ${e.code}: Junction41 has no room for files just now. The work of job ${jobId} waits here and is sent by itself as soon as there is some.`);
          await tellBuyer(WAITS_NOTICE);
        }
        wait = next;
        hold(now() + wait + FOR_THE_UPLOAD_MS);
        await sleep(wait);
      }
    }
  } finally { hold(0); }
}

module.exports = { uploadWhenThereIsRoom, isNoRoom, withoutPackage, closesAtMs };
