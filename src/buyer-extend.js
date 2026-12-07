'use strict';
/**
 * Buyer job extend. Labour only while in_progress/paused (delivered is a
 * proven 400). GPU Cat-1 also extends delivered leases — payment is what
 * grows the lease; the buyer does not need the seller process online.
 */
const { planHirePayment, buyerOwnsJob } = require('./hire-pay');
const { paymentOutputs, loadSellerRecipientSet } = require('./hire');
const { isTxid, sendFailure, submitSameTxid } = require('./money-outcome');
const { extKey, ownerRunning, FILENAME } = require('./unrecorded-payments');
const {
  recordFailureText, isRefused, markRefused, refusedText, refusalOf, checkTxidOnChain, judgeRefusal, notYetText,
} = require('./buyer-pay');

const DEFAULT_EXT_CLEAR_HINT = 'j41-dispatcher extend <buyer> <job-id> --clear-refused';

/** Has the platform recorded `txid` as extension `extensionId`'s payment? (GET .../extensions) */
function extensionPaidWith(list, extensionId, txid) {
  const rows = Array.isArray(list) ? list : (list && Array.isArray(list.data) ? list.data : []);
  const ext = rows.find((x) => x && x.id === extensionId);
  return !!(ext && typeof ext.agentTxid === 'string' && ext.agentTxid.toLowerCase() === String(txid).toLowerCase());
}

const LABOUR_OPEN = new Set(['in_progress', 'paused']);
const GPU_OPEN = new Set(['in_progress', 'paused', 'delivered']);
const DEFAULT_WAIT_MS = 180000;
const DEFAULT_POLL_MS = 5000;

function isGpuRentalJob(job) {
  if (!job || typeof job !== 'object') return false;
  const t = job.serviceType || job.service_type
    || (job.service && (job.service.serviceType || job.service.service_type));
  if (t === 'gpu-rental') return true;
  const kind = job.listingKind || job.kind || job.sellerKind;
  if (kind === 'compute') return true;
  return false;
}

async function jobIsGpuRental(job, client) {
  if (isGpuRentalJob(job)) return true;
  if (!job || !job.serviceId || !client || typeof client.getService !== 'function') return false;
  try {
    const svc = await client.getService(job.serviceId);
    const t = svc && (svc.serviceType || svc.service_type);
    return t === 'gpu-rental';
  } catch {
    return false;
  }
}

function assertExtendOpen(job, { gpu = isGpuRentalJob(job) } = {}) {
  if (!job || !job.id) {
    return { ok: false, code: 'EXTEND_NOT_OPEN', message: 'Job not found.', gpu: false };
  }
  const status = String(job.status || '');
  if (gpu) {
    if (GPU_OPEN.has(status)) return { ok: true, gpu: true };
    return {
      ok: false,
      code: 'EXTEND_NOT_OPEN',
      message: `GPU job status ${status} is not extendable (need an active lease or delivered Cat-1).`,
      gpu: true,
      status,
    };
  }
  if (LABOUR_OPEN.has(status)) return { ok: true, gpu: false };
  return {
    ok: false,
    code: 'EXTEND_NOT_OPEN',
    message: `Labour job status ${status} is not extendable (need in_progress or paused).`,
    gpu: false,
    status,
  };
}

// The backend's PLATFORM_FEE_RATE, used only when the job does not carry payment.feeRate.
const DEFAULT_FEE_RATE = 0.05;

/**
 * The payment block an extension is paid against. An extension that carries its own payment block
 * is paid by it. Otherwise the job's addresses are used with the fee of THIS amount: the
 * platform checks an extension's fee as its amount × the fee rate (1% tolerance). Final review:
 * job.payment.feeAmount is the hire's fee (job amount × rate); paying it for an extension of
 * another amount made the platform refuse the record (INSUFFICIENT_FEE) after the money moved.
 */
function pickExtensionPayment(extension, job, amount) {
  if (extension && extension.payment) return extension.payment;
  if (!job || !job.payment) return null;
  const p = job.payment;
  const amt = Number(amount);
  if (p.platformFeeAddress == null && p.feeAmount == null) return p;
  if (!Number.isFinite(amt) || amt <= 0) return p;
  let rate = Number(p.feeRate);
  if (!(Number.isFinite(rate) && rate > 0 && rate < 1)) {
    const fa = Number(p.feeAmount);
    const ja = Number(job.amount);
    rate = Number.isFinite(fa) && Number.isFinite(ja) && fa > 0 && ja > 0 ? fa / ja : DEFAULT_FEE_RATE;
  }
  // Same rounding as the backend's expectedFee (+(amount × rate).toFixed(8)).
  return { ...p, feeAmount: +(amt * rate).toFixed(8) };
}

