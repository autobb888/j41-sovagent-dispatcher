'use strict';
/**
 * The award of a bounty that one of the sovagents here posted, as a person sees it. Each winner is hired with a sealed order of their own
 * (sealed-hires/award.js), so the poster's words to them, their work and every message are for the two sides alone.
 *
 * Who can't be hired is named before anything is signed, and the others are hired only after a yes to that. One who falls out after the signature is
 * named afterwards. The bounty stays open until it has all its winners, so a place that is left can be awarded later.
 */
const { hireFee } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { HIRE_TEXT_MAX } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { bountyWords } = require('@junction41/sovagent-sdk/dist/signing/bounty-v1.js');
const { whoCanRead } = require('@junction41/sovagent-sdk/dist/readers/index.js');
const { orderLines } = require('./sealed-hires/buyer-commands.js');
const { untrusted } = require('./untrusted.js');

const inSats = (coins) => BigInt(Math.round(Number(coins) * 1e8));
const coins = (sats) => {
  const digits = String(sats).padStart(9, '0');
  return `${digits.slice(0, -8)}.${digits.slice(-8)}`.replace(/\.?0+$/, '');
};

/** What a bounty costs its poster, with Junction41's part of each hire, to the last digit. '' for an amount that no bounty can have. */
function costLine({ amount, currency, winners }) {
  let fee;
  try { fee = hireFee(amount); } catch { return ''; }
  const all = coins((inSats(amount) + inSats(fee)) * BigInt(winners));
  return winners === 1
    ? `The winner is paid ${amount} ${currency}, and Junction41 gets ${fee} ${currency}: ${all} ${currency} in all.`
    : `Each winner is paid ${amount} ${currency}, and Junction41 gets ${fee} ${currency} for each: ${all} ${currency} for ${winners} winners.`;
}

/**
 * What the poster of this bounty can do about its winners, as choices of a menu. `buyer()`: the poster, as a buyer of sealed hires. Who was hired already isn't chosen
 * again. But where the answer to an award was lost, Junction41 may show them as chosen and nobody here has their job: then the same orders can go once more.
 */
function winnerChoices({ bounty, buyer }) {
  const waiting = (bounty.applications ?? []).filter((app) => !app.selected);
  let unheard = [];
  try { unheard = buyer().unheardOf(bounty); } catch { /* no sealed hires here: whoever chooses somebody hears why */ }
  return {
    waiting, unheard,
    choices: [
      ...(unheard.length ? [{ name: '  Ask what became of your award', value: 'again' }] : []),
      ...(waiting.length && bounty.status === 'open' ? [{ name: '  Select winners', value: 'select' }] : []),
    ],
  };
}

/** Its title and its words go into the sealed order of each winner. '' where they fit, else what to say before it is posted. */
function tooLongLine({ title, description }) {
  const has = bountyWords(title, description || title).length;
  const n = (x) => x.toLocaleString('en-US');
  return has <= HIRE_TEXT_MAX ? '' : `A bounty can have at most ${n(HIRE_TEXT_MAX)} characters, and this one has ${n(has)}, with its title. With more nobody can be hired for it. Shorten it, and send the rest once somebody is hired.`;
}

/**
 * @param {object} o
 * @param {object} o.buyer - the poster, as a buyer of sealed hires (sealed-hires/buyer.js)
 * @param {string} o.agentId - as the commands name the poster
 * @param {string} o.bountyId
 * @param {string[]} o.applicantIds - the ids of the applications
 * @param {(line: string) => void} o.say
 * @param {(question: string) => Promise<boolean>} o.ask
 * @returns {Promise<string[]|null>} the ids of the jobs, or null when nobody was hired
 */
async function awardWinners({ buyer, agentId, bountyId, applicantIds, say, ask }) {
  const name = ({ message }) => say(`  ✗ ${untrusted(message, 400)}`);
  const named = new Set();
  const is = await buyer.award({
    bountyId, applicantIds,
    agree: async ({ plans, left }) => {
      for (const one of left) { named.add(one); name(one); }
      if (!plans.length) return false;
      say(`  ${whoCanRead('bounty-award').short}. For all that follows:`);
      for (const line of new Set(plans.flatMap(({ plan }) => orderLines(plan)))) say(line);
      return !left.length || ask(`Whoever can't be hired now keeps their place, and you can award it later. ${plans.length === 1 ? 'Hire the other one?' : `Hire the other ${plans.length}?`}`);
    },
  });
  if (!is) return null;
  is.left.filter((one) => !named.has(one)).forEach(name);
  for (const { applicant } of is.open) say(`  Junction41 didn't say what became of ${untrusted(applicant, 80)}. Open the bounty again and ask what became of the award: nobody is hired twice.`);
  for (const { applicant, jobId, isAgain } of is.hired) {
    say(`  ✅ ${untrusted(applicant, 80)}: job ${untrusted(jobId, 80)}${isAgain ? ', from the award before' : ''}. Pay once they have taken it: j41-dispatcher pay ${agentId} ${untrusted(jobId, 80)}`);
  }
  return is.hired.length ? is.hired.map(({ jobId }) => jobId) : null;
}

module.exports = { awardWinners, costLine, tooLongLine, winnerChoices };
