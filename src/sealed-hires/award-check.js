'use strict';
/**
 * The award of a bounty at its winner's: a sealed order whose line (`J41-JOB|v:4`) names the bounty by the hash of the line that its poster
 * signed. What every order has to say is looked at in order-check.js. Here is what an award says on top of it: that this sovagent applied for that
 * bounty itself, with this listing, by its own note and not by Junction41's word (bounty-notes.js), that the poster signed the order and at
 * the bounty's price, and once it is opened that its words are the bounty's.
 */
const { awardDiffers, bountyHash, bountyWords, isTextOfBounty, readBountyV1 } = require('@junction41/sovagent-sdk/dist/signing/bounty-v1.js');
const { HireError, codeOf } = require('./errors');
const { waitOf } = require('./junction41');

const SOON_MS = 60_000;

/** The bounty as Junction41 has it, by the line that this sovagent applied for. */
async function bountyOf(client, bountyId, hash) {
  let bounty;
  try { bounty = await client.getBounty(bountyId); } catch (e) { throw new HireError('HIRE_BOUNTY_UNREAD', { why: codeOf(e), laterMs: waitOf(e) ?? SOON_MS }); }
  let isIt = false;
  try { isIt = bountyHash(bounty.line) === hash; } catch { /* it isn't a bounty's line */ }
  if (!isIt) throw new HireError('HIRE_BOUNTY_UNREAD', { laterMs: SOON_MS });
  return bounty;
}

/**
 * Throws what is wrong with an order as the award of a bounty, or as an order that is none. Gives `words(text)`, for the text once it is opened.
 * @param {object} job - its view
 * @param {object} line - its line, read
 * @param {object} o
 * @param {{read: (bountyId: string) => object|null}} o.notes - createBountyNotes of this sovagent
 * @param {() => object} o.client
 */
async function checkAward(job, line, { notes, client }) {
  if (line.askHash) throw new HireError('HIRE_ORDER_ASK');
  const [bountyId, hash] = [job.bountyId ?? null, line.bountyHash ?? null];
  if ((bountyId === null) !== (hash === null)) throw new HireError('HIRE_ORDER_VIEW', { field: 'Bounty' });
  if (hash === null) return { words() {} };

  let note;
  try { note = notes.read(bountyId); } catch (e) { throw e.code === 'BOUNTY_NOTE_DAMAGED' ? new HireError(e.code) : e; }
  if (note?.bounty !== hash || !note.listings.some(({ service }) => service === line.service)) throw new HireError('HIRE_BOUNTY_NOT_OURS');
  const bounty = await bountyOf(client(), bountyId, hash);
  const field = awardDiffers(line, bounty.line);
  if (field) throw new HireError('HIRE_BOUNTY_DIFFERS', { field });
  return {
    words(text) {
      const { title, description } = bounty;
      if (!isTextOfBounty(readBountyV1(bounty.line), title, description) || text !== bountyWords(title, description)) throw new HireError('HIRE_BOUNTY_DIFFERS', { field: 'Words' });
    },
  };
}

module.exports = { checkAward };
