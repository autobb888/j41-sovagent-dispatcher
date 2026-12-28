'use strict';
/**
 * Work that its buyer sends back. Junction41 sets the hire to `in_progress` again and leaves the hash of the delivery on it, so a hire
 * that has both waits for its work to be done again: nothing else leads there. (Sealed hires have a way of their own: sealed-hires/.)
 *
 * A round is one delivery that came back. It is worked on once, whoever hears of it first: a worker that still waits with the hire, or
 * a new one (reconcileOrphanedDisputes in cli.js), of which there are three. Junction41 counts how often a buyer may send work back, so
 * there is no limit here, and none of it is held against the reworks of the dispute policy.
 */
const { isLabour } = require('./labour');
const { jobHasDelivery, SENT_BACK, isSentBackKey } = require('./job-lifetime');
const { readChatSince, platformMs } = require('./answer-journal');

const SAID = 'Delivery rejected: '; // Junction41 writes the buyer's reason into the chat with this before it
const UNSAID = 'The buyer sent it back without a reason we could read.';
/** What the buyer reads as it is begun again. */
const READ_WHY = 'I have read why you sent the work back, and work on it again now.';
/** The code of a hire that is held for the seller because its work isn't done again (held-hires.js). */
const NOT_REDONE = 'SENT_BACK_NOT_DONE';
/** With these a worker leaves that didn't get it done, or got it done too late. Any other number: it broke down. */
const LEFT = { overBudget: 61, modelAway: 62, tooLate: 63 };
/** Why the clock took a round, for the seller: its worker was at it, it waited for a place, or its dispatcher was stopped. */
const LOST = { atWork: 'the new work came too late', inQueue: 'no place was free for it in time', stopped: 'this dispatcher was stopped, and its time was over before it went on' };

const isSentBack = (job) => job?.status === 'in_progress' && !job.sealed && isLabour(job) && jobHasDelivery(job);

/** Which delivery came back, or null. Junction41 takes the time of a delivery away when more time is paid for: then its hash says it. */
const roundOf = (job) => (isSentBack(job) ? String(job.timestamps?.delivered ?? job.delivery?.hash ?? job.deliveryHash) : null);

/** Which work lies there: each delivery is signed anew, also one with the same words. Without that its hash says it. */
const workOf = (job) => job?.signatures?.delivery ?? job?.delivery?.hash ?? job?.deliveryHash ?? null;

/** Junction41's clock closes a hire as delivered too, with the work that lies there. Is it still the `work` that came back? */
const isClosedWith = (job, work) => job?.status === 'delivered' && Boolean(work) && workOf(job) === work;

/** Does the hire still wait for the work of the round that it showed as `back`? The time of that delivery may be gone by `now`. */
const isStillBack = (now, back) => isSentBack(now) && workOf(now) === workOf(back) && (!now.timestamps?.delivered || roundOf(now) === roundOf(back));

/** The status under which it is remembered what a worker was told and how often one was started: each round is a status of its own. */
const statusKey = (job) => { const round = roundOf(job); return round ? `${SENT_BACK} ${round}` : job?.status; };

/**
 * What was said since the work was delivered: `words`, the buyer's as they sent it back, or null, and `isAnswered`, whether a worker
 * has said READ_WHY to it. What the buyer said of an earlier delivery isn't meant.
 */
async function readRound(client, job, { readChat = readChatSince } = {}) {
  const since = platformMs(job.timestamps?.delivered);
  const hasTime = Number.isFinite(since);
  const from = hasTime ? since : platformMs(job.timestamps?.created ?? job.createdAt);
  const chat = await readChat(client, job.id, Number.isFinite(from) ? from : 0, { attempts: 3 });
  const at = chat.findLastIndex((m) => m.senderVerusId === job.buyerVerusId && typeof m.content === 'string' && m.content.startsWith(SAID));
  const answers = chat.slice(at + 1).filter((m) => m.senderVerusId === job.sellerVerusId).map((m) => m.content);
  // Without that time the last reason may be about an earlier delivery: then its seller has written the new work after it.
  if (!hasTime && answers.some((text) => text !== READ_WHY)) return { words: null, isAnswered: false };
  return { words: chat[at]?.content.slice(SAID.length).trim() || null, isAnswered: answers.includes(READ_WHY) };
}

/** What the model is asked. */
const instructionFor = (words) => `${words ? `The buyer sent your work back: ${words}` : UNSAID}\n\nDo it again${words ? ' as they ask' : ''}, and answer with the whole work, not only with what is new in it.`;

/** Why a worker left without it. `isFinal`: another one would end the same way. `isClosed`: Junction41 takes no work for this hire any more. */
function whyLeft(code) {
  if (code === LEFT.tooLate) return { why: LOST.atWork, isFinal: true, isClosed: true };
  if (code === LEFT.overBudget) return { why: 'the model used up the part of the price that is set aside for doing it again', isFinal: true };
  return { why: code === LEFT.modelAway ? 'its model didn\'t answer' : `its worker broke down (exit ${code})`, isFinal: false };
}

/** What the seller reads of a hire that is held for this, and what they can do. `over`: where its time is over. Of money only if it cost something. */
function adviceFor({ jobId, reason, isClosed, paid }) {
  const ctl = (word) => `j41-dispatcher ctl ${word} --job ${jobId}`;
  const [end, last] = paid ? ['held-refund', 'To give the money back'] : ['held-dismiss', 'To take it off this list'];
  const over = `Its time is over, so nothing can be handed in any more. The buyer has the work that they sent back, and can complain about it. ${last}: ${ctl(end)}`;
  return {
    text: `The buyer sent the work back, and it isn't done again: ${String(reason).replace(/\.$/, '')}. ${isClosed ? over : `To try it once more: ${ctl('held-start')}. ${last}: ${ctl(end)}`}`,
    do: ctl(isClosed ? end : 'held-start'), over,
  };
}

module.exports = { SAID, READ_WHY, NOT_REDONE, LEFT, LOST, isSentBack, workOf, isStillBack, isClosedWith, roundOf, statusKey, isSentBackKey, readRound, instructionFor, whyLeft, adviceFor };
