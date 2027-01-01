'use strict';
/**
 * What the door can do with one hire of its own, sealed or readable by Junction41: the same names for both, so the steps of a purchase
 * (work.js) don't have to know which it is. The work is done where the commands do it.
 *
 *   look()               how it stands, without its words. `redo`: the seller does it again, and it can be disputed anew from `from` on (promised-work.js)
 *   fetch(into)          the delivery's files and words, saved below `into`
 *   messages(after)      what was written, and say(text, key)
 *   accept, sendBack, withdraw, cancel
 *   end(text)            the seller stops now and delivers what there is
 *   dispute(text, note)  `note` hears the signature of the complaint, and isComplaint(signature) says whether that one is what stands now
 *   costOf(askId)        what the seller asks for now, or null
 *   agree(askId)         yes to it: what is paid for it; decline(askId)
 *   reworkCost()         the price of the rework that the seller offers; acceptRework()
 *   client               Junction41, with the look before money goes in it
 *   access()             the way into what was rented (access.js). Only a sealed one has it
 *   staysUntil()         how long a rented computer is kept, if no more time comes
 */
const { createHash } = require('node:crypto');
const path = require('node:path');
const { buildCompleteMessage, buildDisputeWithdrawMessage } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { acceptBuyerRework, cancelBuyerJob, disputeBuyerJob } = require('../buyer-dispute');
const { readBuyerJobChat, sendBuyerJobChat } = require('../buyer-job-chat');
const { reworkQuote } = require('../buyer-rework');
const { runFiles } = require('../buy/files-run');
const { chatNotes } = require('../chat-notes');
const { isSystemRaisedDispute } = require('../dispute-sweep');
const { mayHaveArrived } = require('../post-outcome');
const { promisedUntil } = require('../promised-work');
const rentalEnd = require('../rental-end');
const { reviewUntil } = require('../review-window');
const { HireError } = require('../sealed-hires/errors');
const { partsOf } = require('../sealed-hires/junction41');
const { OVER } = require('../sealed-hires/steps');
const { heldError } = require('../sealed-hires/look-at');
const { saveFiles, saveText } = require('../sealed-hires/save-files');
const { dataOf, entriesOf } = require('../sealed-hires/show-hire');
const { accessOf } = require('./access');
const { text: amountText } = require('./money');

/** A readable hire with Junction41's SovGuard on is read on both sides. */
const bothRead = (isOn) => ({ toBuyer: isOn ? 'j41' : null, toSeller: isOn ? 'j41' : null, mine: null, theirs: null });
const isoOf = (seconds) => (Number.isInteger(seconds) && seconds > 0 ? new Date(seconds * 1000).toISOString() : null);
/** A step that is written down and goes out by itself counts as done: the dispatcher sends it as soon as it can. */
const kept = async (work) => { try { return await work(); } catch (e) { if (e.code !== 'HIRE_STEP_LATER') throw e; return null; } };

/** A key that tells `note` what it signed, before that goes out: so also a complaint whose answer got lost is known again. */
const noting = (key, note) => ({ signMessage: async (text) => { const signature = await key.signMessage(text); note(signature); return signature; } });

/** An amount as a purchase notes it, or null. */
const sumOf = (amount) => (amount === undefined ? null : amountText(String(amount)));

/** The entries of a chat that are for reading. */
const lineOf = (e) => ({
  no: e.no, by: e.by, at: e.at, kind: e.kind, text: e.text, ...(e.files ? { files: e.files.map(({ name, size }) => ({ name, size })) } : {}), ...(e.code ? { code: e.code } : {}), ...(e.flagged ? { flagged: true } : {}),
});