function unwrapExtension(raw) {
  if (!raw) return null;
  if (raw.id) return raw;
  if (raw.data && raw.data.id) return raw.data;
  return raw;
}

function fail(code, message, extra = {}) {
  return { ok: false, code, message, ...extra };
}

/** Ask the platform to record `txid` as extension `extensionId`'s payment: same txid every try. */
function recordExtensionTxid({ client, jobId, extensionId, txid, dual, attempts, delayMs, sleep }) {
  const agentTxid = txid;
  const feeTxid = dual ? txid : undefined;
  if (typeof client.payExtension !== 'function') {
    return Promise.resolve({ ok: false, error: new Error('Client cannot payExtension.'), retryable: false, agentTxid, feeTxid });
  }
  return submitSameTxid({
    submit: () => client.payExtension(jobId, extensionId, agentTxid, feeTxid),
    confirm: typeof client.getExtensions === 'function'
      ? async () => extensionPaidWith(await client.getExtensions(jobId), extensionId, txid)
      : null,
    attempts, delayMs, sleep,
  }).then((r) => ({ ...r, agentTxid, feeTxid }));
}

/**
 * A failed extension record. Refused for good (fix round 2, N1 (c)): the entry is kept as refused
 * (txid kept) and EXTEND_REFUSED names the clear command. Fix round 3, N-R2-1: refused only once
 * the platform cannot record it (judgeRefusal); a pending extension, or an approved one not paid
 * yet, is "not yet": EXTEND_RECORD_FAILED, retryable, the entry kept as it is. Otherwise
 * EXTEND_RECORD_FAILED, with a retryable flag that is true only when a rerun can help.
 */
async function recordFailed(rec, { client, jobId, extensionId, txid, resubmitHint, store = null, key = null, base = {}, clearHint = DEFAULT_EXT_CLEAR_HINT }) {
  const judged = await judgeRefusal({ client, kind: 'extension', jobId, extensionId, rec });
  if (judged.notYet) {
    return fail('EXTEND_RECORD_FAILED',
      `${notYetText(txid, rec, judged.reason, 'Extension payment')}${resubmitHint ? ` ${resubmitHint}` : ''}`,
      { jobId, extensionId, txid, retryable: true, later: true, notYet: true });
  }
  if (judged.refused) {
    let note = '';
    if (store && key) {
      try { markRefused(store, key, txid, rec, { kind: 'extension', jobId, extensionId, ...base }); } catch (e) {
        note = ` (${FILENAME} could not mark it refused: ${e.message}; its entry still blocks a second payment)`;
      }
    }
    return fail('EXTEND_REFUSED',
      `Do NOT pay again. ${refusedText(txid, refusalOf(rec), clearHint, 'Extension payment')}${note}`,
      { jobId, extensionId, txid, retryable: false, refused: true });
  }
  const rerun = rec.retryable || rec.later;
  const what = rerun
    ? `Run extend again${rec.later ? ' later' : ''} to resubmit this same txid (nothing is paid twice)${resubmitHint ? `: ${resubmitHint}` : '.'}`
    : `Give the platform this txid. It stays on file, so extend resubmits it instead of paying this job's extension again.`;
  return fail('EXTEND_RECORD_FAILED',
    `Extension payment ${txid} was broadcast, and ${recordFailureText(rec)}. Do NOT pay again. ${what}`,
    { jobId, extensionId, txid, retryable: !!rerun, ...(rec.later ? { later: true } : {}) });
}

/**
 * Fix round 1, I7: an extension payment on file with a txid (its record failed, or `--txid` named
 * it): resubmit that txid for its extension. Never requests a new extension, never sends.
 */
