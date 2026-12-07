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
 *  - runBuyerPayRework (`pay-rework`): pays the open reworkInvoice of a job through
 *    POST /extensions/:extId/payment, with the discipline of `pay`: an exclusive intent per job
 *    (key rw:<jobId>) before the send, a recheck of the invoice after the claim, the outcome judged
 *    by sendFailure, every local record attempted, and the SAME txid resubmitted until the
 *    platform records it. One transaction pays both legs (seller amount + platform fee); when one
 *    leg is already recorded, only the missing leg is paid.
 */
const { buyerOwnsJob } = require('./hire-pay');
const { isVerusAddr, loadSellerRecipientSet } = require('./hire');
const { isTxid, sendFailure, submitSameTxid } = require('./money-outcome');
const { ownerRunning, FILENAME } = require('./unrecorded-payments');
const {
  recordFailureText, isRefused, markRefused, refusedText, refusalOf, checkTxidOnChain, judgeRefusal, notYetText,
  extensionRows,
} = require('./buyer-pay');

// The backend's PLATFORM_FEE_RATE (src/api/routes/jobs.ts), used only when the job does not say.
const DEFAULT_FEE_RATE = 0.05;
const REWORK_PAYMENT_HOURS = 24;

const rwKey = (jobId) => `rw:${jobId}`;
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
 * plus this.
 */
async function gateRework({ client, job, amount, gate }) {
  const sellerId = job.sellerVerusId || job.seller;
  let payInfo = null;
  if (client && typeof client.getAgentPaymentAddress === 'function') {
    try { payInfo = await client.getAgentPaymentAddress(sellerId); } catch (e) {
      return fail('RECIPIENT_UNRESOLVED', `Cannot resolve seller address: ${e.message}`, { jobId: job.id });
    }
  }
  const fallback = [payInfo && payInfo.address, payInfo && payInfo.iAddress, job.payment && job.payment.address];
  const expected = await loadSellerRecipientSet(client, sellerId, fallback.filter(Boolean));
  if (!expected.length) return fail('RECIPIENT_UNRESOLVED', 'No on-chain address for the seller.', { jobId: job.id });
  const g = (typeof gate === 'function' ? gate : require('./spend-policy').gateExternalSend)({
    jobId: job.id,
    toAddress: job.payment && job.payment.address,
    amount,
    jobPrice: round8((Number(job.amount) || 0) + amount),
    kind: 'payment',
    expectedRecipients: expected,
  });
  if (!g.allowed) return fail('SPEND_DENIED', g.reason, { jobId: job.id, retryable: !!g.retryable });
  return { ok: true };
}

/** The legs of `row` (a GET /extensions row) recorded on the platform. */
function legsHeld(row) {
  return {
    agent: !!(row && typeof row.agentTxid === 'string' && row.agentTxid),
    fee: !!(row && typeof row.feeTxid === 'string' && row.feeTxid),
  };
}

/** Has the platform recorded `txid` for every leg in `legs` of extension `extensionId`? */
function legsRecordedWith(list, extensionId, txid, legs) {
  const rows = extensionRows(list) || [];
  const row = rows.find((x) => x && x.id === extensionId);
  if (!row) return false;
  const t = String(txid).toLowerCase();
  if (legs.agent && !(typeof row.agentTxid === 'string' && row.agentTxid.toLowerCase() === t)) return false;
  if (legs.fee && !(typeof row.feeTxid === 'string' && row.feeTxid.toLowerCase() === t)) return false;
  return !!(legs.agent || legs.fee);
}

/** Ask the platform to record `txid` for `legs` of the rework extension: same txid every try. */
function recordReworkTxid({ client, jobId, extensionId, txid, legs, attempts, delayMs, sleep }) {
  const agentTxid = legs.agent ? txid : undefined;
  const feeTxid = legs.fee ? txid : undefined;
  if (!client || typeof client.payExtension !== 'function') {
    return Promise.resolve({ ok: false, error: new Error('Client cannot payExtension.'), retryable: false });
  }
  return submitSameTxid({
    submit: () => client.payExtension(jobId, extensionId, agentTxid, feeTxid),
    confirm: typeof client.getExtensions === 'function'
      ? async () => legsRecordedWith(await client.getExtensions(jobId), extensionId, txid, legs)
      : null,
    attempts, delayMs, sleep,
  });
}

