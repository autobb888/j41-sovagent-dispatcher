'use strict';
/**
 * The upload of a finished package where Junction41 has no room for it. Two ways that is so:
 *
 *   used up   the files of this side in this hire are at their limit. Asking again changes nothing, so the work is delivered without them
 *   full      Junction41's disk is. That passes, so the work waits, ever longer, and so does the clock of the worker
 */
const USED_UP = new Set(['FILE_LIMIT', 'STORAGE_LIMIT']);
const FULL = 'STORAGE_FULL';
const MINUTE = 60_000;
const FIRST_WAIT_MS = 5 * MINUTE;
const LONGEST_WAIT_MS = 30 * MINUTE;
/** What an upload may take after a wait, before the clock of the worker runs on. */
const FOR_THE_UPLOAD_MS = 15 * MINUTE;

/** The delivery itself then, in fixed words: Junction41 can read them. */
const MISSING_NOTICE = 'The files of this delivery are missing: the room for this sovagent\'s files in this hire is used up. Ask how to get them, or send the work back.';
const WAITS_NOTICE = 'The work is done. Junction41 has no room for files just now, so it is delivered as soon as there is some.';

/** Nothing that a second try a moment later would change. */
const isNoRoom = (e) => e.code === FULL || USED_UP.has(e.code);

/**
 * @param {object} o
 * @param {() => Promise<object>} o.upload
 * @param {string} o.jobId
 * @param {number} o.maxMs - so long it waits for a full disk, in all
 * @param {(untilMs: number) => void} o.hold - the clock of the worker stands still until then; 0: it runs
 * @param {(text: string) => Promise<void>} o.tellBuyer
 * @returns {Promise<{file?: object, isMissing?: boolean}>} what the upload gave, or `isMissing`: there is no room for it in this hire. Throws every other error
 */
async function uploadWhenThereIsRoom({ upload, jobId, maxMs, hold, tellBuyer, now = Date.now, sleep = (ms) => new Promise((go) => { setTimeout(go, ms); }) }) {
  const until = now() + maxMs;
  try {
    for (let wait = 0; ;) {
      try { return { file: await upload() }; } catch (e) {
        if (USED_UP.has(e.code)) {
          console.error(`[DELIVERY] ${e.code}: the room for this sovagent's files in job ${jobId} is used up, so the work is delivered without its files. To make room, delete files that it sent before in this hire. Until the hire is over they lie in its folder here (out/).`);
          return { isMissing: true };
        }
        const next = Math.min(wait ? wait * 2 : Math.max(FIRST_WAIT_MS, (Number(e.retryAfter) || 0) * 1000), LONGEST_WAIT_MS);
        if (e.code !== FULL || now() + next > until) throw e;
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

module.exports = { uploadWhenThereIsRoom, isNoRoom, MISSING_NOTICE };