function sealedHands({ tools, me, buyer, commands, hire, job }) {
  return {
    isSealed: true,
    client: buyer.paying(hire),
    access: () => accessOf({ tools, buyer, hire, me, job }),
    async look() {
      const is = await buyer.state(hire, await buyer.view(hire));
      const { delivery } = partsOf(job);
      const { dispute } = is;
      if (is.status === 'rework' && dispute && is.disputeFrom === undefined) throw Object.assign(new Error(dispute.sentence), { code: dispute.code }); // it couldn't be read: once more
      return {
        status: is.status, reviewUntil: is.reviewUntil ?? null, sovguard: is.sovguard, isTaken: is.accepted, declined: job.declined?.reason ?? null, isPaid: Boolean(job.payment?.txid),
        delivery: is.delivery ? { key: is.delivery.hash, code: is.delivery.code, retryable: is.delivery.retryable === true, laterMs: is.delivery.laterMs, held: is.stopsAt?.code === is.delivery.code ? is.stopsAt?.hash ?? null : null, signedAt: is.delivery.code ? null : isoOf(Number(/\|Ts:(\d+)(?:\||$)/.exec(delivery?.text ?? '')?.[1])) } : null,
        redo: is.disputeFrom === undefined ? null : { from: is.disputeFrom },
        dispute: dispute && { isTheirs: dispute.by === hire.facts().to, action: dispute.action ?? null, cost: dispute.reworkCost ?? null, percent: dispute.refundPercent ?? null, code: dispute.code ?? null },
        asks: is.asks.map(({ rowId, what, amount, currency, tokens, code }) => ({ id: rowId, what: what === 'budget' ? 'budget' : 'more_time', amount: String(amount), currency, tokens: tokens ?? null, code })),
        trouble: is.alarm ?? is.code ?? null,
      };
    },
    async fetch(into) {
      const now = await buyer.view(hire);
      await buyer.catchUp(hire, now);
      const d = await buyer.delivery(hire, now);
      if (d.code) throw heldError(d);
      const saved = await saveFiles(hire, d.files, into);
      const words = d.text ? await saveText(d.text, into, 'notice.txt') : null;
      return [...saved, ...(words ? [words] : [])].map((f) => ({ name: f.name, size: f.bytes, sha256: f.sha256, path: f.path, code: f.code ?? null, retryable: f.retryable === true, laterMs: f.laterMs, held: f.stored ?? null }));
    },
    async messages(after) {
      const lines = [];
      for await (const e of entriesOf(hire, after)) if (!e.event) lines.push(lineOf(dataOf(e)));
      return lines;
    },
    say: async (text, key) => {
      const is = await buyer.say(hire, text, { id: `door-${key}` });
      return { sent: is.sent };
    },
    accept: () => kept(() => commands.accept(hire)),
    sendBack: (text) => kept(() => commands.sendBack(hire, text)),
    /** One that waits here for its turn isn't noted: whose it was isn't known then. */
    async dispute(text, note, { isProven = false } = {}) {
      const { isDone, signature } = await buyer.openDispute(hire, text, { isProven });
      if (isDone && signature) note(signature);
    },
    withdraw: () => kept(() => commands.withdraw(hire)),
    end: (text) => kept(() => commands.end(hire, text)),
    cancel: () => kept(() => commands.cancel(hire)),
    costOf: async (id) => sumOf((await buyer.state(hire, await buyer.view(hire))).asks.find((a) => a.rowId === id)?.amount),
    agree: (id) => buyer.agree(hire, id),
    decline: (id) => buyer.decline(hire, id),
    declineRework: () => buyer.declineRework(hire),
    reworkCost: async () => (await buyer.reworkOffer(hire)).cost,
    async acceptRework() {
      const is = await buyer.acceptRework(hire);
      if (!is.isDone) throw new HireError('HIRE_STEP_LATER', { why: is.why });
    },
  };
}

/** Its answers throw like those of a sealed one: {code, message}. */
const must = (is) => { if (!is.ok) throw Object.assign(new Error(is.message), { code: is.code, ...(is.retryable ? { laterMs: 30_000 } : {}) }); return is; };