const legNames = (legs) => (legs.agent && legs.fee ? ['agent', 'fee'] : legs.agent ? ['agent'] : legs.fee ? ['fee'] : []);

/**
 * Read the rework extension again. Returns { ok: true, row, need } (`need`: the legs still to pay)
 * or { ok: false, code, message, extra }. Fails closed when it cannot be read.
 */
async function readReworkExtension(client, jobId, extensionId) {
  let rows;
  try {
    if (!client || typeof client.getExtensions !== 'function') throw new Error('this client cannot read extensions');
    rows = extensionRows(await client.getExtensions(jobId));
    if (!rows) throw new Error('the platform returned no extension list');
  } catch (e) {
    return { ok: false, code: 'REWORK_RECHECK_FAILED', extra: { retryable: true }, message: `Nothing was sent: the rework invoice ${extensionId} could not be read (${(e && e.message) || String(e)}). Refusing to pay an invoice whose state is unknown (fail closed).` };
  }
  const row = rows.find((x) => x && x.id === extensionId);
  if (!row) return { ok: false, code: 'REWORK_RECHECK_FAILED', extra: { retryable: true }, message: `Nothing was sent: the rework invoice ${extensionId} is not in the job's extension list. Refusing to pay it (fail closed).` };
  if (row.kind != null && row.kind !== 'rework') {
    return { ok: false, code: 'REWORK_NOT_PAYABLE', extra: { status: row.status }, message: `Nothing was sent: extension ${extensionId} is not a rework invoice (kind ${row.kind}).` };
  }
  const held = legsHeld(row);
  if (row.status === 'paid' || (held.agent && held.fee)) {
    return { ok: false, code: 'REWORK_ALREADY_PAID', extra: { txid: row.agentTxid || row.feeTxid || null }, message: `Nothing was sent: the rework invoice ${extensionId} is already paid${row.agentTxid ? ` (${row.agentTxid})` : ''}. Not paying it again.` };
  }
  if (row.status === 'unpaid') {
    return { ok: false, code: 'REWORK_AWAITING_CONFIRMATION', extra: { status: row.status }, message: `Nothing was sent: the rework invoice ${extensionId} was paid and its payment is late on chain (status unpaid). Do NOT pay it again: wait for it to confirm, or take it to the platform.` };
  }
  if (row.status !== 'approved') {
    return { ok: false, code: 'REWORK_NOT_PAYABLE', extra: { status: row.status }, message: `Nothing was sent: the rework invoice ${extensionId} is ${row.status} and cannot take a payment.` };
  }
  return { ok: true, row, need: { agent: !held.agent, fee: !held.fee } };
}

function onFileText(entry, jobId, hints) {
  if (isRefused(entry)) {
    return fail('REWORK_PAY_REFUSED', `Not paying again: a rework payment of this job is on file. ${refusedText(entry.txid, { code: entry.refusedCode || '?', reason: entry.refusedReason || '' }, hints.clearHint, 'Rework payment')}`,
      { jobId, extensionId: entry.extensionId, txid: entry.txid, retryable: false, refused: true });
  }
  if (ownerRunning(entry)) {
    const pid = String(entry.owner).split(':')[0];
    return fail('REWORK_PAY_IN_PROGRESS', `Another rework payment for this job is being sent right now (process ${pid}). Not paying again.`, { jobId, extensionId: entry.extensionId });
  }
  return fail('REWORK_PAY_AMBIGUOUS', `A rework payment for this job (invoice ${entry.extensionId}) may already have been broadcast, and its txid is not known. Not paying again: check the buyer wallet for it.${hints.ambiguousHint ? ` ${hints.ambiguousHint}` : ''}`,
    { jobId, extensionId: entry.extensionId, txid: null });
}