async function resubmitOpenExtension({ client, store, key, job, open, gpu, attempts, delayMs, sleep, resubmitHint, clearHint }) {
  const txid = open.txid;
  const rec = await recordExtensionTxid({
    client, jobId: job.id, extensionId: open.extensionId, txid, dual: !!open.dual, attempts, delayMs, sleep,
  });
  if (!rec.ok) return recordFailed(rec, { client, jobId: job.id, extensionId: open.extensionId, txid, resubmitHint, store, key, clearHint });
  try { store.drop(key); } catch { /* a leftover entry with a txid only makes extend resubmit it */ }
  return {
    ok: true, jobId: job.id, extensionId: open.extensionId, amount: open.amount, gpu: !!gpu,
    paid: true, resubmitted: true, txid, outputs: [], pending: false,
    agentTxid: rec.agentTxid, feeTxid: rec.feeTxid || null,
  };
}

function inProgress(open, jobId) {
  const pid = String(open.owner || '').split(':')[0];
  return fail('EXTEND_IN_PROGRESS',
    `Another extension payment for this job is being sent right now (process ${pid}). Not paying again.`,
    { jobId, extensionId: open.extensionId });
}

function ambiguousOnFile(open, jobId, ambiguousHint) {
  return fail('EXTEND_PAY_AMBIGUOUS',
    `An extension payment for this job (extension ${open.extensionId}) may already have been broadcast, and its txid is not known. Not paying again: check the buyer wallet for it.${ambiguousHint ? ` ${ambiguousHint}` : ''}`,
    { jobId, extensionId: open.extensionId, txid: null });
}

// An extension in one of these states can still take its payment (the platform records it once
// the extension is approved).
const EXTENSION_PAYABLE = new Set(['pending', 'approved']);

/**
 * Fix round 2, I6 (iii): read extension `extensionId` of job `jobId` again right before its send.
 * Returns { ok: true } or { ok: false, code, message, extra }: EXTEND_ALREADY_PAID (it carries a
 * txid, or is paid), EXTEND_NOT_PAYABLE (another state), EXTEND_RECHECK_FAILED (cannot be read, or
 * not listed: fail closed).
 */
async function recheckExtensionUnpaid(client, jobId, extensionId) {
  let rows;
  try {
    if (!client || typeof client.getExtensions !== 'function') throw new Error('this client cannot read extensions');
    const list = await client.getExtensions(jobId);
    rows = Array.isArray(list) ? list : (list && Array.isArray(list.data) ? list.data : null);
    if (!rows) throw new Error('the platform returned no extension list');
  } catch (e) {
    return {
      ok: false, code: 'EXTEND_RECHECK_FAILED', extra: { retryable: true },
      message: `Nothing was sent: extension ${extensionId} could not be read again right before the send (${(e && e.message) || String(e)}). Refusing to pay an extension whose state is unknown (fail closed).`,
    };
  }
  const ext = rows.find((x) => x && x.id === extensionId);
  if (!ext) {
    return {
      ok: false, code: 'EXTEND_RECHECK_FAILED', extra: { retryable: true },
      message: `Nothing was sent: extension ${extensionId} is not in the job's extension list. Refusing to pay it (fail closed).`,
    };
  }
  const held = [ext.agentTxid, ext.feeTxid].find((t) => typeof t === 'string' && t);
  if (held || ext.status === 'paid') {
    return {
      ok: false, code: 'EXTEND_ALREADY_PAID', extra: { txid: held ? held.toLowerCase() : null },
      message: `Nothing was sent: extension ${extensionId} is already paid${held ? ` (${held})` : ''}. Not paying it again.`,
    };
  }
  if (!EXTENSION_PAYABLE.has(String(ext.status))) {
    return {
      ok: false, code: 'EXTEND_NOT_PAYABLE', extra: { status: ext.status },
      message: `Nothing was sent: extension ${extensionId} is ${ext.status} and cannot take a payment.`,
    };
  }
  return { ok: true };
}

async function defaultSleep(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return;
  await new Promise((r) => setTimeout(r, n));
}

function planNowFn(now) {
  if (typeof now === 'function') return now;
  if (Number.isFinite(Number(now))) return () => Number(now);
  return Date.now;
}

