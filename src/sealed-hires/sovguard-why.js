'use strict';
/**
 * Why SovGuard held something back, wasn't asked, or gave no answer: one fixed sentence for each code. Most of the codes are the
 * SDK's (its answers, and what the asking program finds out). The others are about the pass that Junction41 gives for its own, and
 * about the look of this computer.
 */
const { SOVGUARD_ANSWER_CODES, SOVGUARD_PROGRAM_CODES } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { answerSentence, NotChecked } = require('@junction41/sovagent-sdk/dist/sealed-hire/sovguard/reasons.js');

const OURS = {
  pass_none: 'Junction41 can\'t be reached for the pass that its SovGuard asks for. Try again later',
  pass_not_there: 'Junction41 says that its SovGuard doesn\'t run now. It is asked again',
  pass_off: 'Junction41 gives no passes for its SovGuard now. It is asked again',
  pass_not_on: 'Junction41 says that its SovGuard isn\'t on for this side of the hire, and the signed order says that it is. Ask support',
  pass_early: 'Junction41 gives a pass for this hire once the seller has taken it',
  pass_refused_twice: 'Junction41\'s SovGuard doesn\'t take the pass that Junction41 gave for it. It is asked again',
  found_here: 'SovGuard didn\'t answer, and the scanner on this computer found something that looks like orders to the program that reads this',
  files_over: 'The hire is over, and Junction41\'s SovGuard looks at no files of it any more',
  hire_over: 'The hire is over, and Junction41 gives no pass for its SovGuard any more, so nobody checks this now',
};

/** One sentence for this code, or null for none. A code that this version doesn't know gives no words of its own. */
function whyOf(code) {
  if (typeof code !== 'string') return null;
  if (Object.hasOwn(OURS, code)) return `${OURS[code]}.`;
  return SOVGUARD_PROGRAM_CODES.includes(code) && !SOVGUARD_ANSWER_CODES.includes(code) ? new NotChecked(code).message : answerSentence(code);
}

module.exports = { whyOf };
