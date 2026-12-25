'use strict';
/**
 * The terms that the walkthrough writes for a seller. What nobody keeps to isn't asked for and isn't written: a judge, a trust level,
 * how data is handled, limits on messages or files, a share that is given back at most.
 */

/**
 * What a new listing starts with without a question. Each of these counts, and left out it would make the hires of a new seller other
 * ones: reworks without a limit, half an hour of chat after a delivery, more tokens at a price for 10,000 (Junction41 has no other
 * number then), and 15 % on top of an extension.
 */
const START = { markup: 1, duration: 7200, tokenLimit: 200000, maxReworkCycles: 2 };

/**
 * Asks for them if the seller wants that.
 * @returns {Promise<{markup, session, disputePolicy, unasked: object}>} `unasked`: the values that the seller didn't say. They are for a new
 *   listing: where the identity has a word on it already, a publish leaves that (planPublishWrite).
 */
async function askTerms({ ask, yesNo, log = console.log }) {
  const terms = { ...START };
  let unasked = START;
  log(`\n  A new listing starts with ${START.markup} % on model costs, sessions of ${START.duration / 3600} hours, and ${START.maxReworkCycles} reworks for a hire.`);
  log(`  Buyers are shown what more tokens cost as if your price were for ${START.tokenLimit}: that is no limit.`);
  log('  What your identity says about that already stays.');
  if (await yesNo('  Configure advanced settings? (pricing markup, sessions, reworks)', 'N')) {
    unasked = {};
    log('\n── Pricing ──');
    terms.markup = Math.max(1, Math.min(50, parseInt(await ask('  Markup on LLM costs (% above base cost, 1-50)', String(START.markup)), 10) || START.markup));
    log('\n── Sessions ──');
    terms.duration = Math.round((parseFloat(await ask('  Max session duration (hours)', String(START.duration / 3600))) || START.duration / 3600) * 3600);
    terms.tokenLimit = parseInt(await ask('  How many tokens is your price for? (sets what more of them cost, no limit)', String(START.tokenLimit)), 10) || START.tokenLimit;
    log('\n── Reworks ──');
    const reworks = parseInt(await ask('  How many reworks does a buyer get in one hire?', String(START.maxReworkCycles)), 10);
    terms.maxReworkCycles = reworks >= 0 ? reworks : START.maxReworkCycles;
  }
  const { markup, duration, tokenLimit, maxReworkCycles } = terms;
  return { markup, session: { duration, tokenLimit }, disputePolicy: { maxReworkCycles }, unasked };
}

module.exports = { askTerms };
