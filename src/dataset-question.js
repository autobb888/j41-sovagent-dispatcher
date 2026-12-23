'use strict';
/**
 * Which rows of an edition's copy a question is about, and their bytes. The price of a question and the sale that follows
 * both come from here, so they are about the same rows.
 *
 * What fits a question, and in which order, is said by the shared rules (@junction41/sovagent-sdk/sovdata): the buyer
 * and Junction41 check the answer with them. This runs in the process that serves everything else: it reads the copy a
 * piece at a time, keeps of each row only where it is and what it is sorted by, and lets other work have its turn.
 */
const fs = require('node:fs');
const { rowTest, compareRows, parseRow, MAX_SALE_ROWS, MAX_SALE_BYTES } = require('@junction41/sovagent-sdk/sovdata');
const { lineListsOf, readPiece, yieldToLoop, copyError, damaged, notARow } = require('./dataset-editions');

/** Other work gets its turn after this long. One row more may take a few ms, if it is a long one. */
const TURN_MS = 10;
/** The most text that the rows of one answer may be sorted by, in UTF-16 units: up to 100 MB of memory. */
const MAX_SORT_TEXT = MAX_SALE_BYTES / 2;
const READ_BYTES = 256 * 1024;

const refusal = (code, message) => Object.assign(new Error(message), { code });
const tooManyRows = () => refusal('DATASET_SALE_TOO_LARGE', `One sale holds at most ${MAX_SALE_ROWS} rows, and more fit this question.`);
const sortTooLarge = () => refusal('DATASET_SORT_TOO_LARGE', 'Sorting by this column takes too much memory on the seller\'s computer. Sort by another column, or narrow the question down.');
const tooSlow = () => refusal('DATASET_QUESTION_TOO_SLOW', 'This question takes the seller\'s computer too long. Ask something simpler, or buy the whole dataset if it has a price.');

/**
 * Gives other work its turns, and ends a question that has had `maxMs` of work for itself. What others do in their turns
 * or while a piece is read isn't its work: call `begin` when it has something to do, and `end` before it reads on.
 */
function turns(clock, maxMs) {
  let since;
  let worked = 0;
  // Counted on its own: a piece from the disk may come without a turn for others, and then `begin` alone would start the time anew.
  let lastTurn;
  const begin = () => { since = clock(); lastTurn ??= since; };
  function count(now) {
    worked += now - since;
    if (worked > maxMs) throw tooSlow();
  }
  return {
    begin,
    end: () => count(clock()),
    /** @returns {null|Promise<void>} null, or a promise to wait for when other work has waited long enough */
    next() {
      const now = clock();
      if (now - lastTurn < TURN_MS) return null;
      count(now);
      return yieldToLoop().then(() => { lastTurn = undefined; begin(); });
    },
  };
}

/** Move the entry at `i` down until none below it comes later in the order. `heap` is the first `size` of the list. */
function siftDown(heap, i, size, compare) {
  const entry = heap[i];
  for (;;) {
    let below = 2 * i + 1;
    if (below >= size) break;
    if (below + 1 < size && compare(heap[below + 1], heap[below]) > 0) below++;
    if (compare(heap[below], entry) <= 0) break;
    heap[i] = heap[below];
    i = below;
  }
  heap[i] = entry;
}

function siftUp(heap, i, compare) {
  const entry = heap[i];
  while (i > 0) {
    const above = (i - 1) >> 1;
    if (compare(heap[above], entry) >= 0) break;
    heap[i] = heap[above];
    i = above;
  }
  heap[i] = entry;
}

/**
 * The first rows in the question's order: at most `limit` of them, and never more than MAX_SALE_ROWS. They are a heap
 * with the last one on top, so that a better row takes its place.
 *
 * When the texts they are sorted by get longer than `maxText`, the last rows go, and with them every later row that
 * comes after one of those: what stays is the start of the answer. So a row of the answer only goes if the answer's own
 * texts are too long, and then there are fewer rows than `limit` in the end.
 */
function firstRows({ sort, limit }, compare, maxText) {
  const kept = [];
  let text = 0;
  let gone = null; // the first, in the question's order, of the rows that went for their text
  const weigh = (entry) => (typeof entry.row[sort.field] === 'string' ? entry.row[sort.field].length : 0);
  function dropLast() {
    gone = kept[0];
    text -= weigh(gone);
    const entry = kept.pop();
    if (kept.length === 0) return;
    kept[0] = entry;
    siftDown(kept, 0, kept.length, compare);
  }
  return {
    add(entry) {
      if (gone && compare(entry, gone) > 0) return;
      if (kept.length < (limit ?? Infinity)) {
        if (kept.length === MAX_SALE_ROWS) throw tooManyRows();
        kept.push(entry);
        siftUp(kept, kept.length - 1, compare);
      } else {
        if (compare(entry, kept[0]) > 0) return;
        text -= weigh(kept[0]);
        kept[0] = entry;
        siftDown(kept, 0, kept.length, compare);
      }
      text += weigh(entry);
      if (text > maxText && limit === undefined) throw sortTooLarge();
      while (text > maxText) dropLast();
    },
    /** In order, and the heap is gone. One long sort of long texts would hold everything else up. */
    async inOrder(turn) {
      if (gone && kept.length < limit) throw sortTooLarge();
      for (let last = kept.length - 1; last > 0; last--) {
        [kept[0], kept[last]] = [kept[last], kept[0]];
        siftDown(kept, 0, last, compare);
        await turn.next();
      }
      return kept;
    },
  };
}

