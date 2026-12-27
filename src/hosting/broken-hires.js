'use strict';
/**
 * A guest's hire that this computer couldn't do. The buyer paid the owner, so the owner has to hear of it: the sovagent complains about its own hire at
 * Junction41. Its owner finds that on their page and in `hosted list`, with what is to be given back, and the buyer hears that the hire doesn't go on.
 */
const { buildDisputeMessage } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { buildDispute } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { OWNER_PAYS } = require('./refunds');
const { untrusted } = require('../untrusted');

const REASON = 'This sovagent couldn\'t do the hire: the computer that runs it gave up on it.';
/** A hire in another state is over, is delivered, or has a complaint already. */
const UNDER_WAY = new Set(['accepted', 'in_progress', 'paused']);
/** After a crash a worker may still go on with it. If none does for so long, none will. */
const WAIT_MS = 3600_000;
/** What Junction41 didn't take for a week isn't tried any more. */
const TRIED_MS = 7 * 86_400_000;

/** The hires in the refund queue of which the owner hasn't heard yet. `isWorking`: a worker has it, or it waits for one. */
function untold(entries, { isWorking, now }) {
  return Object.entries(entries).filter(([jobId, e]) => {
    if (e?.status !== OWNER_PAYS || !e.agentInfoId || e.isOwnerTold || e.part || e.disputeId || isWorking(jobId)) return false;
    const age = now - Date.parse(e.enqueuedAt);
    return !(age > TRIED_MS) && (Boolean(e.abandoned) || !(age < WAIT_MS));
  }).map(([jobId, e]) => ({ jobId, agentId: e.agentInfoId, ownerName: e.ownerName }));
}

/** Says it at Junction41, with the signature of the sovagent. False where there is nothing to say any more. */
async function complain({ jobId, client, key, now }) {
  const job = await client.getJob(jobId);
  if (!UNDER_WAY.has(job.status)) return false;
  const ts = Math.floor(now / 1000);
  if (job.sealed) {
    const text = buildDispute({ ref: job.jobHash, reason: null, ts });
    await client.disputeSealedHire(jobId, { text, signature: await key.signMessage(text) });
  } else await client.disputeJob(jobId, REASON, await key.signMessage(buildDisputeMessage(job.jobHash, REASON, ts)), ts);
  return true;
}

/**
 * One round, by the running dispatcher. What fails is tried again at the next one.
 * @param {object} o
 * @param {Record<string, object>} o.entries - pending-refunds.json
 * @param {(jobId: string) => boolean} o.isWorking
 * @param {(agentId: string) => Promise<{client: object, key: object}|null>} o.sovagent - null for one that isn't run here now
 * @param {(jobId: string) => void} o.told - notes that it isn't to be said again
 */
async function tellOwners({ entries, isWorking, sovagent, told, log = console.log, now = Date.now() }) {
  for (const { jobId, agentId, ownerName } of untold(entries, { isWorking, now })) {
    try {
      const is = await sovagent(agentId);
      if (!is) continue;
      const isSaid = await complain({ jobId, ...is, now });
      told(jobId);
      if (isSaid) log(`[Guest] ${agentId}: Junction41 knows now that hire ${jobId.slice(0, 8)} can't be done here. ${untrusted(ownerName || 'Its owner', 100)} finds it on their page, and gives back what is owed.`);
    } catch (e) { log(`[Guest] ${agentId}: Junction41 doesn't know yet that hire ${jobId.slice(0, 8)} can't be done here (${untrusted(e.message, 200)}). It is told again.`); }
  }
}

module.exports = { tellOwners, untold };
