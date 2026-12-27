'use strict';
/** What a command asks whoever runs it. */
const { createInterface } = require('node:readline');

/** Nothing came for so long: then nothing waits any more. */
const QUIET_MS = 40;
const LOOKS = 25;
/**
 * A question is answered by what is typed after it. What waits on a terminal from before is taken and thrown away. A pipe (`echo y | …`) is
 * no terminal: what it brings was written for the question, and stays. False if Ctrl-C was in it.
 */
async function forgetTyped(input) {
  if (!input.isTTY || typeof input.setRawMode !== 'function') return true;
  let [came, isStopped] = [true, false];
  const take = (typed) => { came = true; isStopped ||= String(typed).includes('\x03'); };
  input.setRawMode(true); // else the terminal keeps a line to itself until its end
  input.on('data', take).resume(); // an earlier question paused it
  for (let i = 0; came && i < LOOKS; i++) { came = false; await new Promise((go) => { setTimeout(go, QUIET_MS); }); }
  input.off('data', take);
  input.pause();
  input.setRawMode(false);
  return !isStopped;
}

/**
 * The line that somebody types. Null if nobody does: the input is closed, because there is no terminal, or by Ctrl-C or Ctrl-D.
 * @param {{output?: object, input?: object}} [o] - `output`: where the question goes, if stdout is for a program
 */
async function askLine(question, { output = process.stdout, input = process.stdin } = {}) {
  if (input.readableEnded) return null; // an earlier question read to its end, and readline would wait for ever
  if (!await forgetTyped(input)) return null;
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

/**
 * Many questions, each with an answer for Enter: {ask, done}. Where the terminal closes before `done`, also between two of them,
 * the command ends with exit code 1.
 * @param {string} undone - what isn't done then, and how to go on
 */
function walkthrough(undone) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const closed = () => {
    console.error(`\n❌ The terminal closed before the last question, so ${undone}`);
    process.exit(1);
  };
  rl.once('close', closed);
  return {
    ask: (q, def) => new Promise((resolve) => { rl.question(`${q}${def == null ? '' : ` [${def}]`}: `, (typed) => resolve(typed.trim() || String(def ?? ''))); }),
    done: () => { rl.off('close', closed); rl.close(); },
  };
}

module.exports = { askLine, askYes, walkthrough };
