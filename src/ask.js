'use strict';
/** What a command asks whoever runs it. */
const { createInterface } = require('node:readline');

/** The line that somebody types. Null if nobody does: the input is closed, because there is no terminal, or by Ctrl-C or Ctrl-D. */
async function askLine(question) {
  const { stdin: input, stdout: output } = process;
  if (input.readableEnded) return null; // an earlier question read to its end, and readline would wait for ever
  const rl = createInterface({ input, output });
  try {
    return await new Promise((resolve) => {
      rl.question(question, resolve);
      rl.once('close', () => resolve(null));
    });
  } finally {
    rl.close();
  }
}

/**
 * Asks for a yes: true or false. Where nobody answers, the command ends with exit code 1: a script would take 0 for a yes.
 * @param {string} question
 * @param {object} [o]
 * @param {string} [o.undone] - what didn't happen, for whoever reads it
 * @param {string|null} [o.flag] - what answers in place of a person, if anything does
 * @param {(typed: string) => boolean} [o.isYes]
 * @param {() => void} [o.end] - for a caller that has a lock to let go before it ends. It gets null as the answer
 */
async function askYes(question, { undone = 'nothing was done', flag = '--yes', isYes = (typed) => /^y(es)?$/i.test(typed), end = () => process.exit() } = {}) {
  const typed = await askLine(question);
  if (typed !== null) return isYes(typed.trim());
  console.error(`❌ Nobody answered, so ${undone}.${flag ? ` Without a terminal, pass ${flag}.` : ''}`);
  process.exitCode = 1;
  end();
  return null;
}

module.exports = { askLine, askYes };
