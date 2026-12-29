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

const PREFIX = 'helpers:';
const nameOf = (sovagent) => PREFIX + sovagent;
/** The sovagent that this name of a program means, or null. */
const sovagentOf = (harnessId) => (String(harnessId).startsWith(PREFIX) ? String(harnessId).slice(PREFIX.length) : null);

/** @param {() => object} door - createDoor's */
function createDoorCalls(door) {
  const get = (id) => door()?.book.get(id) ?? null; // before the door is there, none of them is known
  const isUnpaid = (p) => !isOver(p.state) && !p.paid.length;
  return {
    /** The number of the purchase with this key: known before the door is asked. */
    numberOf: (sovagent, key) => idOf(nameOf(sovagent), key),
    place: (sovagent, wish, forHire) => door().place(nameOf(sovagent), { kind: 'agent', ...wish }, { forHire }),
    get,
    isOpen: (p) => Boolean(p) && !isOver(p.state),
    isUnpaid,
    messages: (p, after) => door().program.messages(p, after),
    say: (p, key, text) => door().program.say(p, createHash('sha256').update(key).digest('hex').slice(0, 32), text),
    /** No to what the seller asks for on top. */
    decline: (p, askId) => door().program.answer(p, askId, false),
    /** It is done with, as far as it goes now: what was delivered is accepted, a seller who works stops and delivers what there is, and what isn't paid is taken back. */
    finish: (p) => (p.state === 'delivered' ? door().program.accept(p) : p.paid.length ? door().program.end(p, 'I don\'t need more of it. Please deliver what you have.') : door().program.cancel(p)),
    review: (p, review) => door().program.review(p, review),
    files: (p) => p.files.map(({ no, name, size, sha256 }) => ({ no, name, size, sha256 })),
    openFile: (p, no) => door().files.open(p, no),
    /** The hire that it was bought for is over: what isn't paid is taken back, its files go, and none comes any more. */
    async close({ id }) {
      door().closeFiles(id);
      if (isUnpaid(get(id))) await door().program.cancel(get(id)).catch((e) => { if (e.code !== 'wrong_state') throw e; }); // paid in this moment: it goes on, without its files
    },
  };
}

module.exports = { createDoorCalls, nameOf, sovagentOf };
