'use strict';
/**
 * Final review lane C, I7: a buyer's priced rework, from the dispatcher.
 *
 * `rework-accept` committed the buyer to a priced rework without showing the price (and with no
 * spend gate under --json), dropped the platform's reworkInvoice, and nothing could pay that
 * invoice: `extend` always requests a new extension. A buyer could only let it expire (24 h).
 *
 *  - reworkQuote: the price the seller offered (GET /dispute rework_cost) and its platform fee,
 *    shown before the accept, and put through the spend gate under --json.
 *  - runBuyerPayRework (`pay-rework`): pays the open reworkInvoice of a job, with one payment note per
 *    invoice, as every payment here has (hire-payment.js). One transaction pays both parts (the seller's
 *    and the platform fee); when Junction41 has one of them already, only the other is paid.
 */
const { buyerOwnsJob, paymentSeen } = require('./hire-pay');
const { hireCode } = require('./sealed-hires/errors');
const { payJobOnce, resumeJobPayment, adoptPayment, settleTold, openPayments, markTold, attemptsOf, isTracked, othersOf } = require('./hire-payment');
const { isVerusAddr, loadSellerRecipientSet } = require('./hire');
const { isFeeTooHigh, feeAddressProblem } = require('./platform-fee');
const { permitFor } = require('./signer/permits');
const { saidOf } = require('./own-fault');
const { whyNotThisPrice } = require('./rework-price');

// Junction41's share, 5 %. Used only when the job does not say.
const DEFAULT_FEE_RATE = 0.05;
const REWORK_PAYMENT_HOURS = 24;

const round8 = (n) => +Number(n).toFixed(8);

function fail(code, message, extra = {}) {
  return { ok: false, code, message, ...extra };
}

function feeRateOf(job) {
  const r = Number(job && job.payment && job.payment.feeRate);
  return Number.isFinite(r) && r > 0 && r < 1 ? r : DEFAULT_FEE_RATE;
}

/**
 * The price of the rework the seller offered on `job`: { ok: true, cost, fee, total, feeRate }
 * (cost 0: a free rework), or { ok: false, code: 'REWORK_QUOTE_FAILED' } when the dispute cannot
 * be read (fail closed: a priced commitment is never made blind).
 */
async function reworkQuote({ client, job }) {
  let dispute;
  try {
    if (!client || typeof client.getDispute !== 'function') throw new Error('this client cannot read the dispute');
    const d = await client.getDispute(job.id);
    dispute = d && d.dispute ? d.dispute : d;
    if (!dispute || typeof dispute !== 'object') throw new Error('the platform returned no dispute');
  } catch (e) {
    return fail('REWORK_QUOTE_FAILED', `The rework offer could not be read (${(e && e.message) || String(e)}). Nothing was accepted: a priced rework is never accepted without its price.`, { jobId: job.id });
  }
  const raw = dispute.rework_cost != null ? dispute.rework_cost : dispute.reworkCost;
  const cost = raw == null || raw === '' ? 0 : Number(raw);
  if (!Number.isFinite(cost) || cost < 0) {
    return fail('REWORK_QUOTE_FAILED', `The rework offer names an unreadable cost (${raw}). Nothing was accepted.`, { jobId: job.id });
  }
  const feeRate = feeRateOf(job);
  const fee = cost > 0 ? round8(cost * feeRate) : 0;
  return { ok: true, cost, fee, total: round8(cost + fee), feeRate };
}

/**
 * The spend gate for a priced rework (the accept commits to it, the pay sends it). Returns
 * { ok: true } or { ok: false, code: 'SPEND_DENIED'|'RECIPIENT_UNRESOLVED', message, retryable }.
 * amount: what leaves the wallet; the job's price for the value ceiling is what it already cost
 * plus this, and plus what `attempts` earlier payments of this same invoice may have cost. `isOnlyAsked`: nothing is paid now.
 * `payee`: payeeOf's answer; the owner of a seller that somebody runs is the only one who may be paid.
 */
async function gateRework({ client, job, amount, gate, attempts = 0, isOnlyAsked = false, payee = null }) {
  const sellerId = job.sellerVerusId || job.seller;
  let payInfo = null;
  if (!payee?.isOwner && client && typeof client.getAgentPaymentAddress === 'function') {
    try { payInfo = await client.getAgentPaymentAddress(sellerId); } catch (e) {
      return fail('RECIPIENT_UNRESOLVED', `Cannot resolve seller address: ${e.message}`, { jobId: job.id });
    }
  }
  const fallback = [sellerId, payInfo && payInfo.address, payInfo && payInfo.iAddress, job.payment && job.payment.address];
  const expected = payee?.isOwner ? [payee.address] : await loadSellerRecipientSet(client, sellerId, fallback.filter(Boolean));
  if (!expected.length) return fail('RECIPIENT_UNRESOLVED', 'No on-chain address for the seller.', { jobId: job.id });
  const g = (typeof gate === 'function' ? gate : require('./spend-policy').gateExternalSend)({
    jobId: job.id,
    toAddress: job.payment && job.payment.address,
    amount,
    jobPrice: round8((Number(job.amount) || 0) + amount * (1 + attempts)),
    kind: 'payment',
    expectedRecipients: expected,
    isOnlyAsked,
  });
  if (!g.allowed) return fail('SPEND_DENIED', g.reason, { jobId: job.id, retryable: !!g.retryable });
  return { ok: true };
}

