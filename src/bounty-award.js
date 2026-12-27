'use strict';
/**
 * The award of a bounty that one of the sovagents here posted. Each winner is hired with an order of their own that names the bounty, and all of
 * them are signed in one go (the SDK's awardBounty). A bounty that was posted in the form of before is awarded in it, and so is a winner whose
 * program doesn't read an order yet.
 *
 * Who can't be hired any more is named before anything is signed, and the others are hired only after a yes to that. One who falls out after the
 * signature is named afterwards: the others are hired then. Either way the award ends the bounty, so that place in it is gone.
 */
const { hireFee } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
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
 * @param {object} o
 * @param {{awardBounty: Function}} o.agent - the poster, signed in
 * @param {string} o.bountyId
 * @param {string[]} o.applicantIds - the ids of the applications
 * @param {(line: string) => void} o.say
 * @param {(question: string) => Promise<boolean>} o.ask
 * @returns {Promise<string[]|null>} the ids of the new jobs, or null when nobody was awarded
 */
async function awardWinners({ agent, bountyId, applicantIds, say, ask }) {
  const isSaid = new Set();
  const name = ({ applicantId, message }) => { isSaid.add(applicantId); say(`  ✗ ${untrusted(message, 400)}`); };
  const done = await agent.awardBounty(bountyId, applicantIds, {
    look: async ({ winners, refused }) => {
      refused.forEach(name);
      return !refused.length || !winners.length || ask(`The award ends the bounty. You can hire who isn't in it directly. ${winners.length === 1 ? 'Hire the other one?' : `Hire the other ${winners.length}?`}`);
    },
  });
  if (!done) return null;
  done.refused.filter((one) => !isSaid.has(one.applicantId)).forEach(name);
  return done.jobsCreated.map((job) => job.id || job);
}

module.exports = { awardWinners, costLine };
