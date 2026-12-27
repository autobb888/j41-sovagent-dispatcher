'use strict';
/** Sentences that the host's commands (command.js) and the owner's (owner-command.js) both print. */
const { buyerLines } = require('../offer-commands');
const { markOf } = require('../warning-mark');
const { whoCanRead } = require('@junction41/sovagent-sdk/dist/readers/index.js');
const { untrusted } = require('../untrusted');

const day = (at) => (Number.isNaN(Date.parse(at)) ? '?' : new Date(at).toISOString().slice(0, 10));
/** What an account is known for, as `warnings` of Junction41's answers has it. */
const warnings = (list) => (Array.isArray(list) ? list.map((w) => markOf([w])).filter(Boolean) : []);
/** Before anybody says yes: who sees what buyers write, in the words that those buyers get. */
function readersLines(host, owner, isGuarded) {
  const { short, aside } = whoCanRead('hire', { sovguard: isGuarded ? 'seller' : 'none', runBy: { host, owner } });
  return ['  What buyers read before a hire of it:', `    ${short}.`, ...(aside ? [`    ${aside}`] : [])];
}

/** What a listing promises, as buyers read it, and who pays that. `forOwner`: to the owner, before their yes; else to the host. */
function promiseLines(offer, { host, owner, forOwner = false }) {
  const percent = offer.terms?.refundPercent;
  const share = percent === undefined ? `Beforehand it promises no money back. After a complaint ${forOwner ? 'you decide, and what you promise then you pay' : `${owner} decides, and pays`}.`
    : percent === 0 ? 'It says that no money comes back, whatever happens. A buyer reads that first.'
      : forOwner ? `With your yes you promise every buyer ${percent}% of the price back, if they are right or nothing is delivered. You pay that out of your own wallet, and not ${host}.`
        : `${percent}% of the price comes back, if a buyer is right or nothing is delivered. ${owner} promises that with their yes, and pays it. You don't.`;
  return ['  What it promises to buyers:', ...buyerLines(offer).map((line) => `    ${line}`), `  ${share}`];
}

/**
 * The question of a command with `--yes`: `yesOf(options, undone)(question, { mustAsk, byHand })`. `mustAsk`: why a yes from beforehand isn't enough here, or null.
 * `byHand`: only somebody at a terminal can say it, and no program with `echo y`.
 * @param {object} d - { ask(question, o) }
 */
const yesOf = (d, say) => (options, undone) => async (question, { mustAsk = null, byHand = false } = {}) => {
  if (options.yes && !mustAsk) return true;
  if (mustAsk) say(options.yes ? `  --yes isn't enough here: ${mustAsk}.` : `\n  ${mustAsk[0].toUpperCase()}${mustAsk.slice(1)}.`);
  if (byHand && !process.stdin.isTTY) {
    console.error(`❌ That takes a yes that somebody types at a terminal, so ${undone}.`);
    process.exitCode = 1;
    return null;
  }
  return d.ask(`\n  ${question} (y/N) `, { undone, ...(mustAsk && { flag: null }) });
};

/** A command of these: unlocked first, and what goes wrong is one line, or one JSON object with --json. */
const runs = (d) => (fn) => async (...args) => {
  const { json } = args.at(-2);
  try { await d.unlock(); await fn(...args); } catch (e) {
    const message = untrusted(e.message, 900);
    if (json) d.print({ ok: false, code: e.code ?? 'HOSTING_FAILED', message }); else console.error(`❌ ${message}`);
    process.exitCode = 1;
  }
};

module.exports = { day, promiseLines, readersLines, runs, warnings, yesOf };
