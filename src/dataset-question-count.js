'use strict';
/**
 * How many rows and bytes a question is, for Junction41, which works out the price and holds a hire to the answer
 * (dataset-door.js priceQuestion). A question is counted once: the answer is kept, and who asks while it is being
 * counted waits for that count.
 */
const { questionHash } = require('@junction41/sovagent-sdk/sovdata');
const { hashes } = require('./sovdata-hashes');
const { fieldsHash } = require('./dataset-editions');
const { runQuestion } = require('./dataset-question');

/** Counting 2,000,000 rows takes longer than Junction41 waits for an answer, and others may be counted first. */
const PRICE_WAIT_MS = 4000;
/** How long one count may work. Its place is for the other questions then. */
const COUNT_MAX_MS = 60_000;
/** A disk that was slow once must not refuse a question for weeks. */
const TOO_SLOW_KEPT_MS = 3_600_000;
/** What is true of a question on one edition for good, or for this computer: asking again soon would only cost the same again. */
const CANNOT_BE_ANSWERED = new Set(['DATASET_SALE_TOO_LARGE', 'DATASET_SORT_TOO_LARGE', 'DATASET_QUESTION_TOO_SLOW']);

/**
 * @param {{gated: Function, countCache: {get: Function, set: Function}, waitMs?: number, clock?: () => number}} o
 *   `gated` runs a count when it is its turn, or returns an error when too many wait. `clock`, in ms, is for COUNT_MAX_MS
 *   and TOO_SLOW_KEPT_MS.
 * @returns {(copy: object, question: object) => Promise<object>} of a copy and a checked question: {rows, bytes},
 *   {counting: true} after `waitMs`, or {error, message}
 */
function createQuestionCounts({ gated, countCache, waitMs = PRICE_WAIT_MS, clock = () => performance.now() }) {
  const running = new Map();

  /** Goes on when nobody waits any more. */
  async function count(key, copy, question) {
    const answer = await gated(async () => {
      try {
        const { rows, bytes } = await runQuestion({ edition: copy, question, fields: copy.fields, maxMs: COUNT_MAX_MS, clock });
        return { rows, bytes };
      } catch (e) {
        if (CANNOT_BE_ANSWERED.has(e.code)) return { error: e.code, message: e.message };
        throw e;
      }
    });
    if (answer.error !== 'DATASET_BUSY') {
      countCache.set(key, { answer, until: answer.error === 'DATASET_QUESTION_TOO_SLOW' ? clock() + TOO_SLOW_KEPT_MS : Infinity });
    }
    return answer;
  }

  return async function sizeOf(copy, question) {
    // Two sellers may sell the same file under one name and number and declare other fields, and then q finds other rows.
    const key = ['question', questionHash(copy.datasetId, copy.number, question, hashes), copy.sha256, fieldsHash(copy.fields)].join('|');
    const kept = countCache.get(key);
    if (kept && clock() < kept.until) return kept.answer;
    if (!running.has(key)) {
      running.set(key, count(key, copy, question).finally(() => running.delete(key)));
    }
    let timer;
    const patience = new Promise((resolve) => { timer = setTimeout(resolve, waitMs, { counting: true }); });
    try {
      return await Promise.race([running.get(key), patience]);
    } finally {
      clearTimeout(timer);
    }
  };
}

module.exports = { createQuestionCounts };
