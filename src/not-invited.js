'use strict';
/**
 * The seller's no to an order, and who gets one by itself.
 *
 * A listing can take orders by invitation (`sales-mode <sovagent> invite`): the owner picks who may order. Somebody else's order is held, and stands in
 * "Needs attention" with the command for yes and the one for no. When it is a day old and nobody has said anything, it is declined, so that the buyer doesn't
 * wait for an answer that never comes. How old it is Junction41 says, so a restart changes nothing. What was paid for it is owed back then: stranded-refunds.js
 * has it once the chain has confirmed it. A winner of a bounty is picked already.
 */
const { HIRE_DECLINE_REASONS } = require('@junction41/sovagent-sdk');
const { clearHeldHire, noteHeldHire } = require('./held-hires');
const { isSealedSale, jobPaymentReady } = require('./job-payment');
const { untrusted } = require('./untrusted');

const NOT_INVITED = 'HIRE_NOT_INVITED';
const WAIT_MS = 24 * 3600_000;
/** An order for data ends by itself after that day, and a sealed one can't be taken any more: those two are declined so much before. */
const SPARE_MS = 30 * 60_000;
/** The no didn't get through, or Junction41 refused it. It is said again after so long. */
const AGAIN_MS = 10 * 60_000;

const isRunningOut = (job) => isSealedSale(job) || Boolean(job.sealed);
/** When an order that came at `came` is declined, in milliseconds; null where nobody says when it came. */
function saysNoAt(came, isSooner) {
  const at = Date.parse(came ?? '');
  return Number.isNaN(at) ? null : at + WAIT_MS - (isSooner ? SPARE_MS : 0);
}
/** Has the seller something to give back after a no, as far as Junction41 knows? A payment that waits for its confirmations counts. The fee isn't theirs. */
const isOwedBack = (job) => Boolean(job?.payment?.txid || job?.payment?.verified);

/** What Junction41 found wrong with the answer itself: which part of it, and why. */
const faultsOf = (e) => (e?.statusCode === 400 && e.code === 'VALIDATION_ERROR' && Array.isArray(e.details) ? e.details : []);
/** Junction41 is older than the seller's no to such an order: it doesn't have this way at all, or doesn't know the reason. */
const isTooOld = (e) => (e?.statusCode === 404 && /^Route /.test(e.message)) || faultsOf(e).some((f) => f?.path?.[0] === 'reason');

/** Gives the job as it is then. Throws what Junction41 said, and DECLINE_NOT_THERE where it can't do that yet. */
async function sayNo(client, job, { reason, note }) {
  const body = { reason, ...(note && { note }) };
  try {
    return await (isSealedSale(job) ? client.declineSale(job.id, body) : client.declineJob(job.id, body));
  } catch (e) {
    if (isTooOld(e)) throw Object.assign(new Error('This Junction41 can\'t take a no to this order yet. Nothing has changed.', { cause: e }), { code: 'DECLINE_NOT_THERE' });
    const why = faultsOf(e).flatMap((f) => (typeof f?.message === 'string' ? [f.message] : [])).join(' ');
    throw why ? Object.assign(new Error(why, { cause: e }), { code: e.code, statusCode: e.statusCode }) : e;
  }
}

/** Where the seller finds what a no costs them. */
const OWED = '`j41-dispatcher refunds list` shows it once the chain has confirmed it';

/** What the owner reads in "Needs attention" and in the log. `buyer` is an i-address; it goes into a command only if it looks like one. */
function choiceOf({ agentId, jobId, buyer, paid }) {
  const who = /^i[1-9A-HJ-NP-Za-km-z]{25,40}$/.test(String(buyer ?? '')) ? buyer : '<buyer>';
  const yes = `j41-dispatcher allowlist ${agentId} add ${who}`;
  const no = `j41-dispatcher decline ${agentId} ${jobId} --reason invite_only`;
  return { yes, no, text: `Somebody whom you haven't picked has ordered from ${agentId}, which takes orders by invitation. No: ${no}. Without your answer it is declined after a day, and they read that you pick who can order.${paid
    ? ` They have paid already, so either way a no means that you give it back: ${OWED}.` : ''}` };
}

/**
 * Holds the order of somebody whom the owner hasn't picked, or declines it once it is a day old. True if it was declined.
 * @param {object} o
 * @param {object} o.job - as Junction41 shows it now
 * @param {boolean} [o.isKept] - a sealed hire keeps by itself that it is held
 */
async function holdStranger({ state, agentInfo, job, client, isKept = false, now = Date.now(), log = console }) {
  const about = { agentId: agentInfo.id, jobId: job.id, buyer: job.buyerVerusId };
  const until = saysNoAt(job.timestamps?.created ?? job.createdAt, isRunningOut(job));
  const paid = isOwedBack(job);
  const refused = (state._declineRefused ??= new Map());
  if (until !== null && now >= until && now >= (refused.get(job.id) ?? 0)) {
    try {
      await sayNo(client, job, { reason: 'invite_only' });
      refused.delete(job.id);
      clearHeldHire(state, job.id);
      log.log(`[INVITE] ${job.id} for ${agentInfo.id}: you hadn't picked its buyer after a day, so it was declined. They read that you pick who can order.${paid ? ` What they paid goes back to them: ${OWED}.` : ''}`);
      return true;
    } catch (e) {
      refused.set(job.id, now + AGAIN_MS);
      log.warn(`[INVITE] ${job.id} for ${agentInfo.id} couldn't be declined (${untrusted(e.code ?? e.message, 60)}): ${untrusted(e.message, 300)}`);
    }
  }
  if (!isKept) {
    noteHeldHire(state, { jobId: job.id, agentId: agentInfo.id, gate: { code: NOT_INVITED, message: 'you haven\'t picked its buyer', until, choice: choiceOf({ ...about, paid }) }, job, paid: paid || jobPaymentReady(job), now, log });
  }
  return false;
}

/** The owner has picked the buyer by now. */
const clearStranger = (state, jobId) => state.heldHires?.get(jobId)?.code === NOT_INVITED && clearHeldHire(state, jobId);

module.exports = { NOT_INVITED, OWED, clearStranger, HIRE_DECLINE_REASONS, choiceOf, holdStranger, isOwedBack, sayNo, saysNoAt };