async function recordFailed(rec, { client, jobId, extensionId, txid, legs, store, key, hints, base = {} }) {
  const judged = await judgeRefusal({ client, kind: 'extension', jobId, extensionId, rec, legs: legNames(legs) });
  if (judged.notYet) {
    return fail('REWORK_RECORD_FAILED', `${notYetText(txid, rec, judged.reason, 'Rework payment')}${hints.resubmitHint ? ` ${hints.resubmitHint}` : ''}`,
      { jobId, extensionId, txid, retryable: true, later: true, notYet: true });
  }
  if (judged.refused) {
    let note = '';
    try { markRefused(store, key, txid, rec, { kind: 'rework', jobId, extensionId, legs, ...base }); } catch (e) {
      note = ` (${FILENAME} could not mark it refused: ${e.message}; its entry still blocks a second payment)`;
    }
    return fail('REWORK_PAY_REFUSED', `Do NOT pay again. ${refusedText(txid, refusalOf(rec), hints.clearHint, 'Rework payment')}${note}`,
      { jobId, extensionId, txid, retryable: false, refused: true });
  }
  const rerun = rec.retryable || rec.later;
  return fail('REWORK_RECORD_FAILED',
    `Rework payment ${txid} was broadcast, and ${recordFailureText(rec)}. Do NOT pay again. ${rerun ? `Run pay-rework again${rec.later ? ' later' : ''} to resubmit this same txid (nothing is paid twice)${hints.resubmitHint ? `: ${hints.resubmitHint}` : '.'}` : 'Give the platform this txid. It stays on file, so pay-rework resubmits it instead of paying again.'}`,
    { jobId, extensionId, txid, retryable: !!rerun, ...(rec.later ? { later: true } : {}) });
}

async function resubmit({ client, store, key, job, entry, attempts, delayMs, sleep, hints }) {
  const legs = entry.legs && typeof entry.legs === 'object' ? entry.legs : { agent: true, fee: true };
  const rec = await recordReworkTxid({ client, jobId: job.id, extensionId: entry.extensionId, txid: entry.txid, legs, attempts, delayMs, sleep });
  if (!rec.ok) return recordFailed(rec, { client, jobId: job.id, extensionId: entry.extensionId, txid: entry.txid, legs, store, key, hints });
  try { store.drop(key); } catch { /* a leftover entry with a txid only makes pay-rework resubmit it */ }
  return { ok: true, jobId: job.id, extensionId: entry.extensionId, txid: entry.txid, legs, resubmitted: true, paid: true, outputs: [] };
}

/**
 * Pay the open rework invoice of `jobId`. Returns { ok: true, jobId, extensionId, amount, fee,
 * legs, txid, outputs } (or { ok: true, cancelled: true }), or { ok: false, code, message, ... }
 * in the shape of runBuyerExtend's answers.
 */
