'use strict';
/**
 * Disputes that Junction41 opened because nothing was delivered, in hires of offers that name no share for that, or say that nothing comes back. The dispatcher
 * promises nothing in the seller's name, so only the seller can answer, and until then the buyer has neither work nor money. So it is said again and again: at each
 * start and once a day, once as an event, in `refunds list`, and once to the buyer. What was said is kept in <dispatcher folder>/disputes-to-answer.json.
 */
const path = require('node:path');
const fs = require('node:fs');
const { ownTmp, replace } = require('./disk-files');
const { untrusted } = require('./untrusted');

const DAY_MS = 24 * 3600_000;
/** What the buyer reads in the chat of the hire, once. It names no money: whether any comes back, the seller says. */
const TO_BUYER = 'Nothing was delivered in this hire, so Junction41 opened a dispute for you. My program doesn\'t answer it: I answer it myself.';

const fileOf = (dir) => path.join(dir, 'disputes-to-answer.json');
/** { [job]: { agentId, amount, currency, buyer, isNothing, mayRedo, endsAt, isTold, isBuyerTold } }. One that can't be read is made anew by the next look. */
function load(dir) {
  try { return JSON.parse(fs.readFileSync(fileOf(dir), 'utf8')) ?? {}; } catch { return {}; }
}
function change(dir, how) {
  const all = load(dir);
  const before = JSON.stringify(all);
  how(all);
  if (JSON.stringify(all) !== before) replace(fileOf(dir), JSON.stringify(all, null, 2), { tmp: ownTmp(fileOf(dir)) });
}

/** The ones of `agentId` that nobody has to answer any more are taken out: `jobs` are all of its disputed ones, and one whose dispute couldn't be asked for stays. */
const forget = (dir, agentId, jobs, disputeOf) => change(dir, (all) => {
  for (const [id, is] of Object.entries(all)) {
    const dispute = disputeOf[id];
    if (is.agentId === agentId && (!jobs.some((job) => job?.id === id) || (dispute && dispute.action !== 'pending'))) delete all[id];
  }
});

const timeOf = (endsAt) => {
  const at = Date.parse(endsAt ?? '');
  if (!Number.isFinite(at)) return '';
  const day = `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
  return at > Date.now() ? ` Your time to answer ends at ${day}.` : ` Your time to answer ended at ${day}. You can still answer as long as the dispute is open.`;
};
/** What the seller reads of one, wherever they do. */
const sentenceOf = (id, { agentId, amount, currency, buyer, isNothing, mayRedo = true, endsAt }) => `Nothing was delivered in ${id}, and the offer ${isNothing ? 'gives nothing back then' : 'names no share that comes back'}. ${
  untrusted(buyer ?? 'The buyer', 60)} paid ${untrusted(amount ?? '?', 30)} ${untrusted(currency ?? '', 40)} and hears from you what becomes of it.${timeOf(endsAt)
} Answer it: j41-dispatcher respond-dispute ${id} --agent ${agentId} --action refund --refund-percent <1-100> --message <text>, or with --action ${mayRedo ? 'rework or ' : ''}rejected`;

/**
 * One of them was seen. Says it where it is due, sends the event once, and tells the buyer once, tried again with each look until it went out.
 * @param {object} o
 * @param {Map<string, number>} o.saidAt - when this run of the program said what: the job, or a line that isn't the same each time
 * @param {(text: string) => Promise<void>} o.tellBuyer
 */
async function seen({ dir, id, is, saidAt, say, emit, tellBuyer, now = Date.now }) {
  const before = load(dir)[id];
  if (now() - (saidAt.get(id) ?? -Infinity) >= DAY_MS) {
    say(sentenceOf(id, is));
    saidAt.set(id, now());
  }
  if (!before?.isTold) emit('dispute.needs_answer', { jobId: id, agentId: is.agentId, endsAt: is.endsAt, amount: is.amount, currency: is.currency, buyer: is.buyer });
  const isBuyerTold = Boolean(before?.isBuyerTold) || await tellBuyer(TO_BUYER).then(() => true, (e) => {
    const line = `The buyer of ${id} couldn't be told that you answer their dispute yourself (${untrusted(e.message, 200)}). It is tried again.`;
    if (now() - (saidAt.get(line) ?? -Infinity) >= DAY_MS) { say(line); saidAt.set(line, now()); }
    return false;
  });
  change(dir, (all) => { all[id] = { ...is, isTold: true, isBuyerTold }; });
}

module.exports = { TO_BUYER, change, forget, load, seen, sentenceOf };
