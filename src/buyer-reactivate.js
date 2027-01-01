'use strict';
/**
 * A buyer goes on with a hire that stands still. Where the hire's own terms say that this costs nothing, one word to Junction41 is all. Where they say a
 * fee, it is paid as every payment here is made: one note per invoice (hire-payment.js), seller and Junction41's part in one transaction, and only the
 * part that is still open where the other one is paid already. No more than the terms say is ever paid, whatever the invoice asks for.
 */
const { buyerOwnsJob, paymentSeen } = require('./hire-pay');
const { payJobOnce, resumeJobPayment, adoptPayment, settleTold, openPayments, markTold, attemptsOf, othersOf } = require('./hire-payment');
const { gateRework, invoiceOutputs, paidWith } = require('./buyer-rework');
const { saidOf } = require('./own-fault');
const { feeAddressProblem } = require('./platform-fee');
const { permitFor } = require('./signer/permits');
const { untrusted } = require('./untrusted');

const BOTH = { agent: true, fee: true };
const fail = (code, message, extra = {}) => ({ ok: false, code, message, ...extra });
const codeOf = (e) => (typeof e?.code === 'string' ? e.code : 'REACTIVATE_FAILED');
/** The parts of an invoice that Junction41 has no payment for. */
const openIn = ({ legsRecorded: { agent, fee } = {} }) => ({ agent: !agent, fee: !fee });

const minute = (time) => `${new Date(time).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
/** Until when going on has to be paid, and what happens then. Junction41 ends a pause whose time is over by itself. `minutes`: how long it may last, as pauseOfHire has it. */
function byWhen(job, { minutes }, now = Date.now()) {
  const end = minutes === null ? NaN : Date.parse(job.pausedAt ?? '') + minutes * 60_000;
  if (end <= now) return 'The time for its pause is over, so it can be in a dispute at any moment.';
  return `Going on has to be paid ${Number.isNaN(end) ? 'before the time for its pause is over' : `by ${minute(end)}`}. After that the hire isn't paused any more, but in a dispute.`;
}

/** Why this sum isn't paid, or null. `pause`: pauseOfHire; `most`: what the person gave with --amount; `mayAsk`: somebody is there who sees the sum first. */
function whyNotThisFee({ pause, most, amount, mayAsk }) {
  if (most !== undefined && !(Number(most) > 0)) return fail('BAD_AMOUNT', '--amount is a number of coins. Nothing was paid.');
  const asks = `Junction41 asks for ${untrusted(amount, 30)} for going on with this hire`;
  if (pause.isAsOrdered && amount > pause.fee) {
    return fail('PAY_AMOUNT_DIFFERS', `${asks}, and by the terms of the hire it costs ${pause.fee || 'nothing'}. Nothing was paid. Don't pay it in another way either, and tell support.`);
  }
  if (most !== undefined && amount > Number(most)) return fail('PAY_AMOUNT_DIFFERS', `${asks}, and you said ${Number(most)}. Nothing was paid.`);
  return pause.isAsOrdered || most !== undefined || mayAsk ? null
    : fail('PAY_AMOUNT_UNKNOWN', `What this hire's terms say about it can't be read here. ${asks} (without the fee of Junction41). Nothing was paid. Run it without --yes and --json to see it and decide, or add --amount with the most that you want to pay.`);
}

/**
 * `payingClient()` is Junction41's client for paying this hire, `pauseOf(job)` pauseOfHire (hire-terms.js), `mayPay()` a refusal of the command before any money
 * goes, or null; everything else is as in runBuyerPayRework (buyer-rework.js). Call the result's `told()` once it has been printed. Returns { ok: true, jobId,
 * status } where it was free, the same with { paid: true, reactivationId, amount, fee, total, legs, txid, outputs, isWaiting } where it was paid,
 * { ok: true, cancelled: true }, or { ok: false, code, message, … }. `isWaiting`: the payment has to be in a block first, and then the hire goes on by itself.
 * `unusedPayments`: earlier ones that Junction41 doesn't count, for a pause that ended another way.
 */