const isId = (v) => typeof v === 'string' && v !== '';
/** An invoice that is over and was not paid. */
const OVER = new Set(['rejected', 'expired', 'closed']);

/** The parts that Junction41 already has a payment for. */
const legsHeld = (row) => ({ agent: isId(row && row.agentTxid), fee: isId(row && row.feeTxid) });

/** The transaction that Junction41 names for these parts of the invoice (the seller's, where there are two), or null: one of them has none, or this server names none. */
function paidWith(row, legs) {
  const held = legsHeld(row);
  if ((legs.agent && !held.agent) || (legs.fee && !held.fee)) return null;
  return legs.agent ? row.agentTxid : legs.fee ? row.feeTxid : null;
}

/**
 * Read the rework's invoice again. Returns { ok: true, row, need } (`need`: the parts still to pay)
 * or { ok: false, code, message, row?, status?, retryable? }. Fails closed when it cannot be read.
 */
async function readReworkExtension(client, jobId, extensionId) {
  const unread = (why) => fail('REWORK_RECHECK_FAILED', `The rework's invoice ${extensionId} can't be read (${why}). Nothing was sent.`, { retryable: true });
  let rows;
  try {
    if (!client || typeof client.getExtensions !== 'function') throw new Error('this client cannot read extensions');
    const list = await client.getExtensions(jobId);
    rows = Array.isArray(list) ? list : (list && Array.isArray(list.data) ? list.data : null);
    if (!rows) throw new Error('Junction41 returned no list');
  } catch (e) {
    return unread((e && e.message) || String(e));
  }
  const row = rows.find((x) => x && x.id === extensionId);
  if (!row) return unread('it isn\'t in the job\'s list');
  const no = (code, message, extra = {}) => fail(code, message, { row, status: row.status, ...extra });
  if (row.kind != null && row.kind !== 'rework') return no('REWORK_NOT_PAYABLE', `Extension ${extensionId} is not a rework's invoice (${row.kind}). Nothing was sent.`);
  const held = legsHeld(row);
  if (row.status === 'paid' || (held.agent && held.fee)) {
    const txid = row.agentTxid || row.feeTxid || null;
    return no('REWORK_ALREADY_PAID', `The rework's invoice ${extensionId} is already paid${txid ? ` (transaction ${txid})` : ''}. Nothing was sent.`, { txid });
  }
  if (row.status === 'unpaid') return no('REWORK_AWAITING_CONFIRMATION', `The rework's invoice ${extensionId} was paid, and that payment is late on the chain. Do not pay it again: wait for it, or ask support. Nothing was sent.`);
  if (row.status !== 'approved') return no('REWORK_NOT_PAYABLE', `The rework's invoice ${extensionId} is ${row.status}: it can't be paid. Nothing was sent.`);
  return { ok: true, row, need: { agent: !held.agent, fee: !held.fee } };
}

/**
 * The outputs for these parts of the invoice {amount, fee}, or { ok: false, … } when it can't be right: the fee must be what
 * the platform checks (amount × its rate, 1% tolerance) and never above the amount. `what`, `code`: how a refusal names it.
 */
function invoiceOutputs(job, invoice, legs, { what = 'The rework\'s invoice', code = 'REWORK_BAD_INVOICE' } = {}) {
  const bad = (message) => fail(code, `${message} Nothing was sent.`);
  const amount = Number(invoice.amount);
  const fee = Number(invoice.fee);
  if (!Number.isFinite(amount) || amount <= 0) return bad(`${what} names an amount that can't be read (${invoice.amount}).`);
  const expectedFee = round8(amount * feeRateOf(job));
  if (!Number.isFinite(fee) || fee <= 0 || isFeeTooHigh(fee, amount) || fee < expectedFee * 0.99) {
    return bad(`${what} names a fee that can't be right (${invoice.fee} for ${amount}; it should be ${expectedFee}).`);
  }
  const { address, platformFeeAddress } = job.payment || {};
  if (legs.agent && !isVerusAddr(address)) return bad(`The job names no valid address of the seller (${address}).`);
  if (legs.fee && !isVerusAddr(platformFeeAddress)) return bad(`The job names no valid address for the platform fee (${platformFeeAddress}).`);
  const outputs = [...(legs.agent ? [{ address, amount }] : []), ...(legs.fee ? [{ address: platformFeeAddress, amount: fee }] : [])];
  return { ok: true, amount, fee, outputs, total: round8(outputs.reduce((sum, o) => sum + o.amount, 0)) };
}

