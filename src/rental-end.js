'use strict';
/**
 * When a rented computer goes at the end of what is paid. It is decided here and nowhere else, for everything that takes one back at its end: the look at all rentals once a
 * minute and a new start (compute-supply.js), and the look after each hire every ten seconds (cli.js).
 *
 * It stays after its end only while all of this is true: its hire is `delivered`, more time is agreed to or paid and that isn't settled, and the end was less than half an hour
 * ago. Where Junction41 doesn't answer, what was known last counts. In every other case the computer goes. The end is the one that is written down with the computer, so a
 * program that is started again and again keeps it no longer.
 */

/** So long a payment from before the end may still come to count. Junction41 gives one up earlier, so what it says after this is final. */
const MORE_TIME_WAIT_MS = 30 * 60_000;
/** So long Junction41 is waited for where nobody here knows of more time: some may be paid that wasn't heard of. */
const NO_ANSWER_WAIT_MS = 10 * 60_000;

/** In these a hire goes on, and time that is paid for is added. In every other state, also in one that isn't known here, it gives no time. */
const GOES_ON = new Set(['accepted', 'in_progress', 'paused', 'delivered', 'disputed', 'rework']);
const givesTime = (status) => GOES_ON.has(status);

/**
 * Until when does a computer stay that runs now, if no more time comes?
 * @param {object} is
 * @param {number} is.endsAt - the end of what is paid
 * @param {string|null} is.status - of its hire, as Junction41 says it. Where it doesn't answer, as it was seen last; null: it never was
 * @param {boolean} is.isMoreOpen - more time was agreed to or paid, and isn't settled, as far as is known
 * @param {boolean} is.isAnswered - did Junction41 answer now?
 */
function staysUntil({ endsAt, status, isMoreOpen, isAnswered }) {
  if (isMoreOpen && status === 'delivered') return endsAt + MORE_TIME_WAIT_MS;
  if (!isAnswered && (status === 'delivered' || status === null)) return endsAt + NO_ANSWER_WAIT_MS;
  return endsAt;
}

/**
 * What Junction41's list of more time says for a computer in a hire that goes on: { paid: [{ extensionId, ms }], isMoreOpen }.
 * @param {object[]} rows
 * @param {{msOf: (row: object) => number|null, isSeen: (row: object) => Promise<boolean>}} o - what a row buys, null where that is no time; and whether its payment is there
 */
async function moreTimeOf(rows, { msOf, isSeen }) {
  const more = { paid: [], isMoreOpen: false };
  for (const row of rows) {
    const ms = row?.id ? msOf(row) : null;
    if (!ms) continue;
    if (row.status === 'paid' && await isSeen(row)) more.paid.push({ extensionId: row.id, ms });
    else if (row.status === 'paid' || row.status === 'approved') more.isMoreOpen = true;
  }
  return more;
}

/**
 * For a walk through many rentals: one that can't be looked at doesn't keep the others waiting. The log names it once, and again when something else is wrong with it.
 * @param {(id: string, why: string) => void} say
 */
function createEachAlone(say) {
  const said = new Map();
  return async (id, look) => {
    try { await look(); said.delete(id); } catch (e) {
      const why = String(e?.message ?? e);
      if (said.get(id) !== why) say(id, why);
      said.set(id, why);
    }
  };
}

module.exports = { MORE_TIME_WAIT_MS, NO_ANSWER_WAIT_MS, createEachAlone, givesTime, moreTimeOf, staysUntil };
