'use strict';
/**
 * What Junction41 says about its room for the files of sealed hires, when there isn't enough. The numbers are those of its answer. None
 * stands here: they differ from hire to hire, and Junction41 may change them.
 */
const { HIRE_FILES_MAX } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');

/** A delivery stops waiting for room so long before its hire ends. The longest wait between two tries is shorter (seller.js). */
const BEFORE_END_MS = 35 * 60_000;
/** Every other reason may be gone at the next try. Junction41 closes a hire 10 minutes after its end, and a worker's delivery is tried at least every 5 (worker-way.js). */
const AFTER_END_MS = 3 * 60_000;
/** So long a delivery waits in all, also where nothing closes the hire: as in a hire that Junction41 can read (job-agent.js). */
const LONGEST_MS = 6 * 3600_000;

const isBytes = (v) => Number.isFinite(v) && v >= 0;
const mb = (bytes) => { const n = bytes / 1024 ** 2; return `${n < 9.95 ? n.toFixed(1) : Math.round(n)} MB`; };
const minute = (ms) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

/** The numbers in that error, in bytes and ms, or null: an older Junction41 says none. */
function roomOf(e) {
  const { usedBytes: used, allowedBytes: allowed, neededBytes: needed, nextFreeAt = null } = e?.details ?? {};
  if (![used, allowed, needed].every(isBytes)) return null;
  const at = typeof nextFreeAt === 'string' ? Date.parse(nextFreeAt) : NaN;
  return { used, allowed, needed, freeAt: Number.isNaN(at) ? null : at };
}

/** Is it the bytes that are too many? There is a limit for the number of files too, under the same code. */
const isTooLarge = (room) => room !== null && room.used + room.needed > room.allowed;

/** For whoever sends the files: a sentence with the numbers, or undefined where the one without them is right (errors.js). */
function sentenceFor(code, room) {
  if (!isTooLarge(room)) return undefined;
  const { used, allowed, needed, freeAt } = room;
  if (code === 'FILES_FULL') return `Your files in this hire take up ${mb(used)} at Junction41 of the ${mb(allowed)} that each side may have in it, and this one needs ${mb(needed)}. A hire has at most ${HIRE_FILES_MAX} files of each side`;
  if (code === 'STORAGE_ALLOWANCE') return `Your files in hires like this one take up ${mb(used)} at Junction41 of the ${mb(allowed)} that they may have, and this one needs ${mb(needed)}. ${freeAt === null ? 'Files go some days after their hire has ended, and none of these goes soon' : `The next of them is deleted there by ${minute(freeAt)}`}`;
  return undefined;
}

/** For the other side, under a text that goes without its files. Nothing about how much the sender has elsewhere. `reason`: the code behind HIRE_FILES_LATE. */
function missingFor(code, room, reason = null) {
  const why = code === 'STORAGE_ALLOWANCE' ? 'Junction41 has no room for them before this hire ends'
    : code === 'HIRE_FILES_LATE' ? (reason === 'STORAGE_FULL' ? 'Junction41 has no room for files just now' : 'they couldn\'t be sent to Junction41 in time')
      : code === 'FILES_FULL' && isTooLarge(room) ? `each side can send ${mb(room.allowed)} of files in this hire`
        : 'this hire has no room for them';
  return `\n\n(The files of this work are missing here: ${why}. Ask how to get them.)`;
}

/**
 * Do the files of a delivery wait no longer, so that its text goes without them? `by`: when the hire ends, in ms (Infinity: nothing ends
 * it); `since`: since when they wait. An unpaid hire gets none, however long that takes.
 */
function isTooLate(code, room, { by, since = Infinity, now }) {
  if (code === 'HIRE_NOT_PAID') return false;
  const longest = since + LONGEST_MS;
  if (code === 'STORAGE_ALLOWANCE') { // it says when there is room again: is that in time?
    const until = by === Infinity ? longest : by - BEFORE_END_MS;
    return !(now < until && room !== null && room.freeAt !== null && room.freeAt <= until);
  }
  return now >= Math.min(code === 'STORAGE_FULL' ? by - BEFORE_END_MS : by + AFTER_END_MS, longest);
}

module.exports = { roomOf, sentenceFor, missingFor, isTooLate };
