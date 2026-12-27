'use strict';
/** Sentences that the host's commands (command.js) and the owner's (owner-command.js) both print. */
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

/** A command of these: unlocked first, and what goes wrong is one line, or one JSON object with --json. */
const runs = (d) => (fn) => async (...args) => {
  const { json } = args.at(-2);
  try { await d.unlock(); await fn(...args); } catch (e) {
    const message = untrusted(e.message, 900);
    if (json) d.print({ ok: false, code: e.code ?? 'HOSTING_FAILED', message }); else console.error(`❌ ${message}`);
    process.exitCode = 1;
  }
};

module.exports = { day, readersLines, runs, warnings };
