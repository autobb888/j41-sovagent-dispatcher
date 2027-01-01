'use strict';
/**
 * Buyer job extend. Labour only while in_progress/paused (delivered is a
 * proven 400). GPU Cat-1 also extends delivered leases — payment is what
 * grows the lease; the buyer does not need the seller process online.
 */
const fs = require('node:fs');
const path = require('node:path');
const { planHirePayment, buyerOwnsJob, dualPayTxids, feeAlreadyPaid, paymentSeen } = require('./hire-pay');
const { permitFor } = require('./signer/permits');
const { hireCode } = require('./sealed-hires/errors');
const { payJobOnce, resumeJobPayment, adoptPayment, settleTold, openPayments, markTold, attemptsOf, isTracked, othersOf } = require('./hire-payment');
const { paymentOutputs, loadSellerRecipientSet } = require('./hire');
const { isOwnFault, saidOf } = require('./own-fault');
const { makeFolder, replace } = require('./disk-files');

const LABOUR_OPEN = new Set(['in_progress', 'paused']);
const GPU_OPEN = new Set(['in_progress', 'paused', 'rework', 'delivered']); // the last from its first minute on
const DEFAULT_WAIT_MS = 180000;
const DEFAULT_POLL_MS = 5000;
/** Without --wait: how long to wait for the seller's approval. A running dispatcher approves in seconds. */
const APPROVAL_MS = 30000;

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
      message: `More time for a computer can only be bought while it is rented, and this hire is ${status}. Nothing was asked for.`,
      gpu: true,
      status,
    };
  }
  if (LABOUR_OPEN.has(status)) return { ok: true, gpu: false };
  return {
    ok: false,
    code: 'EXTEND_NOT_OPEN',
    message: `More can only be asked for while the work goes on, and this hire is ${status}. Nothing was asked for.`,
    gpu: false,
    status,
  };
}

/** The platform's share of an extension, as Junction41 works it out: 5 % of its price. */
const extensionFee = (amount) => Number((amount * 0.05).toFixed(8));

/** Seller and fee, to the job's addresses. The job's own feeAmount is the fee of the hire. */
function extensionOutputs(job, amount) {
  const p = job.payment || {};
  return paymentOutputs({ payment: p.platformFeeAddress ? { ...p, feeAmount: extensionFee(amount) } : p }, amount);
}

