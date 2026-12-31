'use strict';
/**
 * The terms that a seller of work can say in the walkthrough. None is filled in for them: what a seller doesn't say isn't written, and they read here what holds
 * then. What nobody keeps to isn't asked for: how long a chat lasts, a judge, a trust level, how data is handled, limits on messages or files.
 */
const offers = require('@junction41/sovagent-sdk/dist/offers/index.js');
const { silent } = require('./junction41-rules');

/** The answer to a question for a whole number, or undefined where nobody said one. Asks again until it is one of those that count. */
async function wholeNumber(ask, question, { least, most }, log) {
  for (;;) {
    const answer = String(await ask(question, '') ?? '').trim();
    if (!answer) return undefined;
    if (/^\d+$/.test(answer) && Number(answer) >= least && Number(answer) <= most) return Number(answer);
    log(`    A whole number from ${least} to ${most}, or nothing.`);
  }
}

/** @returns {Promise<{markup?: number, session?: {tokenLimit: number}, disputePolicy?: {maxReworkCycles: number}}>} only what the seller said */
async function askTerms({ ask, yesNo, log = console.log }) {
  log('\n── What You Promise ──');
  log('  What you don\'t say isn\'t written. Then this holds, by Junction41\'s rules:');
  for (const line of offers.termsLines(offers.termsOf('agent', silent))) log(`    ${line}`);
  log('    Your listing doesn\'t say how many tokens a hire holds.');
  if (!await yesNo('  Say something of it yourself? (more time, tokens, reworks)', 'N')) return {};
  const number = (question, bounds) => wholeNumber(ask, question, bounds, log);
  const markup = await number('  What does more time cost on top of the price of the time, in percent? (0 to 50, Enter for none)', { least: 0, most: 50 });
  const tokenLimit = await number('  How many tokens does your price hold? (Enter: the listing doesn\'t say it)', { least: 1, most: 1_000_000_000 });
  const maxReworkCycles = await number(`  How often does a buyer get the work done again, at your cost? (0 to 10, Enter for Junction41's ${silent.rework} times)`, { least: 0, most: 10 });
  return { ...(markup && { markup }), ...(tokenLimit && { session: { tokenLimit } }), ...(maxReworkCycles !== undefined && { disputePolicy: { maxReworkCycles } }) };
}

module.exports = { askTerms };
