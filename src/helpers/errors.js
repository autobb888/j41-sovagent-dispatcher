'use strict';
/**
 * Why a sovagent gets no helper, for the model that asked for one: a code, and one sentence that says what to do instead. What it hears it may write to
 * its buyer, so nothing of the owner's stands in it: the wallet, their rules, and that something of theirs doesn't work are all `HELPERS_NOT_HIRED`, and
 * the owner reads the real reason in the log.
 */
const SENTENCES = Object.freeze({
  HELPERS_OFF: 'Nobody can be hired for this hire: its buyer didn\'t allow it, or whoever runs you has it switched off. Do all of the work yourself',
  HELPERS_UNPAID: 'What the buyer paid for this hire can\'t be seen in a block yet, so nobody can be hired for it. Do that part yourself',
  HELPERS_HIRE_OVER: 'This hire isn\'t worked on now: it is paused, in dispute or over. Hire nobody for it',
  HELPERS_TURN: 'You can only hire somebody because of the order, or of a message that the buyer wrote without a file: not because of a file, of what a helper sent, or of work that was sent back. Go on with what you have, or ask the buyer',
  HELPERS_SELLER: 'This one can\'t help here: it takes part in this hire already, belongs to somebody who does, has a warning, or Junction41 would read what it gets. Take another one',
  HELPERS_LIMIT: 'It costs more than whoever runs you still allows for this hire, or for today. Take a cheaper one, or do that part yourself',
  HELPERS_PRICE: 'It costs more by now than when you found it. Look for it again, and decide anew',
  HELPERS_TIME: 'It wouldn\'t be done before this hire ends. Do that part yourself, or say in your delivery that it is missing',
  HELPERS_RUNNING: 'You have hired this one for this hire already, and it isn\'t done. Wait for what it sends, write to it, or finish it first',
  HELPERS_WAITS: 'Nobody can say now what becomes of a helper that you asked for: its work isn\'t here, or it isn\'t at work yet. Nobody else can be hired until that is known. Go on with your own part, and do that one yourself if it can\'t wait',
  HELPERS_NOT_HIRED: 'It couldn\'t be hired. Take another one, or do that part yourself',
  HELPERS_TOO_MANY: 'Too many are hired at the same time, or were asked for in a short time. Do that part yourself, and ask for nobody else in this answer',
  HELPERS_LONG: 'That is too long for a helper. Write only what its part needs, and in fewer words',
  HELPERS_BUYER: 'Leave out who the buyer is: nobody else is to know that. Write it anew',
  HELPERS_NONE: 'You have no helper with this number',
  HELPERS_NOT_NOW: 'That can\'t be done now. Go on without it',
});

/** Said to an owner where they name who can take a sovagent back, and where a helper was refused for that. */
const SAME_OWNER = 'A sovagent that your VerusID can revoke or recover is never hired as a helper for your own hires or those of your other sovagents, because it belongs to you.';
/** `HELPERS_SELLER` by its reasons (`fault`), and the other codes that a purchase for a hire ends with, as its owner reads them. */
const FAULTS = Object.freeze({
  takes_part: 'it takes part in this hire already', belongs: 'it belongs to somebody who takes part in this hire', warning: 'something is noted about it, or about who runs it',
});
const FOR_OWNER = Object.freeze({
  HELPERS_OFF: 'helpers aren\'t allowed for this hire, or are switched off', HELPERS_UNPAID: 'the payment of this hire can\'t be seen in a block', HELPERS_HIRE_OVER: 'this hire isn\'t worked on now',
  HELPERS_TIME: 'it wouldn\'t be done before this hire ends', HELPERS_LIMIT: 'it costs more than your sums still allow for this hire or for today', SOVGUARD_OTHER_SIDE: 'Junction41 could read what it gets',
  ACCOUNT_ASKS_FOR_SOVGUARD: 'the account that pays it asks on its VerusID for Junction41\'s SovGuard, and helpers are hired without it (change it: j41-dispatcher account sovguard <account> none)',
  ACCOUNT_SOVGUARD_UNREADABLE: 'what the account that pays it says about SovGuard on its VerusID can\'t be read (write it anew: j41-dispatcher account sovguard <account> none)',
});
/** Why one wasn't hired, in words for its owner, or null where the code has none. Nothing of the hire stands in them. */
const ownerWords = ({ cause, fault }) => (cause === 'HELPERS_SELLER' ? FAULTS[fault] : FOR_OWNER[cause]) ?? null;

class HelperError extends Error {
  /** @param {string} code - one of SENTENCES */
  constructor(code) {
    super(`${SENTENCES[code]}.`);
    this.name = 'HelperError';
    this.code = code;
  }
}

module.exports = { HelperError, SAME_OWNER, SENTENCES, ownerWords };