/**
 * Pay the open rework invoice of a job. A payment that this machine started before is finished first. `notesDir` is this job's
 * own folder for them, `stamps` the wallet's stamp, `payeeFor(job)` payeeOf (seller-address.js), `agreed` the price that was
 * accepted here (rework-price.js) and `most` the one that the person gives with --amount. Call the result's
 * `told()` once it has been printed. Returns { ok: true, jobId, extensionId, amount, fee, total, legs, txid, outputs, told },
 * { ok: true, cancelled: true }, or { ok: false, code, message, … }.
 */
async function runBuyerPayRework({
  client, agent, keys, jobId, buyerAgentId, yes = false, autonomous = false, payAgain = false, mayPayTwice = false, force = false, txid: foundTxid,
  payeeFor, tellOf = null, agreed = null, most, node, say = null, notesDir, stamps, freeWallet, confirm, recordSendOutcome, gateExternalSend, sendMultiPayment,
}) {
  let job;
  try { job = await client.getJob(jobId); } catch (e) { return fail(hireCode(e, 'REWORK_PAY_FAILED'), e.message || String(e)); }
  if (!job || !job.id) return fail('REWORK_NO_INVOICE', `Job ${jobId} not found.`);
  if (!buyerOwnsJob(keys, job)) return fail('PAY_NOT_BUYER', 'This identity is not the buyer on that job.', { jobId: job.id });
  const refuse = (r, id, extra = {}) => fail(r.code, r.message, {
    jobId: job.id, ...(id ? { extensionId: id } : {}), txid: r.txid || null, ...(r.status ? { status: r.status } : {}), retryable: Boolean(r.retryable),
    ...(r.recorded === undefined ? {} : { recorded: r.recorded }), ...othersOf(r), ...extra,
  });
  const send = sendMultiPayment || (agent && typeof agent.sendMultiPayment === 'function' ? (outputs, onBuilt, more) => agent.sendMultiPayment(outputs, { onBuilt, ...more }) : null);
  if (!send || typeof client.payExtension !== 'function') return refuse({ code: 'REWORK_PAY_FAILED', message: 'This client cannot pay a rework.' });

  const command = `j41-dispatcher pay-rework ${buyerAgentId} ${job.id}`;
  /** What the payment of these parts of one invoice needs. */
  const partsOf = (id, { legs, outputs = null, total, platformTxid = null }) => ({
    dir: notesDir, jobId: id, buyer: buyerAgentId, amount: total, outputs, legs, kind: 'rework', stamps, force, platformTxid,
    hint: { what: `the rework of job ${job.id}`, report: command, again: `${command} --pay-again` },
    askPlatform: async () => {
      const now = await readReworkExtension(client, job.id, id);
      const has = now.row ? paidWith(now.row, legs) : null;
      if (has && !OVER.has(now.row.status)) return has;
      if (!now.ok) throw Object.assign(new Error(now.message), { code: now.code, passes: Boolean(now.retryable), why: now.code });
      if ((legs.agent && !now.need.agent) || (legs.fee && !now.need.fee)) {
        throw Object.assign(new Error('Junction41 has another payment for one part of the invoice by now. Nothing was sent. Run this again to pay the other part.'), { code: 'REWORK_CHANGED', why: 'REWORK_CHANGED' });
      }
      return null;
    },
    seenNow: async () => paymentSeen(await client.getJob(job.id), `ext:${id}`, legs),
    lookup: (txid) => client.getTxStatus(txid),
    ...(typeof client.broadcast === 'function' ? { resend: (rawhex) => client.broadcast(rawhex), node } : {}),
    report: (txid) => client.payExtension(job.id, id, legs.agent ? txid : undefined, legs.fee ? txid : undefined),
    recordSend: (txid) => {
      if (recordSendOutcome) recordSendOutcome({ kind: 'payment', jobId: job.id, toAddress: outputs && outputs[0] && outputs[0].address, amount: total, txid });
    },
    unsent: () => { if (autonomous) require('./spend-policy').giveBackSend({ kind: 'payment', jobId: job.id }); },
  });
  const paid = (id, { legs, outputs, total, amount, fee }, r) => ({
    ok: true, paid: true, jobId: job.id, extensionId: id, amount, fee, total, legs, txid: r.txid, outputs: outputs || [], ...(r.resumed ? { resumed: true } : {}), ...othersOf(r),
    told: () => markTold(notesDir, id),
  });
  const thrown = (e, id, before = '') => (/^REWORK_/.test(e && e.code) ? refuse({ code: e.code, message: e.message, retryable: e.passes }, id)
    : refuse({ code: 'REWORK_PAY_FAILED', message: `${before}${saidOf(e)}`, retryable: Boolean(e && e.passes) }, id));

  try {
    const blocked = await settleTold(partsOf(job.id, { legs: { agent: true, fee: true } }));
    if (blocked) return refuse(blocked);
    const note = openPayments(notesDir)[0];
    if (note) {
      const legs = note.legs || { agent: true, fee: true };
      const { row } = await readReworkExtension(client, job.id, note.id);
      const over = Boolean(row) && OVER.has(row.status);
      const all = { legs, outputs: note.outputs, total: note.amount, platformTxid: row && !over ? paidWith(row, legs) : null };
      const parts = partsOf(note.id, all);
      const r = foundTxid ? await adoptPayment({ ...parts, txid: foundTxid }) : await resumeJobPayment(parts);
      const [amount, fee] = row ? [Number(row.amount), round8(Number(row.amount) * feeRateOf(job))] : [];
      if (r.ok) return paid(note.id, { ...all, amount, fee }, r);
      if (!(payAgain && (r.mayPayAgain || (over && !isTracked(note))))) return refuse(r, note.id);
      if (over) markTold(notesDir, note.id); // nobody takes a payment for that one any more
    } else if (foundTxid) {
      return refuse({ code: 'REWORK_NOTHING_OPEN', message: 'No payment for a rework of this job is waiting for a transaction on this machine. Nothing was reported.' });
    }
  } catch (e) { return thrown(e); }

  const invoice = job.reworkInvoice;
  const id = invoice && invoice.extensionId;
  if (!id) return refuse({ code: 'REWORK_NO_INVOICE', message: `Job ${job.id} has no open invoice for a rework. Nothing was sent.`, status: job.status });
  const first = await readReworkExtension(client, job.id, id);
  if (!first.ok) return refuse(first, id);
  let plan = invoiceOutputs(job, invoice, first.need);
  if (!plan.ok) return refuse(plan, id);
  if (Number(first.row.amount) !== plan.amount) {
    return refuse({ code: 'REWORK_BAD_INVOICE', message: `The rework's invoice is for ${plan.amount}, and its extension for ${first.row.amount}. Nothing was sent.` }, id);
  }
  const badPrice = whyNotThisPrice({ agreed, most, id, amount: plan.amount, mayAsk: !yes && Boolean(confirm) });
  if (badPrice) return refuse(badPrice, id);
  const legs = first.need;
  let payee = null;
  if (legs.agent) {
    payee = await payeeFor(job);
    if (!payee.ok) return refuse(payee, id);
    if (payee.note && say) say(payee.note);
    job = payee.job;
    plan = invoiceOutputs(job, invoice, first.need);
    if (!plan.ok) return refuse(plan, id);
  } else {
    const badFee = feeAddressProblem(job.payment.platformFeeAddress);
    if (badFee) return refuse({ code: 'PAY_FEE_ADDRESS', message: `${badFee} Nothing was paid.` }, id);
  }
  await tellOf?.(payee?.who ?? job.sellerVerusId, undefined, payee?.runBy);
  if (!yes && confirm) {
    const ok = await confirm({ amount: plan.amount, fee: plan.fee, total: plan.total, legs, extensionId: id, outputs: plan.outputs, payee });
    if (!ok) return { ok: true, cancelled: true };
  }
  if (payee) payee.keep();
  try { if (freeWallet) await freeWallet(); } catch (e) { return thrown(e, id, 'Nothing was sent: '); }
  let by = 'typed';
  if (autonomous) { // the last thing before the payment: a yes takes one of the hour's places
    const g = await gateRework({ client, job, amount: plan.total, gate: gateExternalSend, attempts: attemptsOf(notesDir, id), payee });
    if (!g.ok) return refuse(g, id);
    by = 'gate';
  }
  try {
    const takeBack = permitFor(agent, { by, purpose: 'hire', outputs: plan.outputs });
    const sent = await payJobOnce({ ...partsOf(id, { ...plan, legs }), again: payAgain, mayPayTwice, send: (onBuilt, more) => send(plan.outputs, onBuilt, more) }).finally(takeBack);
    return sent.ok ? paid(id, { ...plan, legs }, sent) : refuse(sent, id);
  } catch (e) { return thrown(e, id, 'Nothing was sent: '); }
}

module.exports = { reworkQuote, gateRework, invoiceOutputs, paidWith, runBuyerPayRework, readReworkExtension, DEFAULT_FEE_RATE, REWORK_PAYMENT_HOURS };
