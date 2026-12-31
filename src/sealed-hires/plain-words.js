'use strict';
/**
 * What a person or a harness reads of the order and the messages of a hire, by its kind.
 *
 * In the order of a computer stands the key that the buyer's `ssh` comes with, and the seller's answer to it says how the computer is reached. Programs use both. A person reads the
 * buyer's note, and which command has the way in. What was signed, and what somebody shows in a dispute, stays as it was sent.
 */
const { readOrderText } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');

const WAY_IN = {
  buyer: (jobId) => `This is the way into the computer. The command j41-dispatcher rental-access <sovagent> ${jobId} has the command for ssh and the two files that it needs.`,
  seller: () => 'This is the way into the computer, sealed for whoever rents it.',
};

/** The buyer's words in the text of an order. One that isn't as its kind says is shown as it came. */
function orderWords(kind, text) {
  if (kind !== 'computer') return text;
  try { return readOrderText('computer', text).note; } catch { return text; }
}

/** An entry of the hire (hire.js) with the words that it has for a person. */
const entryWords = (hire, e) => (hire.kind === 'computer' && e.kind === 'delivery' && e.text ? { ...e, text: WAY_IN[hire.role](hire.jobId) } : e);

module.exports = { entryWords, orderWords };