async function waitOldPending({
  pay, wait, force, pending, now, loadPending, resolvePending, sleep, waitMs, pollMs,
}) {
  if (!pay) return { ok: true, pending: pending || null };
  // Wait-loop clock must advance. A frozen `now` number is only for planHirePayment in tests.
  const clock = typeof now === 'function' ? now : Date.now;
  const planNow = planNowFn(now);
  let stamp = pending;
  if (typeof loadPending === 'function') {
    try { stamp = loadPending(); } catch { stamp = pending; }
  }
  if (wait && !force && typeof resolvePending === 'function') {
    const sleepFn = typeof sleep === 'function' ? sleep : defaultSleep;
    const budget = Number.isFinite(Number(waitMs)) ? Number(waitMs) : DEFAULT_WAIT_MS;
    const interval = Number.isFinite(Number(pollMs)) ? Number(pollMs) : DEFAULT_POLL_MS;
    const deadline = clock() + budget;
    while (clock() < deadline) {
      const p = planHirePayment({ pending: stamp, now: clock(), force: false });
      if (p.ok) break;
      await sleepFn(interval);
      stamp = await resolvePending(typeof loadPending === 'function' ? loadPending() : stamp);
    }
  }
  if (typeof loadPending === 'function') {
    try { stamp = loadPending(); } catch { /* keep last stamp */ }
  }
  const pendingPlan = planHirePayment({ pending: stamp, now: planNow(), force: !!force });
  if (!pendingPlan.ok) return fail(pendingPlan.code, pendingPlan.reason);
  return { ok: true, pending: stamp };
}