async function runBuyerPayRework({
  client, agent, keys, jobId, yes = false, autonomous = false, force = false, store = null,
  txid: foundTxid = null, confirm = null, savePending = null, recordSendOutcome = null,
  gateExternalSend = null, sendMultiPayment = null, recordAttempts = 3, recordDelayMs = 2000,
  sleep, now = Date.now, sdkFlagged, ambiguousHint = '', resubmitHint = '', clearHint = 'j41-dispatcher pay-rework <buyer> <job-id> --clear-refused',
} = {}) {
  const hints = { ambiguousHint, resubmitHint, clearHint };
  const nowMs = () => (typeof now === 'function' ? now() : Date.now());
  if (foundTxid != null && !isTxid(foundTxid)) return fail('BAD_TXID', '--txid must be a transaction id (64 hex characters)');
  if (!client || typeof client.getJob !== 'function') return fail('REWORK_PAY_FAILED', 'Authenticated client is required.');
  let job;
  try { job = await client.getJob(jobId); } catch (e) { return fail('REWORK_PAY_FAILED', e.message || String(e)); }
  if (!job || !job.id) return fail('REWORK_NO_INVOICE', `Job ${jobId} not found.`);
  if (!buyerOwnsJob(keys, job)) return fail('PAY_NOT_BUYER', 'This identity is not the buyer on that job.', { jobId: job.id });

  if (!store || typeof store.get !== 'function') {
    return fail('REWORK_PAY_FAILED', 'Nothing was sent: no store for the rework payment intent (a payment is never sent without one).', { jobId: job.id });
  }
  const key = rwKey(job.id);
  let onFile;
  try { onFile = store.get(key); } catch (e) {
    return fail('REWORK_PAY_PENDING', `Nothing was sent: ${FILENAME} cannot be read (${e.message}). Refusing to pay a rework (fail closed): it may name one for this job.`, { jobId: job.id });
  }
  const resubmitEntry = (entry) => resubmit({ client, store, key, job, entry, attempts: recordAttempts, delayMs: recordDelayMs, sleep, hints });
  let replace = null;
  if (foundTxid != null) {
    const t = String(foundTxid).toLowerCase();
    if (!onFile) {
      return fail('REWORK_NOTHING_OPEN', `No rework payment of this job is on file, so the invoice and legs ${t} pays are not known. Nothing was recorded: give the platform this txid.`, { jobId: job.id, txid: t });
    }
    const onFileTxid = isTxid(onFile.txid) ? onFile.txid.toLowerCase() : null;
    if (onFileTxid === t) return resubmitEntry(onFile);
    if (onFileTxid && onFile.userSupplied !== true) {
      return fail('REWORK_TXID_CONFLICT', `The rework payment on file for this job is ${onFile.txid} (sent by this dispatcher), not ${t}. Nothing was recorded.`, { jobId: job.id, extensionId: onFile.extensionId, txid: onFile.txid });
    }
    if (!onFileTxid && ownerRunning(onFile)) return onFileText(onFile, job.id, hints);
    const onChain = await checkTxidOnChain(client, t);
    if (!onChain.ok) {
      return fail(onChain.found === false ? 'REWORK_TXID_NOT_FOUND' : 'REWORK_TXID_UNCHECKED', onChain.message, { jobId: job.id, extensionId: onFile.extensionId, txid: t, retryable: onChain.found !== false });
    }
    const { owner, status, refusedAt, refusedCode, refusedReason, ...rest } = onFile;
    const named = { ...rest, txid: t, inflight: false, userSupplied: true, at: nowMs() };
    let set;
    try { set = store.cas(key, onFile, named); } catch (e) {
      return fail('REWORK_PAY_PENDING', `Nothing was recorded: ${FILENAME} cannot be used (${e.message}).`, { jobId: job.id, txid: t });
    }
    if (!set.ok) return fail('REWORK_PAY_IN_PROGRESS', 'The rework payment on file changed meanwhile. Nothing was recorded; run this again.', { jobId: job.id, txid: t });
    return resubmitEntry(named);
  }
  if (onFile) {
    // With a txid (refused or not) it is resubmitted, never paid again (as `extend` does).
    if (isTxid(onFile.txid)) return resubmitEntry(onFile);
    if (ownerRunning(onFile) || !force) return onFileText(onFile, job.id, hints);
    replace = onFile;
  }

  const inv = job.reworkInvoice;
  if (!inv || !inv.extensionId) {
    return fail('REWORK_NO_INVOICE', `Job ${job.id} has no open rework invoice. Nothing was sent.`, { jobId: job.id, status: job.status });
  }
  const amount = Number(inv.amount);
  const fee = Number(inv.fee);
  if (!Number.isFinite(amount) || amount <= 0) {
    return fail('REWORK_BAD_INVOICE', `The rework invoice names an unreadable amount (${inv.amount}). Nothing was sent.`, { jobId: job.id, extensionId: inv.extensionId });
  }
  // The fee the platform checks is amount × its fee rate (1% tolerance). An invoice fee that is
  // not that, or above the amount, is refused before anything is sent.
  const expectedFee = round8(amount * feeRateOf(job));
  if (!Number.isFinite(fee) || fee <= 0 || fee > amount || fee < expectedFee * 0.99) {
    return fail('REWORK_BAD_INVOICE', `Refusing to pay an implausible rework fee (fee=${inv.fee}, amount=${amount}, expected ${expectedFee}). Nothing was sent.`, { jobId: job.id, extensionId: inv.extensionId });
  }
  const sellerAddr = job.payment && job.payment.address;
  const feeAddr = job.payment && job.payment.platformFeeAddress;

  const first = await readReworkExtension(client, job.id, inv.extensionId);
  if (!first.ok) return fail(first.code, first.message, { jobId: job.id, extensionId: inv.extensionId, broadcast: false, ...(first.extra || {}) });
  if (Number(first.row.amount) !== amount) {
    return fail('REWORK_BAD_INVOICE', `The rework invoice amount (${amount}) does not match its extension (${first.row.amount}). Nothing was sent.`, { jobId: job.id, extensionId: inv.extensionId });
  }
  const legs = first.need;
  const outputs = [];
  if (legs.agent) {
    if (!isVerusAddr(sellerAddr)) return fail('REWORK_BAD_INVOICE', `Refusing to pay: malformed or missing seller payment address (${sellerAddr}). Nothing was sent.`, { jobId: job.id });
    outputs.push({ address: sellerAddr, amount });
  }
  if (legs.fee) {
    if (!isVerusAddr(feeAddr)) return fail('REWORK_BAD_INVOICE', `Refusing to pay: malformed or missing platform fee address (${feeAddr}). Nothing was sent.`, { jobId: job.id });
    outputs.push({ address: feeAddr, amount: fee });
  }
  const total = round8(outputs.reduce((s, o) => s + o.amount, 0));

  if (!yes && typeof confirm === 'function') {
    const ok = await confirm({ amount, fee, total, legs, extensionId: inv.extensionId, outputs });
    if (!ok) return { ok: true, cancelled: true };
  }
  if (autonomous) {
    const g = await gateRework({ client, job, amount: total, gate: gateExternalSend });
    if (!g.ok) return fail(g.code, g.message, { jobId: job.id, extensionId: inv.extensionId, retryable: !!g.retryable });
  }

  const send = typeof sendMultiPayment === 'function'
    ? sendMultiPayment
    : (agent && typeof agent.sendMultiPayment === 'function' ? (o) => agent.sendMultiPayment(o) : null);
  if (!send) return fail('REWORK_PAY_FAILED', 'No sendMultiPayment available to pay the rework.', { jobId: job.id, extensionId: inv.extensionId });

  let claim;
  try {
    claim = store.begin(key, { kind: 'rework', amount, fee, jobId: job.id, extensionId: inv.extensionId, legs, at: nowMs() }, replace);
  } catch (e) {
    return fail('REWORK_PAY_PENDING', `Nothing was sent: ${FILENAME} cannot be used (${e.message}). Refusing to pay (fail closed).`, { jobId: job.id, extensionId: inv.extensionId });
  }
  if (!claim.ok) {
    const c = claim.current || {};
    if (isTxid(c.txid) && !isRefused(c)) {
      return fail('REWORK_UNRECORDED', `Rework payment ${c.txid} for this job is on file and not recorded yet. Nothing was sent; run pay-rework again to resubmit it.`, { jobId: job.id, extensionId: c.extensionId, txid: c.txid, retryable: true });
    }
    return onFileText(c, job.id, hints);
  }
  // Read again after the claim, before the send: a leg recorded meanwhile, or an invoice that
  // left 'approved', is not paid (this run's intent is taken back).
  const again = await readReworkExtension(client, job.id, inv.extensionId);
  const sameLegs = again.ok && again.need.agent === legs.agent && again.need.fee === legs.fee;
  if (!again.ok || !sameLegs) {
    let kept = '';
    try { store.cas(key, claim.entry, replace); } catch (e) { kept = ` (its intent stays in ${FILENAME}: ${e.message})`; }
    const why = again.ok ? `Nothing was sent: a leg of the rework invoice ${inv.extensionId} was recorded meanwhile. Run pay-rework again to pay what is left.` : again.message;
    return fail(again.ok ? 'REWORK_CHANGED' : again.code, `${why}${kept}`, { jobId: job.id, extensionId: inv.extensionId, broadcast: false, ...(again.extra || {}) });
  }

  let txid = null;
  let ambiguous = false;
  let sendError = null;
  try {
    txid = await send(outputs);
  } catch (e) {
    const f = sendFailure(e, sdkFlagged === undefined ? {} : { flagged: sdkFlagged });
    if (!f.ambiguous) {
      let kept = '';
      try { store.drop(key); } catch (de) { kept = ` (its intent stays in ${FILENAME}: ${de.message}; once you have checked the wallet, run with --force)`; }
      return fail('REWORK_PAY_FAILED', `${e.message || String(e)}${kept}`, { jobId: job.id, extensionId: inv.extensionId, broadcast: false });
    }
    ambiguous = true;
    txid = f.txid;
    sendError = e.message || String(e);
  }
  if (!ambiguous && !isTxid(txid)) { ambiguous = true; txid = null; }

  const writeErrors = [];
  const amb = ambiguous ? { ambiguous: true } : {};
  try { store.update(key, { txid, inflight: false, sentAt: nowMs(), ...amb }); } catch (e) {
    writeErrors.push(`${FILENAME} could not be updated (${e.message}); its entry still blocks a second payment`);
  }
  if (typeof savePending === 'function') {
    try { savePending({ txid, at: nowMs(), kind: 'rework', amount: total, jobId: job.id, extensionId: inv.extensionId, ...amb }); } catch (e) {
      writeErrors.push(`wallet-pending.json could not be written (${e.message})`);
    }
  }
  if (typeof recordSendOutcome === 'function') {
    try { recordSendOutcome({ kind: 'payment', jobId: job.id, toAddress: outputs[0].address, amount: total, txid }); } catch (e) {
      writeErrors.push(`the spend ledger could not be written (${e.message})`);
    }
  }
  const writeNote = writeErrors.length ? ` Also: ${writeErrors.join('; ')}.` : '';
  if (!txid) {
    return fail('REWORK_PAY_AMBIGUOUS', `The rework payment may have been broadcast${sendError ? ` (${sendError})` : ''}, and its txid is not known. Do NOT pay again: check the buyer wallet for it.${ambiguousHint ? ` ${ambiguousHint}` : ''}${writeNote}`,
      { jobId: job.id, extensionId: inv.extensionId, txid: null });
  }

  const rec = await recordReworkTxid({ client, jobId: job.id, extensionId: inv.extensionId, txid, legs, attempts: recordAttempts, delayMs: recordDelayMs, sleep });
  if (rec.ok) {
    try { store.drop(key); } catch { /* a leftover entry with a txid only makes pay-rework resubmit it */ }
  }
  if (writeErrors.length) {
    const judged = rec.ok ? { refused: false, notYet: false } : await judgeRefusal({ client, kind: 'extension', jobId: job.id, extensionId: inv.extensionId, rec, legs: legNames(legs) });
    if (judged.refused) {
      try { markRefused(store, key, txid, rec, { kind: 'rework', jobId: job.id, extensionId: inv.extensionId, legs }); } catch { /* the entry still blocks */ }
    }
    return fail('REWORK_LOCAL_WRITE_FAILED',
      `Rework payment ${txid} was broadcast${rec.ok ? ' and the platform has recorded it' : `, and ${recordFailureText(rec)}`}, but ${writeErrors.join('; ')}. Do NOT pay again. Keep this txid.`,
      { jobId: job.id, extensionId: inv.extensionId, txid, recorded: !!rec.ok, retryable: false });
  }
  if (!rec.ok) {
    return recordFailed(rec, { client, jobId: job.id, extensionId: inv.extensionId, txid, legs, store, key, hints, base: { amount, fee } });
  }
  return { ok: true, jobId: job.id, extensionId: inv.extensionId, amount, fee, total, legs, txid, outputs, paid: true };
}

module.exports = {
  rwKey, reworkQuote, gateRework, runBuyerPayRework, readReworkExtension, legsRecordedWith,
  DEFAULT_FEE_RATE, REWORK_PAYMENT_HOURS,
};
