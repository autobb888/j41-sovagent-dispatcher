'use strict';
/**
 * The way between the dispatcher and the worker of a sealed hire: what both ends have to know of it. The dispatcher's end is
 * sealed-hires/worker-way.js, the worker's is sealed-door.js.
 *
 * It is made of files, in two folders of this hire alone. Each side writes and deletes only in its own one. In a container the
 * worker can't even write in the other one, and there is nothing else that both can reach.
 *
 *   for-worker/   the dispatcher's     hire.json         the order and its terms, new at each start
 *                                      items/<n>.json    a message or a step of the hire, in order
 *                                      files/<stored>    a file of the buyer's that the worker asked for
 *                                      done/<n>.json     what became of the worker's ask with that number
 *   worker/       the worker's         has.json          { n }: all items up to this one are on its disk
 *                                      asks/<n>.json     what it wants done, in order
 *                                      send/<n>-<i>      the files that go with an ask
 *                                      … and all that is only its own: what it noted, files/ and out/
 *
 * An item goes away once `has` names it; an ask once its `done` is there, and the `done` after that. A file gets its name when it
 * is whole. So whoever is killed at whatever point finds in both folders where it was.
 */
const WAY = 'for-worker';
const WORK = 'worker';

const NUMBER_MAX = 999_999_999;
const fileOf = (n) => `${String(n).padStart(9, '0')}.json`;
const numberOf = (name) => (/^\d{9}\.json$/.test(name) ? Number(name.slice(0, 9)) : null);

/** The most that a worker hands over as one text. How much one message holds is another thing: sealed-hires/measure.js cuts it. */
const TEXT_BYTES = 1024 * 1024;
const LIMITS = {
  text: TEXT_BYTES,
  /** One ask as it lies there: JSON may need six letters for one. */
  ask: 6 * TEXT_BYTES + 20_000,
  files: 50,
  /** Of all files in one ask together. */
  bytes: 100 * 1024 * 1024,
  /** Asks that are looked at in a minute. What comes faster waits in its folder. */
  asksInAMinute: 120,
};

/** Of a file's name in a delivery: short enough for every disk. */
const NAME_BYTES = 200;

module.exports = { WAY, WORK, NUMBER_MAX, LIMITS, NAME_BYTES, fileOf, numberOf };