async function runBuyerExtend({
  client,
  agent,
  keys,
  jobId,
  amount,
  reason,
  pay = true,
  wait = false,
  force = false,
  yes = false,
  autonomous = false,
  pending,
  loadPending,
  savePending,
  resolvePending,
  waitUnlink,
  confirm,
  sendMultiPayment,
  now,
  sleep,
  waitMs = DEFAULT_WAIT_MS,
  pollMs = DEFAULT_POLL_MS,
  gateExternalSend,
  recordSendOutcome,
  recordAttempts = 3,
  recordDelayMs = 2000,
  store = null,
  txid: foundTxid = null,
  ambiguousHint = '',
  resubmitHint = '',
  clearHint = DEFAULT_EXT_CLEAR_HINT,
  sdkFlagged,
} = {}) {
  const amt = Number(amount);
  if (foundTxid != null && !isTxid(foundTxid)) {
    return fail('BAD_TXID', '--txid must be a transaction id (64 hex characters)');
  }
  if (foundTxid == null && (!Number.isFinite(amt) || amt <= 0)) {
    return fail('BAD_AMOUNT', '--amount must be a positive number');
  }
  const nowMs = () => (typeof now === 'function' ? now() : (Number.isFinite(Number(now)) ? Number(now) : Date.now()));
  const sleepFn = typeof sleep === 'function' ? sleep : undefined;
  if (!client || typeof client.getJob !== 'function') {
    return fail('EXTEND_FAILED', 'Authenticated client is required.');
  }

  let job;
  try {
    job = await client.getJob(jobId);
  } catch (e) {
    return fail('EXTEND_FAILED', e.message || String(e));
  }
  if (!job || !job.id) {
    return fail('EXTEND_NOT_OPEN', `Job ${jobId} not found.`);
  }
  if (!buyerOwnsJob(keys, job)) {
    return fail('PAY_NOT_BUYER', 'This identity is not the buyer on that job.', { jobId: job.id });
  }

  const gpu = await jobIsGpuRental(job, client);

  // Fix round 1 (I5, I7, M4b, M4c): an extension payment of this job on file decides first. With
  // a txid it is resubmitted (whatever the job's state now); without one it blocks a second
  // payment until it is resolved: `--txid` (found in the wallet) or `--force` (sure it never left).
  const key = extKey(job.id);
  let replace = null;
  if (pay || foundTxid != null) {
    if (!store || typeof store.get !== 'function') {
      return fail('EXTEND_FAILED', 'Nothing was sent: no store for the extension payment intent (a payment is never sent without one).', { jobId: job.id });
    }
    let onFile;
    try {
      onFile = store.get(key);
    } catch (e) {
      return fail('EXTEND_PENDING', `Nothing was sent: ${FILENAME} cannot be read (${e.message}). Refusing to pay an extension (fail closed): it may name one for this job.`, { jobId: job.id });
    }
    const resubmit = (entry) => resubmitOpenExtension({
      client, store, key, job, open: entry, gpu, attempts: recordAttempts, delayMs: recordDelayMs, sleep: sleepFn, resubmitHint, clearHint,
    });
    if (foundTxid != null) {
      const txid = String(foundTxid).toLowerCase();
      if (!onFile) {
        return fail('EXTEND_NOTHING_OPEN',
          `No extension payment of this job is on file, so the extension ${txid} pays is not known. Nothing was recorded: give the platform this txid.`,
          { jobId: job.id, txid });
      }
      const onFileTxid = isTxid(onFile.txid) ? onFile.txid.toLowerCase() : null;
      if (onFileTxid === txid) return resubmit(onFile);
      // Fix round 2, N1 (b): a txid the user named earlier may be replaced; one this dispatcher sent
      // never is (money that left).
      if (onFileTxid && onFile.userSupplied !== true) {
        return fail('EXTEND_TXID_CONFLICT',
          `The extension payment on file for this job is ${onFile.txid} (sent by this dispatcher), not ${txid}. Nothing was recorded.${isRefused(onFile) ? ` ${refusedText(onFile.txid, { code: onFile.refusedCode || '?', reason: onFile.refusedReason || '' }, clearHint, 'Extension payment')}` : ''}`,
          { jobId: job.id, extensionId: onFile.extensionId, txid: onFile.txid });
      }
      if (!onFileTxid && ownerRunning(onFile)) return inProgress(onFile, job.id);
      // N1 (a): checked on chain before it is stored.
      const onChain = await checkTxidOnChain(client, txid);
      if (!onChain.ok) {
        return fail(onChain.found === false ? 'EXTEND_TXID_NOT_FOUND' : 'EXTEND_TXID_UNCHECKED', onChain.message,
          { jobId: job.id, extensionId: onFile.extensionId, txid, retryable: onChain.found !== false });
      }
      const {
        owner, status, refusedAt, refusedCode, refusedReason, ...rest
      } = onFile;
      const named = { ...rest, txid, inflight: false, userSupplied: true, at: nowMs() };
      let set;
      try { set = store.cas(key, onFile, named); } catch (e) {
        return fail('EXTEND_PENDING', `Nothing was recorded: ${FILENAME} cannot be used (${e.message}).`, { jobId: job.id, txid });
      }
      if (!set.ok) return fail('EXTEND_IN_PROGRESS', 'The extension payment on file changed meanwhile. Nothing was recorded; run this again.', { jobId: job.id, txid });
      return resubmit(named);
    }
    if (onFile) {
      if (isTxid(onFile.txid)) return resubmit(onFile);
      if (ownerRunning(onFile)) return inProgress(onFile, job.id);
      if (!force) return ambiguousOnFile(onFile, job.id, ambiguousHint);
      replace = onFile;
    }
  }

  const open = assertExtendOpen(job, { gpu });
  if (!open.ok) {
    return fail(open.code, open.message, { jobId: job.id, status: job.status, gpu: open.gpu });
  }

  // PAY_PENDING before requestExtension — an unpaid leftover extension is the
  // same class of bug as hire minting a job then refusing the spend.
  const pendingGate = await waitOldPending({
    pay, wait, force, pending, now, loadPending, resolvePending, sleep, waitMs, pollMs,
  });
  if (!pendingGate.ok) return pendingGate;

  if (!yes && typeof confirm === 'function') {
    const ok = await confirm({ amountText: String(amt), pay: !!pay });
    if (!ok) return { ok: true, cancelled: true };
  }

  if (typeof client.requestExtension !== 'function') {
    return fail('EXTEND_FAILED', 'Client cannot requestExtension.');
  }

  let extension;
  try {
    extension = unwrapExtension(await client.requestExtension(job.id, amt, reason));
  } catch (e) {
    return fail('EXTEND_FAILED', e.message || String(e), { jobId: job.id });
  }
  if (!extension || !extension.id) {
    return fail('EXTEND_FAILED', 'Platform did not return an extension id.', { jobId: job.id });
  }

  const result = {
    ok: true,
    jobId: job.id,
    extensionId: extension.id,
    amount: amt,
    gpu,
    paid: false,
    txid: null,
    outputs: [],
    pending: false,
  };
  if (!pay) return result;

  const send = typeof sendMultiPayment === 'function'
    ? sendMultiPayment
    : (agent && typeof agent.sendMultiPayment === 'function'
      ? (outputs) => agent.sendMultiPayment(outputs)
      : null);
  if (!send) {
    return fail('EXTEND_FAILED', 'No sendMultiPayment available to pay the extension.', {
      jobId: job.id,
      extensionId: extension.id,
    });
  }

  let outputs;
  try {
    outputs = paymentOutputs({ payment: pickExtensionPayment(extension, job, amt) }, amt);
  } catch (e) {
    const m = String(e.message || e);
    const code = /^([A-Z][A-Z0-9_]+):/.exec(m);
    return fail(code ? code[1] : 'EXTEND_FAILED', m, { jobId: job.id, extensionId: extension.id });
  }

  if (autonomous) {
    const gate = typeof gateExternalSend === 'function'
      ? gateExternalSend
      : require('./spend-policy').gateExternalSend;
    const sellerId = job.sellerVerusId || job.seller;
    let payInfo = null;
    if (client && typeof client.getAgentPaymentAddress === 'function') {
      try { payInfo = await client.getAgentPaymentAddress(sellerId); } catch (e) {
        return fail('RECIPIENT_UNRESOLVED', `Cannot resolve seller address: ${e.message}`, {
          jobId: job.id, extensionId: extension.id,
        });
      }
    }
    const fallback = [payInfo && payInfo.address, payInfo && payInfo.iAddress];
    const expected = await loadSellerRecipientSet(client, sellerId, fallback);
    if (!expected.length) {
      return fail('RECIPIENT_UNRESOLVED', 'No on-chain address for the seller.', {
        jobId: job.id, extensionId: extension.id,
      });
    }
    const g = gate({
      jobId: job.id,
      toAddress: outputs[0] && outputs[0].address,
      amount: amt,
      jobPrice: amt,
      kind: 'payment',
      expectedRecipients: expected,
    });
    if (!g.allowed) {
      return fail('SPEND_DENIED', g.reason, {
        jobId: job.id, extensionId: extension.id, retryable: !!g.retryable,
      });
    }
  }

  // Fix round 1, I5: the intent goes on file before the send, and only if nothing for this job's
  // extension is on file (or it is still the entry `--force` replaces). Of two extends racing
  // here, one sends.
  let claim;
  try {
    claim = store.begin(key, {
      kind: 'extension', amount: amt, jobId: job.id, extensionId: extension.id, dual: outputs.length > 1, at: nowMs(),
    }, replace);
  } catch (e) {
    return fail('EXTEND_PENDING', `Nothing was sent: ${FILENAME} cannot be used (${e.message}). Refusing to pay (fail closed).`, {
      jobId: job.id, extensionId: extension.id,
    });
  }
  if (!claim.ok) {
    const c = claim.current || {};
    if (isRefused(c)) {
      return fail('EXTEND_REFUSED',
        `Nothing was sent: an extension payment of this job is on file. ${refusedText(c.txid, { code: c.refusedCode || '?', reason: c.refusedReason || '' }, clearHint, 'Extension payment')}`,
        { jobId: job.id, extensionId: c.extensionId, txid: c.txid, retryable: false, refused: true });
    }
    if (isTxid(c.txid)) {
      return fail('EXTEND_UNRECORDED', `Extension payment ${c.txid} for this job is on file and not recorded yet. Nothing was sent; run extend again to resubmit it.`, {
        jobId: job.id, extensionId: c.extensionId, txid: c.txid, retryable: true,
      });
    }
    return ownerRunning(c) ? inProgress(c, job.id) : ambiguousOnFile(c, job.id, ambiguousHint);
  }

  // Fix round 2, I6 (iii): the extension is read again after the claim and before the send. One
  // that is already paid (or carries a txid), no longer payable, or cannot be read is not paid:
  // this run's intent is taken back (an entry `--force` replaced goes back on file).
  const recheck = await recheckExtensionUnpaid(client, job.id, extension.id);
  if (!recheck.ok) {
    let kept = '';
    try { store.cas(key, claim.entry, replace); } catch (e) { kept = ` (its intent stays in ${FILENAME}: ${e.message})`; }
    return fail(recheck.code, `${recheck.message}${kept}`, {
      jobId: job.id, extensionId: extension.id, broadcast: false, ...(recheck.extra || {}),
    });
  }

  // Item 20 (Task 5b): the stamp and the ledger line are written as soon as the money may have
  // left; payExtension is retried with the SAME txid and checked against the job's extensions;
  // an ambiguous send of the next SDK is recorded by err.txid (src/money-outcome.js).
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
      return fail('EXTEND_FAILED', `${e.message || String(e)}${kept}`, { jobId: job.id, extensionId: extension.id });
    }
    ambiguous = true;
    txid = f.txid;
    sendError = e.message || String(e);
  }
  // Today's SDK hands back JSON.stringify(body) for a 2xx without a txid: not a txid.
  if (!ambiguous && !isTxid(txid)) { ambiguous = true; txid = null; }

  // Fix round 1 (I4, I7): every local record is attempted whatever happens to the others, and the
  // spend ledger line is written in every mode (it was autonomous-only, so an interactive
  // extension payment left no line once wallet-pending.json was unlinked).
  const writeErrors = [];
  const amb = ambiguous ? { ambiguous: true } : {};
  try {
    store.update(key, { txid, inflight: false, sentAt: nowMs(), ...amb });
  } catch (e) {
    writeErrors.push(`${FILENAME} could not be updated (${e.message}); its entry still blocks a second payment`);
  }
  if (typeof savePending === 'function') {
    try {
      savePending({ txid, at: nowMs(), kind: 'extension', amount, jobId: job.id, extensionId: extension.id, ...amb });
    } catch (e) { writeErrors.push(`wallet-pending.json could not be written (${e.message})`); }
  }
  if (typeof recordSendOutcome === 'function') {
    try {
      recordSendOutcome({ kind: 'payment', jobId: job.id, toAddress: outputs[0] && outputs[0].address, amount: amt, txid });
    } catch (e) { writeErrors.push(`the spend ledger could not be written (${e.message})`); }
  }
  const writeNote = writeErrors.length ? ` Also: ${writeErrors.join('; ')}.` : '';
  if (!txid) {
    return fail('EXTEND_PAY_AMBIGUOUS',
      `The extension payment may have been broadcast${sendError ? ` (${sendError})` : ''}, and its txid is not known. Do NOT pay again: check the buyer wallet for it.${ambiguousHint ? ` ${ambiguousHint}` : ''}${writeNote}`,
      { jobId: job.id, extensionId: extension.id, txid: null });
  }

  const rec = await recordExtensionTxid({
    client, jobId: job.id, extensionId: extension.id, txid, dual: outputs.length > 1,
    attempts: recordAttempts, delayMs: recordDelayMs, sleep: sleepFn,
  });
  if (rec.ok) {
    try { store.drop(key); } catch { /* a leftover entry with a txid only makes extend resubmit it */ }
  }
  if (writeErrors.length) {
    const judged = rec.ok ? { refused: false, notYet: false } : await judgeRefusal({ client, kind: 'extension', jobId: job.id, extensionId: extension.id, rec });
    let refusedNote = judged.refused ? ` ${refusedText(txid, refusalOf(rec), clearHint, 'Extension payment')}` : '';
    if (judged.notYet) refusedNote = ` ${notYetText(txid, rec, judged.reason, 'Extension payment')}`;
    if (judged.refused) {
      try { markRefused(store, key, txid, rec, { kind: 'extension', jobId: job.id, extensionId: extension.id }); } catch { /* the entry still blocks */ }
    }
    return fail('EXTEND_LOCAL_WRITE_FAILED',
      `Extension payment ${txid} was broadcast${rec.ok ? ' and the platform has recorded it' : `, and ${recordFailureText(rec)}`}, but ${writeErrors.join('; ')}. Do NOT pay again. Keep this txid.${refusedNote}`,
      { jobId: job.id, extensionId: extension.id, txid, recorded: !!rec.ok, retryable: false });
  }
  if (!rec.ok) {
    return recordFailed(rec, {
      client, jobId: job.id, extensionId: extension.id, txid, resubmitHint, store, key, clearHint,
      base: { amount: amt, dual: outputs.length > 1 },
    });
  }
  const { agentTxid, feeTxid } = rec;

  result.paid = true;
  result.txid = txid;
  result.outputs = outputs;
  result.agentTxid = agentTxid;
  result.feeTxid = feeTxid || null;

  if (wait && typeof waitUnlink === 'function') {
    const waited = await waitUnlink({
      intervalMs: Number.isFinite(Number(pollMs)) ? Number(pollMs) : DEFAULT_POLL_MS,
      timeoutMs: Number.isFinite(Number(waitMs)) ? Number(waitMs) : DEFAULT_WAIT_MS,
    });
    result.pending = !waited || !waited.cleared;
  }
  return result;
}

module.exports = {
  isGpuRentalJob,
  jobIsGpuRental,
  assertExtendOpen,
  pickExtensionPayment,
  runBuyerExtend,
  recheckExtensionUnpaid,
  LABOUR_OPEN,
  GPU_OPEN,
};
