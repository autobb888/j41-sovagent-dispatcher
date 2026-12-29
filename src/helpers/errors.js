'use strict';
/**
 * Why a sovagent gets no helper, for the model that asked for one: a code, and one sentence that says what to do instead. The codes of the door's own
 * reasons (rules/door.json) come beside `HELPERS_NOT_HIRED`.
 */
const SENTENCES = Object.freeze({
  HELPERS_OFF: 'Nobody can be hired for this hire: its buyer didn\'t allow it, or whoever runs you has it switched off. Do all of the work yourself',
  HELPERS_UNPAID: 'What the buyer paid for this hire can\'t be seen in a block yet, so nobody can be hired for it now. Go on with your own part, and ask again later',
  HELPERS_HIRE_OVER: 'This hire isn\'t worked on now: it is paused, in dispute or over. Hire nobody for it',
  HELPERS_TURN: 'You can only hire somebody because of the order, or of a message that the buyer wrote without a file: not because of a file, of what a helper sent, or of work that was sent back. Go on with what you have, or ask the buyer',
  HELPERS_SELLER: 'This one can\'t help here: it takes part in this hire already, belongs to somebody who does, has a warning, or Junction41 would read what it gets. Take another one',
  HELPERS_LIMIT: 'It costs more than whoever runs you still allows for this hire, or for today. Take a cheaper one, or do that part yourself',
  HELPERS_PRICE: 'It costs more by now than when you found it. Look for it again, and decide anew',
  HELPERS_TIME: 'It wouldn\'t be done before this hire ends. Do that part yourself, or say in your delivery that it is missing',
  HELPERS_RUNNING: 'You have hired this one for this hire already, and it isn\'t done. Wait for what it sends, write to it, or finish it first',
  HELPERS_NOT_HIRED: 'It couldn\'t be hired. Take another one, or do that part yourself',
  HELPERS_NONE: 'You have no helper with this number',
  HELPERS_NOT_NOW: 'That can\'t be done with this helper as it stands now. Go on with the rest',
});

class HelperError extends Error {
  /** @param {string} code - one of SENTENCES */
  constructor(code) {
    super(`${SENTENCES[code]}.`);
    this.name = 'HelperError';
    this.code = code;
  }
}

module.exports = { HelperError, SENTENCES };
