'use strict';
/**
 * Junction41's SovGuard was away, and Junction41 moved the times of a hire that has it on. It says so in the hire, as an event that
 * nobody signs. So it is a line for a person and nothing more: the times themselves stand in the job's view. Its text is only shown
 * when it is exactly the sentence that Junction41 makes of two times and a length, so no words of anybody else's come through.
 */
const PLATFORM = 'junction41';
const EVENT = 'sovguard_away';
const TIME = '(\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d UTC)';
const SENTENCE = new RegExp(`^SovGuard was away from ${TIME} to ${TIME}\\. Your times in this hire moved by ((?=\\d)(?:\\d{1,5} h ?)?(?:\\d{1,2} min ?)?(?:\\d{1,2} s)?)\\.$`);

const isAway = ({ by, event }) => by === PLATFORM && event === EVENT;

function awayLine(text) {
  const [, from, to, moved] = SENTENCE.exec(text ?? '') ?? [];
  return moved
    ? `Junction41 says that its SovGuard was away from ${from} to ${to}, and that the times of this hire moved by ${moved}.`
    : 'Junction41 says that its SovGuard was away, and that the times of this hire moved.';
}

module.exports = { awayLine, isAway };