function readableHands({ tools, buyerAgentId, keys, agent, job }) {
  const { client } = agent;
  const { key } = keys;
  const sum = (n) => Number(n).toFixed(8);
  /** What was asked for, by the seller or here: extensions, and requests for more budget. */
  async function rows() {
    const budgets = (await client.request('GET', `/v1/jobs/${job.id}/budget-requests`))?.data;
    return [
      ...((await client.getExtensions(job.id)) ?? []).filter((r) => r.kind !== 'rework').map((r) => ({ id: r.id, what: 'more_time', isTheirs: r.requester === job.sellerVerusId, amount: r.amount, tokens: r.estimatedTokens ?? null, status: r.status })),
      ...(Array.isArray(budgets) ? budgets : []).map((r) => ({ id: r.id, what: 'budget', isTheirs: r.requester === 'agent', amount: r.amount, tokens: null, status: r.status })),
    ];
  }
  const asked = async (id) => {
    const all = await rows();
    const row = all.find((r) => r.id === id && r.isTheirs);
    if (!row) throw new HireError('HIRE_ASK_NONE');
    return { row, all };
  };
  return {
    isSealed: false,
    client,
    async look() {
      const { status, payment, delivery } = job;
      let dispute = null;
      const redo = status === 'rework' ? { from: promisedUntil(await client.getDispute(job.id)) } : null;
      if (status === 'disputed') {
        const d = await client.getDispute(job.id);
        const is = d?.dispute ?? d;
        dispute = { isTheirs: is?.raised_by === job.sellerVerusId, action: is?.action ?? is?.response?.action ?? null, cost: is?.rework_cost ?? is?.reworkCost ?? null, percent: is?.refund_percent ?? is?.refundPercent ?? null, code: null };
      }
      const isOpen = ['accepted', 'in_progress', 'paused', 'rework', 'delivered'].includes(status);
      return {
        status, reviewUntil: reviewUntil(job), sovguard: bothRead(Boolean(job.sovguardEnabled)), isTaken: status !== 'requested', declined: job.declined?.reason ?? null, isPaid: Boolean(payment?.txid),
        delivery: delivery?.hash ? { key: delivery.hash, code: null, signedAt: delivery.signedAt ?? null } : null, dispute, redo,
        asks: isOpen ? (await rows()).filter((r) => r.isTheirs && r.status === 'pending').map(({ id, what, amount, tokens }) => ({ id, what, amount: sum(amount), currency: job.currency, tokens, code: null })) : [],
        trouble: null,
      };
    },
    async fetch(into) {
      const is = must(await runFiles({ tools, buyerAgentId, jobId: job.id, options: { out: into, yes: true }, say: () => {} }));
      const saved = is.files.map((f) => ({ name: f.name, size: f.bytes, sha256: f.sha256, path: f.path ?? path.join(into, f.name), code: null }));
      if (!is.noticeFile) return saved;
      const notice = path.join(into, is.noticeFile);
      const text = require('node:fs').readFileSync(notice);
      return [...saved, { name: is.noticeFile, size: text.length, sha256: createHash('sha256').update(text).digest('hex'), path: notice, code: null }];
    },
    async messages(after) {
      const { lines, total } = must(await readBuyerJobChat({ client, keys, jobId: job.id }));
      const first = total - lines.length;
      return lines.map((m, i) => ({ no: first + i + 1, by: m.from, at: m.createdAt ?? null, kind: 'chat', text: m.text })).filter((m) => m.no > after);
    },
    async say(text) {
      const is = must(await sendBuyerJobChat({ client, keys, key, jobId: job.id, content: text, notes: chatNotes(tools.dir) }));
      return { sent: is.sent === true };
    },
    async accept() {
      const ts = Math.floor(Date.now() / 1000);
      try { await client.completeJob(job.id, await key.signMessage(buildCompleteMessage(job.jobHash, ts)), ts); } catch (e) {
        if (!mayHaveArrived(e) || (await client.getJob(job.id)).status !== 'completed') throw e;
      }
    },
    sendBack: (text) => client.rejectDelivery(job.id, text),
    end: (text) => client.requestEndSession(job.id, text),
    dispute: async (text, note) => { must(await disputeBuyerJob({ client, keys, key: noting(key, note), jobId: job.id, reason: text })); },
    async withdraw() {
      const timestamp = Math.floor(Date.now() / 1000);
      await client.withdrawDispute(job.id, { timestamp, signature: await key.signMessage(buildDisputeWithdrawMessage(job.jobHash, timestamp)) });
    },
    cancel: async () => { must(await cancelBuyerJob({ client, keys, jobId: job.id })); },
    costOf: async (id) => sumOf((await asked(id)).row.amount),
    /** Yes to a request, for no more than `amount`. */
    async agree(id, { before = null, amount } = {}) {
      const { row, all } = await asked(id);
      const known = before ?? all.map((r) => r.id);
      if (row.what === 'more_time') {
        if (row.status === 'pending') await agent.approveMore(job.id, { what: 'time', id, maxAmount: Number(amount) });
        return { extensionId: id, amount: sum(row.amount), currency: job.currency };
      }
      if (row.status === 'pending') await agent.approveMore(job.id, { what: 'budget', id, maxAmount: Number(amount) });
      const made = (await rows()).find((r) => r.what === 'more_time' && !known.includes(r.id) && sum(r.amount) === sum(row.amount)); // an approved budget is paid as an extension of its own
      if (!made) throw new HireError('HIRE_ASK_NONE');
      return { extensionId: made.id, amount: sum(row.amount), currency: job.currency };
    },
    /** What is there before a yes, to tell afterwards which extension it made. */
    known: async () => (await rows()).map((r) => r.id),
    async decline(id) {
      const { row } = await asked(id);
      if (row.what === 'more_time') await client.rejectExtension(job.id, id);
      else await client.request('POST', `/v1/jobs/${job.id}/budget-request/${id}/decline`, {});
    },
    async reworkCost() { return String(must(await reworkQuote({ client, job })).cost); },
    async acceptRework(cost) { must(await acceptBuyerRework({ client, agent, keys, key, jobId: job.id, maxCost: Number(cost) })); },
    declineRework: () => client.declineRework(job.id),
  };
}

