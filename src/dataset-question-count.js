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
/** How long it may take in all, with the turns of paid work and the reading. A disk that doesn't answer keeps no place. */
const COUNT_MAX_TOTAL_MS = 180_000;
/**
 * How long an outcome is kept that is also about this computer: a disk that was slow once must not refuse a question for
 * weeks. The second one says nothing about the question. It is kept so that who asks again hears it, and not "still
 * counting" again and again.
 */
const KEPT_MS = { DATASET_QUESTION_TOO_SLOW: 3_600_000, DATASET_COUNT_STALLED: 60_000 };
/** What is true of a question on one edition for good, or for this computer: asking again soon would only cost the same again. */
const CANNOT_BE_ANSWERED = new Set(['DATASET_SALE_TOO_LARGE', 'DATASET_SORT_TOO_LARGE', 'DATASET_QUESTION_TOO_SLOW']);
const STALLED = { error: 'DATASET_COUNT_STALLED', message: 'The seller\'s computer didn\'t get through with this question. Ask again later.' };

/**
 * One question on one content. Two sellers may sell the same file under one name and number and declare other fields, and
 * then q finds other rows.
 */
const questionKey = (copy, question) => ['question', questionHash(copy.datasetId, copy.number, question, hashes), copy.sha256, fieldsHash(copy.fields)].join('|');

/**
 * @param {{gated: Function, countCache: {get: Function, set: Function}, pickCache?: {set: Function}, waitMs?: number, clock?: () => number}} o
 *   `gated` runs a count when it is its turn, or returns an error when too many wait. `pickCache` gets what runQuestion
 *   found, by questionKey, for the sale that may follow. `clock`, in ms, is for COUNT_MAX_MS and KEPT_MS.
 * @returns {(copy: object, question: object, o?: {start?: boolean}) => Promise<object>} of a copy and a checked question:
 *   {rows, bytes}, {counting: true} after `waitMs`, or {error, message}. With `start: false` it says at once what it
 *   knows, and starts nothing: Junction41 asks so when nobody is waiting for the answer.
 */
function createQuestionCounts({ gated, countCache, pickCache, waitMs = PRICE_WAIT_MS, clock = () => performance.now() }) {
  const running = new Map();
  // A read that was given up and hasn't come back keeps one of Node's 4 file threads. With all 4 of them gone, the whole
  // program could read no file and look up no name, so no other count starts until it is back.
  let stuck = false;

  /** Goes on when nobody waits any more. */
  async function count(key, copy, question) {
    const answer = await gated(() => {
      if (stuck) return STALLED;
      const stop = new AbortController();
      const work = sizeIn(copy, question, stop.signal);
      return within(COUNT_MAX_TOTAL_MS, work, () => {
        stop.abort();
        stuck = true;
        work.catch(() => {}).finally(() => { stuck = false; });
        return STALLED;
      });
    });
    if (answer.error !== 'DATASET_BUSY') countCache.set(key, { answer, until: clock() + (KEPT_MS[answer.error] ?? Infinity) });
    return answer;
  }

  async function sizeIn(copy, question, signal) {
    try {
      const found = await runQuestion({ edition: copy, question, fields: copy.fields, maxMs: COUNT_MAX_MS, clock, signal });
      if (pickCache) pickCache.set(questionKey(copy, question), found);
      return { rows: found.rows, bytes: found.bytes };
    } catch (e) {
      if (CANNOT_BE_ANSWERED.has(e.code)) return { error: e.code, message: e.message };
      throw e;
    }
  }

  return async function sizeOf(copy, question, { start = true } = {}) {
    const key = questionKey(copy, question);
    const kept = countCache.get(key);
    if (kept && clock() < kept.until) return kept.answer;
    if (!start) return running.has(key) ? { counting: true } : { error: 'DATASET_NOT_COUNTED', message: 'Nobody has counted this question.' };
    if (!running.has(key)) {
      running.set(key, count(key, copy, question).finally(() => running.delete(key)));
    }
    return within(waitMs, running.get(key), () => ({ counting: true }));
  };
}

/** What `work` gives, or what `late` gives after `ms` if it isn't done by then. */
async function within(ms, work, late) {
  let timer;
  const patience = new Promise((resolve) => { timer = setTimeout(() => resolve(late()), ms); });
  try {
    return await Promise.race([work, patience]);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { createQuestionCounts, questionKey, within };
