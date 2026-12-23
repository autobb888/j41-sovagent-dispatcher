'use strict';
/**
 * Tells the other side of a hire once how much SovGuard reads at a time, so that they can split what they send. It goes as a message
 * of this side, and says that a program wrote it. The number of the message is the same each time, so it goes once in a hire.
 */
const TEXTS = {
  text: 'A note of the program, not of a person: my SovGuard checks a text of up to 16 KB (about 16,000 letters), and up to 32 KB in one message. Your last long message is more, so it is held back and may not be read. Please send it in smaller parts.',
  file: 'A note of the program, not of a person: my SovGuard checks a file of up to 25 MB, and one that you sent is larger, so it is held back and may not be opened. Please send it in smaller files.',
};

/** `say` of send.js. That it can't be told now holds up nothing: whoever reads here sees why it waits. */
async function tellLimit(say, what) {
  try { await say({ id: `sovguard-limit-${what}`, kind: 'chat', text: TEXTS[what] }); } catch { /* the hire goes on */ }
}

module.exports = { tellLimit, TEXTS };
