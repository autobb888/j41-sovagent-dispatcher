'use strict';
/**
 * A seller lets a hire stand still, as far as its own terms go (pauseOfHire, hire-terms.js). Only its buyer can go on with it, for the fee that the terms
 * name (buyer-reactivate.js). The worker needs no word from here: it looks for itself how its hire stands (job-agent.js, sealed-hires/seller.js).
 */
const { untrusted } = require('./untrusted');

const times = (n) => (n === 1 ? 'once' : `${n} times`);
const no = (code, message, extra = {}) => ({ ok: false, code, message: `${message} Nothing was changed.`, ...extra });

/** What its seller reads before they say yes. `pause`: pauseOfHire; a number that nobody noted isn't said. `coin`: the chain's own. */
function pauseLines({ pause, count, coin }) {
  const { times: often, minutes, fee } = pause;
  return [
    often === null ? null : `By its terms this hire can be paused ${times(often)}${minutes === null ? '' : `, for at most ${minutes} minutes${often === 1 ? '' : ' each'}`}.${count ? ` It was paused ${times(count)} so far.` : ''}`,
    `Only its buyer can go on with it after that${fee === null ? '' : fee > 0 ? `, and that costs them ${fee} ${coin} and Junction41's part` : ', and that costs them nothing'}.`,
    `If they don't${minutes === null ? '' : ` within ${minutes} minutes`}, a hire that is paid ends in a dispute.`,
  ].filter(Boolean);
}

/** `pauseOf(job)`: pauseOfHire. `isComputer(job)`: a rented computer. `confirm(lines)`: shows them and asks. { ok: true, cancelled? } or { ok: false, code, message }. */
async function runSellerPause({ client, me, agentId, jobId, coin, pauseOf, isComputer, confirm }) {
  const job = await client.getJob(jobId);
  if (job.sellerVerusId !== me) return no('NOT_SELLER', `Job ${job.id} isn't a hire of ${agentId}.`);
  if (await isComputer(job)) return no('PAUSE_COMPUTER', 'A hire of a computer can\'t be paused from this program: the machine would go on, and the buyer would lose the time.');
  if (job.status !== 'in_progress') return no('INVALID_STATE', `Only a hire that is worked on can be paused, and it is ${untrusted(job.status, 30)}.`);
  const pause = pauseOf(job);
  const count = Number(job.pauseCount) || 0;
  if (pause.times === 0) return no('PAUSE_NOT_OFFERED', 'This hire can\'t be paused: its listing didn\'t say so when it was hired.');
  if (pause.times !== null && count >= pause.times) return no('PAUSE_LIMIT', `By its terms this hire can be paused ${times(pause.times)}, and that is used up.`);
  if (!await confirm(pauseLines({ pause, count, coin }))) return { ok: true, cancelled: true };
  try { await client.pauseJob(job.id); } catch (e) { return { ok: false, code: e.code ?? 'PAUSE_FAILED', message: e.message }; }
  return { ok: true };
}

module.exports = { runSellerPause };