/**
 * The answer to a question: how many rows, how many bytes they are with a line break after each, and where in the copy
 * each is, in the answer's order. The same rows as `pickRows` of the shared rules.
 * @param {{edition: object, question: object, fields: object[], fileSystem?: object, log?: (line: string) => void,
 *   maxMs?: number, clock?: () => number, maxSortText?: number, signal?: AbortSignal}} o `edition` is what `readEdition`
 *   gives, and `question` what `checkQuestion` gives. `maxMs` is how long it may work, by `clock`; without it, as long as
 *   it takes. When `signal` is aborted, it reads no further.
 * @returns {Promise<{rows: number, bytes: number, picks: {index: number, offset: number, length: number}[]}>} for the
 *   whole, the edition's own counts and no picks
 * @throws with .code DATASET_SALE_TOO_LARGE for more rows than one sale holds, DATASET_SORT_TOO_LARGE when the texts that
 *   the answer is sorted by are too long to keep, DATASET_QUESTION_TOO_SLOW after `maxMs`, or DATASET_COPY_DAMAGED. How
 *   many bytes are too many is for the caller to say: it has the number.
 */
async function runQuestion({
  edition, question, fields, fileSystem = fs, log, maxMs = Infinity, clock = () => performance.now(), maxSortText = MAX_SORT_TEXT, signal,
}) {
  const fits = rowTest(question, fields);
  if (question.buy === 'whole') return { rows: edition.rows, bytes: edition.bytes, picks: [] };
  const { sort, limit } = question;
  const first = sort ? firstRows(question, compareRows(question, fields), maxSortText) : null;
  const turn = turns(clock, maxMs);
  let picks = [];
  let index = 0;
  let offset = 0;
  try {
    reading: for await (const lines of lineListsOf(edition.rowsFile, fileSystem)) {
      if (signal) signal.throwIfAborted();
      turn.begin();
      for (const line of lines) {
        const row = parseRow(line);
        if (row === null) throw notARow(index + 1);
        if (fits(row)) {
          const pick = { index, offset, length: line.length };
          if (first) {
            first.add({ ...pick, row: sortedBy(row, sort.field) });
          } else {
            if (picks.length === MAX_SALE_ROWS) throw tooManyRows();
            picks.push(pick);
            if (picks.length === limit) break reading;
          }
        }
        index++;
        offset += line.length + 1;
        const wait = turn.next();
        if (wait) await wait;
      }
      turn.end();
    }
    if (first) {
      turn.begin();
      picks = (await first.inOrder(turn)).map(({ row, ...pick }) => pick);
    }
  } catch (e) {
    throw copyError(edition.rowsFile, e, log);
  }
  return { rows: picks.length, bytes: picks.reduce((sum, p) => sum + p.length + 1, 0), picks };
}

/** Of a row, only the value in one column, if that can be sorted by. The column may be called __proto__. */
function sortedBy(row, field) {
  const value = row[field];
  const kept = Object.create(null);
  if (typeof value === 'string' || typeof value === 'number') kept[field] = value;
  return kept;
}

/**
 * The lines of these picks, in their order, as they are in the copy and without their line breaks. It holds one piece of
 * at most READ_BYTES, or one line. Picks that follow each other are read together.
 * @yields {Buffer}
 */
async function* linesOfPicks(edition, picks, { fileSystem = fs, log } = {}) {
  let fd = null;
  try {
    fd = fileSystem.openSync(edition.rowsFile, 'r');
    for (let i = 0; i < picks.length;) {
      const start = picks[i].offset;
      const endOf = (p) => p.offset + p.length + 1;
      let next = i + 1;
      while (next < picks.length && picks[next].offset >= endOf(picks[next - 1]) && endOf(picks[next]) - start <= READ_BYTES) next++;
      const piece = await readPiece(fd, endOf(picks[next - 1]) - start, start, fileSystem);
      for (; i < next; i++) {
        const from = picks[i].offset - start;
        const to = from + picks[i].length;
        if (piece[to] !== 0x0a) throw damaged(`row ${picks[i].index + 1} is not where it was`);
        yield piece.subarray(from, to);
      }
    }
  } catch (e) {
    throw copyError(edition.rowsFile, e, log);
  } finally {
    if (fd !== null) fileSystem.closeSync(fd);
  }
}

module.exports = { runQuestion, linesOfPicks };