/** The request this machine made for a job and nobody was told the end of: it may be paid on the website meanwhile. */
const requestFile = (dir) => path.join(dir, 'requested');
function openRequest(dir) {
  try { return fs.readFileSync(requestFile(dir), 'utf8'); } catch (e) {
    if (e.syscall && e.code !== 'ENOENT') throw e;
    return null;
  }
}
function keepRequest(dir, id) {
  makeFolder(dir);
  replace(requestFile(dir), id);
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

async function defaultSleep(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return;
  await new Promise((r) => setTimeout(r, n));
}

/** The wallet's stamp of an earlier payment: null when it lets a new one go, else the refusal. It is looked up once whether that payment has arrived, with --wait until it has. */
async function waitOldPending({ stamps, wait, force, resolvePending, clock, pause, waitMs, pollMs }) {
  const plan = () => planHirePayment({ pending: stamps.load(), now: clock(), force });
  const deadline = clock() + waitMs;
  if (typeof resolvePending === 'function' && !plan().ok) await resolvePending(stamps.load());
  while (wait && typeof resolvePending === 'function' && !plan().ok && clock() < deadline) {
    await pause(pollMs);
    await resolvePending(stamps.load());
  }
  const p = plan();
  return p.ok ? null : p;
}

const sats = (n) => Math.round(Number(n) * 1e8);

/** An extension that is over and was not bought. A 'closed' one keeps the ids of its payment, which died. */
const OVER = new Set(['rejected', 'expired', 'closed']);
/**
 * Which part of an extension's payment Junction41 has: 'all', 'seller', 'fee' or null. It stays 'approved' until that
 * payment has its blocks, and is 'unpaid' while a payment that was settled has lost them.
 */
function paidPart(e, feeDue) {
  if (e.status === 'paid' || e.status === 'unpaid') return 'all';
  if (e.status !== 'approved') return null;
  if (e.agentTxid) return e.feeTxid || !feeDue ? 'all' : 'seller';
  return e.feeTxid ? 'fee' : null;
}
const FEE_PAID = feeAlreadyPaid('extension');
const overText = (e) => `The extension is ${e.status}: it cannot be paid. Nothing was paid.`;

/** The buyer's own request of this amount that is still to be paid, if there is one. */
const unpaidRequest = (list, job, amount) => list.find((e) => e && (e.status === 'pending' || e.status === 'approved')
  && (e.kind || 'extension') === 'extension' && e.requester === job.buyerVerusId && Number(e.amount) === amount && !e.agentTxid && !e.feeTxid);

/**
 * Request an extension and pay it. Each extension has one payment note in `notesDir` (this job's own folder), so a
 * payment that was cut off is finished by the next run, which then asks for no second extension. Nothing is paid before
 * the seller approved: Junction41 takes no report of it. `stamps` is the wallet's stamp { load, save, clear, lockPath }.
 * What is paid is the amount asked for here, whatever an answer says. `extensionId`: pays this one, which the seller asked for.
 * `isMine(id)`: is that the extension of this very request? Then no other one is paid or reported in its place. Call the result's `told()`
 * once it has been printed: until then the next run gives the same result instead of buying again. `payeeFor(job)` is payeeOf (seller-address.js).
 * `tellOf(seller)` says what Junction41 notes about them (warning-mark.js), before the question, and `beforeAsked(job)` who can read the reason.
 */
async function runBuyerExtend({
  client, agent, keys, jobId, amount, reason, buyerAgentId, extensionId = null, isMine = extensionId ? (id) => id === extensionId : null,
  pay = true, wait = false, force = false, yes = false, autonomous = false, payAgain = false, mayPayTwice = false, txid: foundTxid,
  payeeFor, tellOf = null, beforeAsked = null, node, say = null, notesDir, stamps, resolvePending, waitUnlink, confirm, sendMultiPayment,
  now = Date.now, sleep = defaultSleep, waitMs = DEFAULT_WAIT_MS, pollMs = DEFAULT_POLL_MS,
  gateExternalSend = require('./spend-policy').gateExternalSend, recordSendOutcome,
} = {}) {
  // A transaction that the owner names is of the extension that has a payment open: its amount is known.
  const amt = amount === undefined && foundTxid && !payAgain ? null : Number(amount);
  if (amt !== null && (!Number.isFinite(amt) || amt <= 0)) return fail('BAD_AMOUNT', '--amount must be a positive number');
  if (!client || typeof client.getJob !== 'function') return fail('EXTEND_FAILED', 'Authenticated client is required.');

  let job;
  try {
    job = await client.getJob(jobId);
  } catch (e) {
    return fail(hireCode(e, 'EXTEND_FAILED'), e.message || String(e));
  }
  if (!job || !job.id) return fail('EXTEND_NOT_OPEN', `Job ${jobId} not found.`);
  if (!buyerOwnsJob(keys, job)) return fail('PAY_NOT_BUYER', 'This identity is not the buyer on that job.', { jobId: job.id });

  const gpu = await jobIsGpuRental(job, client);
  const refuse = (code, message, ext, extra = {}) => fail(code, message, { jobId: job.id, ...(ext ? { extensionId: ext.id } : {}), ...extra });
  const result = (ext, extra) => ({
    ok: true, jobId: job.id, extensionId: ext.id, amount: Number(ext.amount), gpu, paid: false, txid: null, outputs: [], pending: false, ...extra,
  });
  const send = typeof sendMultiPayment === 'function' ? sendMultiPayment
    : (agent && typeof agent.sendMultiPayment === 'function' ? (outputs, onBuilt, more) => agent.sendMultiPayment(outputs, { onBuilt, ...more }) : null);
  if (pay && !send) return refuse('EXTEND_FAILED', 'No sendMultiPayment available to pay the extension.');
  if (pay && (typeof client.getExtensions !== 'function' || typeof client.payExtension !== 'function')) {
    return refuse('EXTEND_FAILED', 'This client cannot pay an extension.');
  }

  const partOf = (ext) => paidPart(ext, Boolean(job.payment && job.payment.platformFeeAddress));
  /** A payment begun on the website, of one part only: the other part is paid there too. null when there is none. */
  const halfPaid = (ext) => {
    const part = partOf(ext);
    if (part === 'fee') return refuse(FEE_PAID.code, FEE_PAID.message, ext);
    if (part !== 'seller') return null;
    return refuse('PAY_ALREADY_SENT', `The seller's part of extension ${ext.id} is paid (transaction ${ext.agentTxid}), but not the platform fee: pay that on the website. Nothing was sent now.`, ext, { txid: ext.agentTxid });
  };

  /** What one extension's payment needs. Throws when the job names no address to pay. */
  const partsOf = (ext, outputs) => {
    const command = `j41-dispatcher extend ${buyerAgentId} ${job.id} --amount ${Number(ext.amount)}`;
    return {
      dir: notesDir, jobId: ext.id, buyer: buyerAgentId, amount: Number(ext.amount), outputs, kind: 'extension', stamps, force,
      platformTxid: OVER.has(ext.status) ? null : ext.agentTxid || null, // one that died says nothing about ours
      askPlatform: async () => {
        const fresh = ((await client.getExtensions(job.id)) || []).find((e) => e.id === ext.id) || {};
        if (OVER.has(fresh.status)) throw new Error(`EXTEND_REJECTED: ${overText(fresh)}`);
        if (partOf(fresh) === 'fee') throw new Error(`${FEE_PAID.code}: ${FEE_PAID.message}`);
        return fresh.agentTxid || null;
      },
      seenNow: async () => paymentSeen(await client.getJob(job.id), `ext:${ext.id}`),
      hint: { what: `extension ${ext.id} of job ${job.id}`, report: command, again: `${command} --pay-again` },
      lookup: (id) => client.getTxStatus(id),
      ...(typeof client.broadcast === 'function' ? { resend: (rawhex) => client.broadcast(rawhex), node } : {}),
      report: async (id) => {
        const legs = dualPayTxids(outputs, id);
        try {
          await client.payExtension(job.id, ext.id, legs.agentTxid, legs.feeTxid);
        } catch (e) {
          // 2.38.0 also paid before the seller had said yes.
          throw ext.status === 'pending' && e && e.code === 'EXTENSION_NOT_PAYABLE' ? new Error('the seller has not approved the extension yet') : e;
        }
      },
      recordSend: (id) => {
        if (typeof recordSendOutcome === 'function') {
          recordSendOutcome({ kind: 'payment', jobId: job.id, toAddress: outputs[0] && outputs[0].address, amount: Number(ext.amount), txid: id });
        }
      },
      unsent: () => { if (autonomous) require('./spend-policy').giveBackSend({ kind: 'payment', jobId: job.id }); },
    };
  };
  const told = (ext) => () => {
    markTold(notesDir, ext.id);
    if (openRequest(notesDir) === ext.id) fs.rmSync(requestFile(notesDir), { force: true });
  };
  /** What an earlier run bought. For a command that names another amount that is no success: its own is not bought. */
  const earlier = (r) => (isMine && !isMine(r.extensionId) ? {
    ...refuse('EXTEND_EARLIER', `An earlier extension of this job, ${r.extensionId}, is paid: transaction ${r.txid}. Yours wasn't paid yet: run this command again.`, { id: r.extensionId }, { txid: r.txid, retryable: true, ...othersOf(r) }),
    told: r.told,
  } : amt === null || sats(r.amount) === sats(amt) ? r : {
    ...refuse('EXTEND_AMOUNT', `An earlier extension, ${r.extensionId} of ${r.amount} (not ${amt}), is paid: transaction ${r.txid}. Nothing new was sent. To buy one of ${amt} as well, run this command again.`,
      { id: r.extensionId }, { txid: r.txid, ...othersOf(r) }),
    told: r.told,
  });
  const paidElsewhere = (ext) => result(ext, { paid: true, resumed: true, txid: ext.agentTxid, agentTxid: ext.agentTxid, feeTxid: ext.feeTxid || null, told: told(ext) });
  const paidResult = (ext, outputs, txid, extra) => {
    const legs = dualPayTxids(outputs, txid);
    return result(ext, {
      paid: true, txid, outputs, agentTxid: legs.agentTxid, feeTxid: legs.feeTxid || null, ...extra, told: told(ext),
    });
  };
  const otherAmount = (e) => (sats(e.amount) === sats(amt) ? null
    : refuse('EXTEND_AMOUNT', `Extension ${e.id} is for ${e.amount}, not for ${amt}. Nothing was sent. To pay that one, use --amount ${e.amount}`, e));

  let list = [];
  let ext = null;
  let replaces = false;
  if (pay || extensionId) {
    try {
      list = (await client.getExtensions(job.id)) || [];
    } catch (e) {
      return refuse('EXTEND_FAILED', `The job's extensions could not be read: ${e.message || e}. Nothing was paid.`);
    }
  }
  if (pay) {
    // A payment this machine already started is finished first, whatever state the job is in by now.
    const blocked = await settleTold({ ...partsOf({}, []), hint: { what: `an extension of job ${job.id}`, report: `j41-dispatcher extend ${buyerAgentId} ${job.id}${amt === null ? '' : ` --amount ${amt}`}` } });
    if (blocked) return refuse(blocked.code, blocked.message, null, { txid: null, retryable: blocked.retryable });
    const note = openPayments(notesDir)[0];
    const started = note && (list.find((e) => e.id === note.id) || { id: note.id, amount: note.amount });
    const over = Boolean(started) && OVER.has(started.status);
    if (over && payAgain && !isTracked(note)) {
      told(started)(); // nobody takes a payment for it any more: a new one is asked for below
    } else if (note) {
      try {
        const outputs = note.outputs || extensionOutputs(job, Number(started.amount));
        const parts = partsOf(started, outputs);
        const r = foundTxid ? await adoptPayment({ ...parts, txid: foundTxid }) : await resumeJobPayment(parts);
        if (r.ok) return earlier(paidResult(started, outputs, r.txid, { resumed: true, ...othersOf(r) }));
        if (over && r.mayPayAgain && started.agentTxid === note.txid) { // it was reported, and its extension closed since
          return { ...refuse('EXTEND_REJECTED', `The payment of extension ${started.id} (transaction ${note.txid}) did not go through, and the extension is ${started.status}. Nothing was sent now. To buy a new one, run this command again.`,
            started, { txid: note.txid, status: started.status }), told: told(started) };
        }
        if (!(payAgain && r.mayPayAgain)) {
          const newOne = isTracked(note) && !r.mayPayAgain ? '' : ' To buy a new one anyway, add --pay-again.';
          return refuse(r.code, `${r.message}${over ? ` That extension is ${started.status}.${newOne}` : ''}`, started, { txid: r.txid, retryable: r.retryable });
        }
        if (over) told(started)(); // as above: its payment can never go through any more
      } catch (e) {
        return refuseThrown(refuse, e, started);
      }
      ext = over ? null : started;
      replaces = !over;
    } else {
      const asked = openRequest(notesDir);
      const mine = isMine ? list.find((e) => isMine(e.id)) : asked && list.find((e) => e.id === asked);
      const half = mine && halfPaid(mine);
      if (half) return half;
      if (mine && partOf(mine) === 'all') return earlier(paidElsewhere(mine));
      if (foundTxid) return refuse('EXTEND_FAILED', 'No extension of this job is waiting for a transaction on this machine.');
    }
  }

  const open = assertExtendOpen(job, { gpu });
  if (!open.ok) return refuse(open.code, open.message, ext, { status: job.status, gpu: open.gpu });

  // Before the request: an extension nobody can pay yet is of no use.
  if (pay && !replaces) {
    const held = await waitOldPending({ stamps, wait, force: Boolean(force), resolvePending, clock: now, pause: sleep, waitMs, pollMs });
    if (held) return refuse(held.code, held.reason, null, { retryable: true });
  }
  let payee = null;
  if (pay) {
    payee = await payeeFor(job);
    if (!payee.ok) return refuse(payee.code, payee.message, ext, { retryable: payee.retryable });
    if (payee.note && say) say(payee.note);
    job = payee.job; // with the address that is paid
  }
  await tellOf?.(payee?.who ?? job.sellerVerusId, undefined, payee?.runBy);
  if (!ext) await beforeAsked?.(job);
  if (!yes && typeof confirm === 'function') {
    const ok = await confirm({ amountText: String(ext ? Number(ext.amount) : amt), pay: Boolean(pay), payee });
    if (!ok) return { ok: true, cancelled: true };
  }
  if (payee) payee.keep();

  ext = ext || (isMine ? list.find((e) => e && isMine(e.id)) : unpaidRequest(list, job, amt));
  if (!ext && extensionId) return refuse('EXTEND_FAILED', `Junction41 has no extension ${extensionId} for this job. Nothing was paid.`);
  if (!ext) {
    if (pay && autonomous) {
      const denied = await limitsRefuse({ client, job, amount: amt, list, notesDir, gate: gateExternalSend, payee });
      if (denied) return refuse(denied.code, `${denied.message} No extension was asked for.`, null, { retryable: denied.retryable });
    }
    try {
      // A sealed one goes with its reason in the hire, and `client` does that (buyer.js: paying).
      ext = unwrapExtension(await (job.sealed ? client.requestExtension(job.id, amt, reason) : agent.requestMore(job.id, { what: 'time', amount: amt, reason })));
    } catch (e) {
      return refuse(hireCode(e, 'EXTEND_FAILED'), e.message || String(e));
    }
    if (!ext || !ext.id) return refuse('EXTEND_FAILED', 'Platform did not return an extension id.');
    ext = { ...ext, amount: ext.amount ?? amt };
  }
  if (!pay) return result(ext);
  keepRequest(notesDir, ext.id);

  const deadline = now() + (wait ? waitMs : Math.min(waitMs, APPROVAL_MS));
  for (;;) {
    const half = halfPaid(ext);
    if (half) return half;
    if (partOf(ext) === 'all') return paidElsewhere(ext);
    if (ext.status === 'approved') break;
    if (ext.status && ext.status !== 'pending') return refuse('EXTEND_REJECTED', overText(ext), ext, { status: ext.status }); // an answer without a status is one that is still pending
    try {
      const fresh = ((await client.getExtensions(job.id)) || []).find((e) => e.id === ext.id);
      if (fresh) ext = { ...ext, ...fresh, amount: fresh.amount ?? ext.amount };
    } catch { /* asked again below, until the time is up */ }
    if (ext.status && ext.status !== 'pending') continue;
    if (now() >= deadline) {
      return refuse('EXTEND_NOT_APPROVED', 'The seller has not approved the extension yet. Nothing was paid. Run the same command again later: '
        + 'it pays this request and asks for no second one.', ext, { retryable: true });
    }
    await sleep(pollMs);
  }
  const wrong = otherAmount(ext);
  if (wrong) return wrong;

  let gone = null; // the transaction of a payment that went out
  try {
    const outputs = extensionOutputs(job, amt);
    let by = 'typed';
    if (autonomous) {
      const denied = await spendDenied({ client, job, payee, ext, outputs, list, gate: gateExternalSend, attemptsOn: (e) => attemptsOf(notesDir, e.id) });
      if (denied) return refuse(denied.code, `${sentence(denied.message)} Extension ${ext.id} is approved, but not paid. The same command later pays it, and asks for no second one.`, ext, { retryable: denied.retryable });
      by = 'gate';
    }
    const takeBack = permitFor(agent, { by, purpose: 'hire', outputs });
    const sent = await payJobOnce({ ...partsOf(ext, outputs), again: replaces, mayPayTwice, send: (onBuilt, more) => send(outputs, onBuilt, more) }).finally(takeBack);
    if (!sent.ok) return refuse(sent.code, sent.message, ext, { txid: sent.txid, retryable: sent.retryable, ...(sent.recorded === undefined ? {} : { recorded: sent.recorded }) });
    gone = sent.txid;
    const done = paidResult(ext, outputs, sent.txid, sent.resumed ? { resumed: true } : {});
    if (wait && typeof waitUnlink === 'function') {
      const waited = await waitUnlink({ intervalMs: pollMs, timeoutMs: waitMs });
      done.pending = !waited || !waited.cleared;
    }
    return done;
  } catch (e) {
    if (isOwnFault(e)) return refuse('EXTEND_FAILED', `${gone ? `The payment went out (transaction ${gone}), so don't pay again.` : 'Nothing was sent.'} ${saidOf(e)}`, ext, gone ? { txid: gone } : {});
    return refuseThrown(refuse, e, ext);
  }
}

function refuseThrown(refuse, e, ext) {
  const text = saidOf(e);
  const m = /^([A-Z][A-Z0-9_]+):\s*([\s\S]*)$/.exec(text);
  return refuse(m ? m[1] : 'EXTEND_FAILED', m ? m[2] : text, ext);
}

const sentence = (text) => String(text).replace(/\.?$/, '.');

/**
 * What the spend gate says to an extension of this amount that nobody confirms, before anybody is asked for it or told yes: what it refuses
 * would stand there approved and unpaid. It is asked again before the money goes. null = go ahead.
 */
async function limitsRefuse({ client, job, amount, list, notesDir, gate, payee = null }) {
  const denied = await spendDenied({ client, job, payee, ext: { id: null, amount }, outputs: extensionOutputs(job, amount), list, gate, attemptsOn: (e) => (e.id ? attemptsOf(notesDir, e.id) : 0), isOnlyAsked: true });
  return denied && { ...denied, message: sentence(denied.message) };
}

/** The spend gate, for a run nobody confirms. null = go ahead. `isOnlyAsked`: nothing is paid now. `payee`: payeeOf's answer; the owner of a seller that somebody runs is the only one then. */
async function spendDenied({ client, job, payee = null, ext, outputs, list, gate, attemptsOn, isOnlyAsked = false }) {
  const sellerId = job.sellerVerusId || job.seller;
  let payInfo = null;
  if (!payee?.isOwner && typeof client.getAgentPaymentAddress === 'function') {
    try {
      payInfo = await client.getAgentPaymentAddress(sellerId);
    } catch (e) {
      return { code: 'RECIPIENT_UNRESOLVED', message: `Cannot resolve seller address: ${e.message}` };
    }
  }
  const expected = payee?.isOwner ? [payee.address] : await loadSellerRecipientSet(client, sellerId, [sellerId, payInfo && payInfo.address, payInfo && payInfo.iAddress]);
  if (!expected.length) return { code: 'RECIPIENT_UNRESOLVED', message: 'No on-chain address for the seller.' };
  const amount = Number(ext.amount);
  // The ledger counts every payment of the job: the hire and settled extensions (in job.amount), those still on their way,
  // and what this machine sent for this one, or for one that is over: that may have gone out too.
  const underway = list.filter((e) => e.id !== ext.id && e.status === 'approved' && e.agentTxid).reduce((n, e) => n + Number(e.amount), 0);
  const sentBefore = list.filter((e) => e.id !== ext.id && OVER.has(e.status)).reduce((n, e) => n + Number(e.amount) * attemptsOn(e), 0);
  const g = gate({
    jobId: job.id, toAddress: outputs[0] && outputs[0].address, amount, jobPrice: (Number(job.amount) || 0) + underway + sentBefore + amount * (1 + attemptsOn(ext)),
    kind: 'payment', expectedRecipients: expected, ...(isOnlyAsked ? { isOnlyAsked } : {}),
  });
  return g.allowed ? null : { code: 'SPEND_DENIED', message: g.reason, retryable: Boolean(g.retryable) };
}

module.exports = {
  isGpuRentalJob,
  jobIsGpuRental,
  assertExtendOpen,
  runBuyerExtend,
  limitsRefuse,
  LABOUR_OPEN,
  GPU_OPEN,
};