async function runBuyerReactivate({
  client, payingClient = async () => client, agent, keys, jobId, buyerAgentId, yes = false, autonomous = false, payAgain = false, mayPayTwice = false, force = false, txid: foundTxid,
  pauseOf, mayPay = () => null, payeeFor, tellOf = null, most, node, say = null, notesDir, stamps, freeWallet, confirm, recordSendOutcome, gateExternalSend,
}) {
  let job;
  try { job = await client.getJob(jobId); } catch (e) { return fail(codeOf(e), e.message || String(e), { jobId }); }
  if (!buyerOwnsJob(keys, job)) return fail('PAY_NOT_BUYER', 'This identity is not the buyer on that job.', { jobId: job.id });
  const unused = [];
  const besides = () => (unused.length ? { unusedPayments: unused } : {});
  const refuse = (r, id, extra = {}) => fail(r.code, r.message, {
    jobId: job.id, ...besides(), ...(id ? { reactivationId: id } : {}), ...(r.txid ? { txid: r.txid } : {}), ...(r.retryable ? { retryable: true } : {}), ...(r.recorded === undefined ? {} : { recorded: r.recorded }), ...othersOf(r), ...extra,
  });
  const thrown = (e, id, before = '') => refuse({ code: codeOf(e), message: `${before}${saidOf(e)}`, retryable: Boolean(e && e.passes) }, id);
  const command = `j41-dispatcher reactivate ${buyerAgentId} ${job.id}`;

  /** What Junction41 answered last to a report. */
  let answer = null;
  /** The invoice with the transactions that Junction41 has for these parts of it: ours, or one that was paid on the website or a phone, where each part can have its own. */
  let there = null;
  const paidIn = (now, id, legs) => {
    const txid = now.id === id ? paidWith(now, legs) : null;
    if (txid) there = now;
    return txid;
  };
  /** What the payment of these parts of one invoice needs. */
  const partsOf = (id, { legs, outputs = null, total, platformTxid = null }) => ({
    dir: notesDir, jobId: id, buyer: buyerAgentId, amount: total, outputs, legs, kind: 'reactivation', stamps, force, platformTxid,
    hint: { what: `going on with job ${job.id}`, report: command, again: `${command} --pay-again` },
    askPlatform: async () => {
      const now = await client.getReactivationInvoice(job.id);
      const has = paidIn(now, id, legs);
      if (has) return has;
      const open = openIn(now);
      if (now.id !== id || (legs.agent && !open.agent) || (legs.fee && !open.fee)) {
        throw Object.assign(new Error('Somebody has paid a part of it in the meantime, on the website or a phone. Nothing was sent. Run this again to see what is left.'), { code: 'REACTIVATION_CHANGED' });
      }
      return null;
    },
    seenNow: async () => paymentSeen(await client.getJob(job.id), `react:${id}`, legs),
    lookup: (txid) => client.getTxStatus(txid),
    ...(typeof client.broadcast === 'function' ? { resend: (rawhex) => client.broadcast(rawhex), node } : {}),
    report: async (txid) => {
      try {
        const { agentTxid, feeTxid } = there && paidWith(there, legs) === txid ? there : { agentTxid: txid, feeTxid: txid };
        answer = await client.reactivateJob(job.id, { ...(legs.agent && { agentTxid }), ...(legs.fee && { feeTxid }), reactivationId: id });
      } catch (e) {
        if (e.code !== 'INVALID_STATE') throw e; // for the payment that ended the pause it says so, and is no error
        throw Object.assign(new Error('The hire isn\'t paused any more, and it wasn\'t this payment that ended the pause'), { code: 'REACTIVATION_NOT_PAYABLE', statusCode: 409 });
      }
    },
    recordSend: (txid) => recordSendOutcome?.({ kind: 'payment', jobId: job.id, toAddress: outputs?.[0]?.address, amount: total, txid }),
    unsent: () => { if (autonomous) require('./spend-policy').giveBackSend({ kind: 'payment', jobId: job.id }); },
  });
  const paid = (id, { legs, outputs, total, amount, fee }, r) => ({
    ok: true, paid: true, jobId: job.id, reactivationId: id, status: answer?.status ?? null, isWaiting: Boolean(answer?.awaitingConfirmations), amount, fee, total, legs, txid: r.txid, outputs: outputs || [],
    ...(r.resumed ? { resumed: true } : {}), ...othersOf(r), ...besides(), told: () => markTold(notesDir, id),
  });
  /** Junction41 refuses this payment for good, and the pause of now is another one, with an invoice of its own or for nothing. An invoice stays the same as long as its pause. */
  const isOfEarlierPause = async (note) => Boolean(openPayments(notesDir).find((n) => n.id === note.id)?.refused)
    && client.getReactivationInvoice(job.id).then((now) => now.id !== note.id, (e) => e.code === 'FREE_REACTIVATION');

  try {
    const blocked = await settleTold(partsOf(job.id, { legs: BOTH }));
    if (blocked) return refuse(blocked);
    const begun = openPayments(notesDir);
    for (const note of begun) { // that one is finished first
      const all = { legs: note.legs || BOTH, outputs: note.outputs, total: note.amount };
      all.platformTxid = await client.getReactivationInvoice(job.id).then((now) => paidIn(now, note.id, all.legs), () => null); // an older server names none, and one that is over has no invoice
      const parts = partsOf(note.id, all);
      const r = foundTxid ? await adoptPayment({ ...parts, txid: foundTxid }) : await resumeJobPayment(parts);
      if (r.ok) return paid(note.id, all, r);
      if (payAgain && r.mayPayAgain) continue;
      if (foundTxid || !await isOfEarlierPause(note)) return refuse(r, note.id);
      markTold(notesDir, note.id);
      unused.push({ reactivationId: note.id, txid: r.txid, amount: note.amount });
      say?.(`⚠️  An earlier payment for going on with this hire, ${r.txid}, was for another pause, and Junction41 doesn't count it. Show it to support.`);
    }
    if (!begun.length && foundTxid) {
      return refuse({ code: 'REACTIVATION_NOTHING_OPEN', message: 'No payment for going on with this job is waiting for a transaction on this machine. Nothing was reported.' });
    }
  } catch (e) { return thrown(e); }

  if (job.status !== 'paused') return refuse({ code: 'INVALID_STATE', message: `Job ${job.id} isn't paused: it is ${untrusted(job.status, 30)}. Nothing was sent.` }, null, { status: job.status });
  const pause = pauseOf(job);
  const forNothing = async () => ({ ok: true, jobId: job.id, status: (await client.reactivateJob(job.id))?.status ?? 'in_progress', ...besides() });
  let invoice;
  try {
    if (!(pause.fee > 0)) return await forNothing();
  } catch (e) {
    if (e.code !== 'VALIDATION_ERROR') return thrown(e); // that one asks for a payment
  }
  try {
    invoice = await client.getReactivationInvoice(job.id).catch((e) => { if (e.code !== 'FREE_REACTIVATION') throw e; return null; });
    if (!invoice) return await forNothing();
  } catch (e) { return thrown(e); }
  const id = invoice.id;
  const legs = openIn(invoice);
  if (!legs.agent && !legs.fee) {
    return refuse({ code: 'REACTIVATION_AWAITING_CONFIRMATION', retryable: true, message: 'Going on with this hire is paid already, and the payment waits for its block. The hire goes on by itself then. Nothing was sent.', txid: paidWith(invoice, BOTH) }, id);
  }
  const named = { what: 'Junction41\'s invoice for going on', code: 'REACTIVATION_BAD_INVOICE' };
  const badFee = whyNotThisFee({ pause, most, amount: Number(invoice.amount), mayAsk: !yes && Boolean(confirm) });
  if (badFee) return refuse(badFee, id);
  const no = mayPay();
  if (no) return refuse(no, id);

  let plan;
  let payee = null;
  try {
    job = await (await payingClient()).getJob(job.id); // the look before money goes
    if (legs.agent) {
      payee = await payeeFor(job);
      if (!payee.ok) return refuse(payee, id);
      if (payee.note && say) say(payee.note);
      job = payee.job;
    } else {
      const bad = feeAddressProblem(job.payment.platformFeeAddress);
      if (bad) return refuse({ code: 'PAY_FEE_ADDRESS', message: `${bad} Nothing was paid.` }, id);
    }
    plan = invoiceOutputs(job, invoice, legs, named);
    if (!plan.ok) return refuse(plan, id);
    await tellOf?.(payee?.who ?? job.sellerVerusId, undefined, payee?.runBy);
  } catch (e) { return thrown(e, id); }
  if (!yes && confirm && !await confirm({ ...plan, legs, payee, pause })) return { ok: true, cancelled: true };
  if (payee) payee.keep();
  try {
    if (freeWallet) await freeWallet();
    let by = 'typed';
    if (autonomous) { // the last thing before the payment: a yes takes one of the hour's places
      const g = await gateRework({ client, job, amount: plan.total, gate: gateExternalSend, attempts: attemptsOf(notesDir, id), payee });
      if (!g.ok) return refuse({ ...g, message: `${String(g.message).replace(/\.?$/, '.')} ${byWhen(job, pause)} Nothing was paid.` }, id);
      by = 'gate';
    }
    const takeBack = permitFor(agent, { by, purpose: 'hire', outputs: plan.outputs });
    const sent = await payJobOnce({
      ...partsOf(id, { ...plan, legs }), again: payAgain, mayPayTwice, send: (onBuilt, more) => agent.sendMultiPayment(plan.outputs, { onBuilt, ...more }),
    }).finally(takeBack);
    return sent.ok ? paid(id, { ...plan, legs }, sent) : refuse(sent, id);
  } catch (e) { return thrown(e, id, 'Nothing was sent: '); }
}

module.exports = { runBuyerReactivate };
