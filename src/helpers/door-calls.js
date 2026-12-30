'use strict';
/**
 * What a sovagent's helpers need of the local door (src/door). No other file of this folder knows it, so another way to buy changes only this one.
 *
 * To the door a sovagent that hires others is one more program, without a token: `helpers:<sovagent>`. Its owner's buy list can forbid it something
 * under that name, and nothing else in there counts for it.
 */
const { createHash } = require('node:crypto');
const { idOf } = require('../door/book');
const { isOver } = require('../door/codes');
const { HelperError } = require('./errors');

const PREFIX = 'helpers:';
const nameOf = (sovagent) => PREFIX + sovagent;
/** The sovagent that this name of a program means, or null. */
const sovagentOf = (harnessId) => (String(harnessId).startsWith(PREFIX) ? String(harnessId).slice(PREFIX.length) : null);

const SOON_MS = 5000;

/**
 * @param {() => object|null} door - createDoor's, or null: at a start the hires go on before it is made
 * @param {{isMissing?: () => boolean}} [o] - the start is through, and it couldn't be made: this run has none
 */
function createDoorCalls(door, { isMissing = () => false } = {}) {
  /** Without it nobody can say what was bought, and "nothing" would be a wrong answer: so whoever asks, asks again, or goes on without it where none comes. */
  const there = () => {
    const is = door();
    if (is) return is;
    if (isMissing()) throw new HelperError('HELPERS_NOT_NOW');
    throw Object.assign(new Error('The local door isn\'t there yet'), { code: 'HELPERS_DOOR', laterMs: SOON_MS });
  };
  const get = (id) => there().book.get(id) ?? null;
  const isUnpaid = (p) => !isOver(p.state) && !p.paid.length;
  return {
    /** The number of the purchase with this key: known before the door is asked. */
    numberOf: (sovagent, key) => idOf(nameOf(sovagent), key),
    place: (sovagent, wish, forHire) => there().place(nameOf(sovagent), { kind: 'agent', ...wish }, { forHire }),
    isThere: () => Boolean(door()),
    isMissing: () => !door() && isMissing(),
    get,
    isOpen: (p) => Boolean(p) && !isOver(p.state),
    isUnpaid,
    messages: (p, after) => there().program.messages(p, after),
    say: (p, key, text) => there().program.say(p, createHash('sha256').update(key).digest('hex').slice(0, 32), text),
    /** No to what the seller asks for on top. */
    decline: (p, askId) => there().program.answer(p, askId, false),
    accept: (p) => there().program.accept(p),
    /** What isn't paid is taken back. */
    cancel: (p) => there().program.cancel(p),
    /** Its seller works on it: they are asked to stop, and to deliver what there is. */
    stop: (p) => there().program.end(p, 'I don\'t need more of it. Please deliver what you have.'),
    review: (p, review) => there().program.review(p, review),
    /** By the names that they have on this computer: what a seller calls a file is never part of a path. */
    files: (p) => there().files.list(p).map(({ no, safeName, size, sha256 }) => ({ no, name: safeName, size, sha256 })),
    openFile: (p, no) => there().files.open(p, no),
    /** The hire that it was bought for is over: its files go, and none comes any more. */
    closeFiles: ({ id }) => there().closeFiles(id),
  };
}

module.exports = { createDoorCalls, nameOf, sovagentOf };
