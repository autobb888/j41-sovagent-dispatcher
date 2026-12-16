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

/**
 * @param {{gated: Function, countCache: {get: Function, set: Function}, waitMs?: number}} o `gated` runs a scan in one
 *   place of the dispatcher's scan gate, or returns an error when there is none
 * @returns {(copy: object, question: object) => Promise<object>} of a copy and a checked question: {rows, bytes},
 *   {counting: true} after `waitMs`, or {error, message}
 */
function createQuestionCounts({ gated, countCache, waitMs = PRICE_WAIT_MS }) {
  const running = new Map();

  /** Goes on when nobody waits any more. What is true of this edition for good is kept. */
  async function count(key, copy, question) {
    const answer = await gated(async () => {
      try {
        const { rows, bytes } = await runQuestion({ edition: copy, question, fields: copy.fields });
        return { rows, bytes };
      } catch (e) {
        if (e.code === 'DATASET_SALE_TOO_LARGE') return { error: e.code, message: `One sale can't hold this: ${e.message}.` };
        throw e;
      }
    });
    if (answer.error !== 'DATASET_BUSY') countCache.set(key, answer);
    return answer;
  }

  return async function sizeOf(copy, question) {
    // Two sellers may sell the same file under one name and number and declare other fields, and then q finds other rows.
    const key = ['question', questionHash(copy.datasetId, copy.number, question, hashes), copy.sha256, fieldsHash(copy.fields)].join('|');
    const kept = countCache.get(key);
    if (kept) return kept;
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