/**
 * A hire whose texts Junction41 has removed, some months after its end. The order that this side signed isn't shown any more, so nothing can be held against it, and
 * nothing of it can come or be done: what is left is how it ended.
 */
function goneHands({ status, sealed, timestamps, declined, payment }) {
  const no = async () => { throw new HireError('TEXTS_REMOVED'); };
  return {
    look: async () => ({
      status, isGone: true, reviewUntil: null, isTaken: sealed?.accepted === true || Boolean(timestamps?.accepted), declined: declined?.reason ?? null, isPaid: Boolean(payment?.txid), delivery: null, dispute: null, redo: null, asks: [], trouble: null,
    }),
    messages: async () => [],
    ...Object.fromEntries(['fetch', 'say', 'accept', 'sendBack', 'dispute', 'withdraw', 'cancel', 'costOf', 'agree', 'decline', 'declineRework', 'reworkCost', 'acceptRework'].map((name) => [name, no])),
  };
}

/**
 * @param {object} o
 * @param {object} o.tools - this computer, as for src/buy; its sessions are those of the running dispatcher
 * @param {{buyerAgent: string, jobId: string, isSealed: boolean}} o.of - the purchase
 */
async function handsOn({ tools, of: { buyerAgent, jobId, isSealed } }) {
  const { keys, agent } = await tools.openBuyer(buyerAgent, (code, message) => { throw Object.assign(new Error(message), { code }); });
  const job = await agent.client.getJob(jobId);
  const isGone = Boolean(job.textsRemovedAt) && OVER.has(job.status);
  const sealed = isGone ? null : await tools.sealedBuy(buyerAgent, agent, jobId, { job });
  // What was ordered sealed never goes on as a hire that Junction41 can read, whatever it shows.
  if (isSealed && !sealed && !isGone) throw new HireError('HIRE_VIEW_DIFFERS', { field: 'the order' });
  const isComplaint = async (signature) => Boolean(signature) && (await agent.client.getDispute(jobId))?.reason_signature === signature;
  /** Neither the one with this signature, nor the seller's, nor one that Junction41 opened by itself: the owner made it, on the website, by phone or with a command. */
  const isOwners = async (signature) => {
    const is = await agent.client.getDispute(jobId);
    return is?.raised_by !== job.sellerVerusId && !isSystemRaisedDispute(is) && !(signature && is?.reason_signature === signature);
  };
  /** More time may be paid and still wait for its block (../rental-end.js). Read in this order: what comes to count meanwhile is in the end that is read. */
  const staysUntil = async () => {
    const rows = await agent.client.getExtensions(jobId);
    const { status, reviewWindowExpiresAt } = await agent.client.getJob(jobId);
    const { isMoreOpen } = await rentalEnd.moreTimeOf(rows ?? [], { msOf: (row) => (row.kind === 'rework' ? null : 1), isSeen: async () => true });
    return rentalEnd.staysUntil({ endsAt: Date.parse(reviewWindowExpiresAt), status, isMoreOpen, isAnswered: true });
  };
  return { keys, agent, job, isComplaint, isOwners, staysUntil, ...(isGone ? goneHands(job) : sealed ? sealedHands({ ...sealed, tools, me: { buyerAgentId: buyerAgent, keys, agent }, hire: tools.needKeys(sealed), job }) : readableHands({ tools, buyerAgentId: buyerAgent, keys, agent, job })) };
}

module.exports = { bothRead, handsOn, noting };
