'use strict';
/**
 * Hires the accept price gate is holding, and the one re-read that may release them. And those that aren't what their buyer
 * signed (hire-signature.js, codes HIRE_…): held in the same place, so that the operator sees them in the same place.
 *
 * Holding is the fail-closed choice, but a buyer can pay before the seller accepts, and
 * there is no escrow: the money is already at the seller's address while the job sits in
 * `requested`. So a hold must be visible (an event, a health item, a repeated warning while
 * the job is paid), and it must not rest on a listing snapshot taken at boot.
 */

const { acceptPriceGate } = require('./listing-price');
const { untrusted } = require('./untrusted.js');
const { isPaymentHold, isTaken, wordsOf } = require('./work-payment-check');
const { strandedKey, hireLegId } = require('./stranded-refunds.js');
const { isSealedSale } = require('./job-payment.js');
const { NOT_REDONE, adviceFor, isClosedWith } = require('./send-back');
const { refundKeyState, readRefundLedger: readDefaultRefundLedger, PENDING_REFUNDS_PATH, REFUNDED_JOBS_PATH } = require('./refund-ledger.js');

/** Gate results a fresh read of the listing could change. NO_LISTING and BAD_AMOUNT cannot. */
const REFRESHABLE = new Set(['LISTING_UNKNOWN', 'LISTING_PRICE', 'LISTING_CURRENCY', 'COMPUTE_PRICE', 'MODEL_PRICE_UNSET']);
/** One platform read per held job per minute: the poll revisits a held job every cycle. */
const REFRESH_MIN_MS = 60 * 1000;
/** A paid held job is the seller holding a buyer's money. Say so again this often. */
const PAID_REWARN_MS = 5 * 60 * 1000;
const HELD_MAX = 500;
/** A held job no poll has listed for this many cycles is looked up by id (the list is the newest 20). */
const UNSEEN_POLLS_BEFORE_LOOKUP = 3;
/** Statuses after which nothing more will happen to the job. */
const TERMINAL = new Set(['delivered', 'completed', 'cancelled', 'resolved', 'resolved_rejected']);
/** Terminal statuses where the seller did no work, so a payment received is owed back. */
const NO_WORK_TERMINAL = new Set(['cancelled']);

function sameParty(a, b) {
  const x = String(a || '').trim().toLowerCase();
  const y = String(b || '').trim().toLowerCase();
  return x !== '' && x === y;
}

/** The listing row belongs to this agent: its seller id is the agent's i-address or name. */
function listingBelongsTo(row, agentInfo) {
  if (!row || !agentInfo) return false;
  const owners = [row.verusId, row.verus_id, row.agentVerusId].filter(Boolean);
  if (!owners.length) return false; // unidentifiable owner: never trust the row
  return owners.some((o) => sameParty(o, agentInfo.iAddress) || sameParty(o, agentInfo.identity));
}

/** Put one platform listing row into the agent's snapshot, keeping dispatcher-stamped fields. */
function upsertListing(state, agentInfo, row) {
  if (!state || !state.capabilities || typeof state.capabilities.get !== 'function') return [row];
  let cap = state.capabilities.get(agentInfo.id);
  if (!cap || typeof cap !== 'object') {
    cap = { workspace: false, services: [], profile: null };
    state.capabilities.set(agentInfo.id, cap);
  }
  if (!Array.isArray(cap.services)) cap.services = [];
  const at = cap.services.findIndex((s) => s && (s.id === row.id || s.serviceId === row.id));
  if (at >= 0) Object.assign(cap.services[at], row);
  else cap.services.push(row);
  return cap.services;
}

/**
 * The gate said no. Before holding, read that ONE listing from the platform, check it is
 * this agent's, put it in the snapshot, and run the gate once more.
 *
 * Never loosens the rule: the same gate decides, on fresher data. A read that fails, a row
 * that is not this agent's, or a row for another id leaves the first answer standing.
 */
async function recheckGateWithListing({ gate, job, client, agentInfo, state, now = Date.now() } = {}) {
  if (!gate || gate.ok) return gate;
  if (!REFRESHABLE.has(gate.code)) return gate;
  const serviceId = job && (job.serviceId || job.service_id);
  if (!serviceId || !client || typeof client.getService !== 'function' || !agentInfo) return gate;

  let remember = (result) => result;
  if (state) {
    if (!state._listingRefreshAt) state._listingRefreshAt = new Map();
    const key = `${agentInfo.id}\u0000${job.id}`;
    const last = state._listingRefreshAt.get(key);
    if (last && now - last.at < REFRESH_MIN_MS) {
      // Inside the minute: the answer is the LAST re-read's, not the snapshot's. Returning
      // the snapshot's made the reason flip (LISTING_NOT_OURS, LISTING_UNKNOWN, ...) and
      // each flip was a new job.held. A stored pass is never replayed: only a refusal is.
      if (last.result && last.result.ok === false) return last.result;
      return { ...gate, reread: 'recent' };
    }
    remember = (result) => {
      state._listingRefreshAt.set(key, { at: now, result });
      if (state._listingRefreshAt.size > HELD_MAX * 2) {
        state._listingRefreshAt.delete(state._listingRefreshAt.keys().next().value);
      }
      return result;
    };
    remember(null);
  }

  let row;
  try {
    const res = await client.getService(serviceId);
    row = res && res.id ? res : (res && res.data);
  } catch (e) {
    return remember({ ...gate, reread: 'failed', rereadError: e && e.message });
  }
  if (!row || typeof row !== 'object' || row.id !== serviceId) return remember({ ...gate, reread: 'missing' });
  if (!listingBelongsTo(row, agentInfo)) {
    return remember({
      ok: false,
      code: 'LISTING_NOT_OURS',
      message: `listing ${serviceId} is not one of ${agentInfo.id}'s listings on J41`,
      reread: 'foreign',
    });
  }
  const services = upsertListing(state, agentInfo, row);
  const second = acceptPriceGate({ job, services });
  return remember({ ...second, reread: 'done' });
}

/** What the operator is told, per code. The gate's own messages are written for the buyer. */
function holdReason(gate, job) {
  const serviceId = job && (job.serviceId || job.service_id);
  switch (gate && gate.code) {
    case 'NO_LISTING':
      return 'the hire names no listing, so there is no price to check';
    case 'LISTING_UNKNOWN':
      if (gate.reread === 'failed') return `listing ${serviceId} is not in this agent's loaded listings and J41 could not be read (${untrusted(gate.rereadError || 'no answer', 120)}); it is read again on the next poll`;
      if (gate.reread === 'missing') return `listing ${serviceId} is not in this agent's loaded listings and J41 does not return it`;
      return `listing ${serviceId} is not in this agent's loaded listings; it is read from J41 again on the next poll`;
    case 'LISTING_NOT_OURS':
      return gate.message;
    case 'LISTING_PRICE':
      return `the hire pays ${job && job.amount} and the listing asks more`;
    case 'COMPUTE_PRICE':
      return `the hire pays ${job && job.amount} and a GPU period is exactly its listed price`;
    case 'MODEL_PRICE_UNSET':
      return 'the listing has no session price set';
    case 'CANCELLED_UNCONFIRMED':
      return `the job is ${(job && job.status) || 'cancelled'} and J41 has a payment for it that is not confirmed on chain yet; nothing is owed until it is`;
    case 'CANCELLED_NOT_OWED':
      return `the job is ${(job && job.status) || 'cancelled'} and J41 lists nothing owed for it`;
    case 'CANCELLED_PAID':
      return `the job is ${(job && job.status) || 'cancelled'} and the buyer had already paid; the payment is at this agent's address and is owed back`;
    case 'RENTAL_PRICE':
      return 'the listed period price could not be read from J41, and a rental period is never priced from the job amount; it is read again on the next poll';
    case 'BAD_AMOUNT':
      return `the hire amount (${job && job.amount}) is not a positive number`;
    default:
      return (gate && gate.message) || 'the price gate refused it';
  }
}

/**
 * Record that a hire is held. Emits `job.held` the first time and whenever the code or the
 * paid flag changes. Warns the first time, and again every PAID_REWARN_MS while it is paid.
 */
function noteHeldHire(state, { jobId, agentId, gate, job, paid, stage = 'accept', now = Date.now(), log = console, refundLedger } = {}) {
  if (!state || !jobId) return null;
  if (!state.heldHires) state.heldHires = new Map();
  const code = (gate && gate.code) || 'HELD';
  const reason = holdReason(gate, job);
  const isPaid = paid === true;
  const short = String(jobId).slice(0, 8);
  let entry = state.heldHires.get(jobId);
  const first = !entry;
  // Where the hire's refund leg stands in the approval queue decides what the operator is told.
  const ledger = typeof refundLedger === 'function' ? refundLedger() : refundLedger;
  let refundKey = (gate && gate.refundKey) || null;
  let legState = refundKey ? refundKeyState(ledger, refundKey) : null;
  if (!refundKey && stage === 'refund') {
    // J41 shows no leg now (it vanished, or this J41 is older than hire legs). The queue
    // may still hold one from before: filed, approved, even SENT. Then the hand-refund
    // advice would pay the buyer a second time, so the queue's state speaks instead.
    // Only "not filed" leaves the hand wording. A queue that could not be read says
    // nothing either way, so it gets no money advice at all (legState 'unknown', below).
    const hireKey = strandedKey(hireLegId(jobId));
    const queued = refundKeyState(ledger, hireKey);
    if (queued === 'unknown') {
      legState = 'unknown';
    } else if (queued !== 'unfiled') {
      refundKey = hireKey;
      legState = queued;
    }
  }
  // The raw status of an entry this dispatcher does not recognise, for the wording only.
  const queueStatus = legState === 'unrecognised' && ledger && ledger.entries && ledger.entries[refundKey]
    ? String(ledger.entries[refundKey].status) : null;
  const changed = !first && (entry.code !== code || entry.paid !== isPaid || (entry.legState || null) !== legState);
  if (first) {
    entry = { jobId, agentId: agentId || null, heldSince: now, lastWarnAt: 0, warnings: 0 };
    state.heldHires.set(jobId, entry);
    if (state.heldHires.size > HELD_MAX) {
      // Hard bound. Drop the oldest UNPAID entry first. If every entry is paid, the oldest
      // paid one goes, and that is said out loud: it is a buyer's money leaving this list.
      let victim = null;
      for (const [k, v] of state.heldHires) {
        if (k !== jobId && !v.paid) { victim = k; break; }
      }
      if (victim === null) {
        for (const [k] of state.heldHires) { if (k !== jobId) { victim = k; break; } }
        if (victim !== null) {
          const v = state.heldHires.get(victim);
          log.error(`[PRICE] held list is full (${HELD_MAX}); dropping the oldest PAID entry: job ${victim} for ${v.agentId} (${v.code}). It is still unresolved.`);
        }
      }
      if (victim !== null) state.heldHires.delete(victim);
    }
  }
  Object.assign(entry, {
    stage,
    code,
    reason,
    paid: isPaid,
    amount: job && job.amount != null ? job.amount : null,
    currency: (job && job.currency) || null,
    serviceId: (job && (job.serviceId || job.service_id)) || null,
    buyerVerusId: (job && job.buyerVerusId) || null,
    lastSeenAt: now,
    unseenPolls: 0,
    // Set only when J41 holds a `hire:` refund leg for this job: the refund then goes
    // through the approval queue under this key, never by hand.
    refundKey,
    legState,
    isData: Boolean(gate && gate.isData),
    part: (gate && gate.part) || null, // only what was paid on top of the hire is held: a rework, or extra time
    until: gate?.until ? new Date(gate.until).toISOString() : null, // it is declined then, if the owner says nothing (not-invited.js)
    choice: gate?.choice ?? null,
    sentBack: gate?.sentBack ?? null, // the work that its buyer sent back, and the round that this is (send-back.js)
    round: gate?.round ?? null,
    isClosed: gate?.isClosed === true,
    isRefused: gate?.isRefused === true, // Junction41 said no to the yes: it is over once that is taken, and not as another check is passed
  });

  if (first || changed) {
    if (typeof state.emitEvent === 'function') {
      state.emitEvent('job.held', { jobId, agentId: entry.agentId, stage, code, reason, paid: isPaid, serviceId: entry.serviceId, amount: entry.amount });
    }
  }
  const dueAgain = isPaid && !isTaken(entry) && now - entry.lastWarnAt >= PAID_REWARN_MS;
  if (first || changed || dueAgain) {
    entry.lastWarnAt = now;
    entry.warnings += 1;
    if (stage === 'refund' && entry.refundKey) {
      // J41 has filed the refund as a stranded leg. A hand refund here would leave that leg
      // owed, and approving it later would pay the buyer twice. So: no hand refund, no
      // held-dismiss. The item ends by itself once J41 records the refund.
      const head = `job ${short} for ${entry.agentId} was never accepted here and is now ${(job && job.status) || 'cancelled'}, ` +
        `and the buyer had paid ${entry.amount ?? '?'}${entry.currency ? ' ' + entry.currency : ''} to this agent's address. `;
      if (legState === 'sent') {
        log.warn(`[PRICE] REFUND SENT: ${head}${legAdvice(entry.refundKey, legState, queueStatus)}`);
      } else {
        log.error(`[PRICE] REFUND OWED: ${head}${legAdvice(entry.refundKey, legState, queueStatus)}`);
      }
    } else if (stage === 'refund' && legState === 'unknown') {
      // Fail closed on money advice: with the queue unreadable, a refund for this hire may
      // already be filed, approved or sent from it.
      log.error(`[PRICE] REFUND OWED: job ${short} for ${entry.agentId} was never accepted here and is now ${(job && job.status) || 'cancelled'}, ` +
        `but the buyer had paid ${entry.amount ?? '?'}${entry.currency ? ' ' + entry.currency : ''} to this agent's address. ` +
        'The refund approval queue could not be read, so it is not known whether this refund is already filed, approved or sent. ' +
        `Do NOT refund by hand until it can be read: repair ${PENDING_REFUNDS_PATH} and ${REFUNDED_JOBS_PATH}. This message changes on the next poll after that.`);
    } else if (stage === 'refund') {
      log.error(`[PRICE] REFUND OWED: job ${short} for ${entry.agentId} was never accepted here and is now ${(job && job.status) || 'cancelled'}, ` +
        `but the buyer had paid ${entry.amount ?? '?'}${entry.currency ? ' ' + entry.currency : ''} to this agent's address. ` +
        `Refund the buyer${entry.buyerVerusId ? ` (${untrusted(entry.buyerVerusId, 80)})` : ''}, then clear this item with: ctl held-dismiss --job ${jobId}`);
    } else if (code === NOT_REDONE) {
      log.error(`[Sent back] job ${short} for ${entry.agentId}. ${adviceFor(entry).text}`);
    } else if (entry.choice) {
      log.warn(`[INVITE] job ${short} for ${entry.agentId} waits. ${entry.choice.text} Yes: ${entry.choice.yes}`);
    } else if (isSignatureHold(entry) || entry.isRefused) {
      const sum = untrusted(`${entry.amount ?? '?'}${entry.currency ? ' ' + entry.currency : ''}`, 60);
      if (isPaymentHold(entry)) {
        log.error(`[HIRE] job ${short} for ${entry.agentId}: ${entry.part ? `${wordsOf(entry.part)} hasn't begun` : 'nothing is started for it'} (${sum}). ${reason}. ${entry.isData ? '' : `To begin ${isTaken(entry) ? 'it' : 'without the payment'}: j41-dispatcher ctl held-start --job ${jobId}   `}` +
          (isTaken(entry) ? '' : `To give the money back: j41-dispatcher ctl held-refund --job ${jobId}`));
      } else if (stage === 'start') {
        log.error(`[HIRE] job ${short} for ${entry.agentId} is paid, and nothing is started for it: ${reason}. If this lasts, the buyer can dispute the job, ` +
          `and you can give the ${sum} back: j41-dispatcher respond-dispute ${jobId} --agent ${entry.agentId} --action refund --refund-percent 100 --message "..."`);
      } else if (isPaid) {
        log.error(`[HIRE] job ${short} for ${entry.agentId} isn't accepted: ${reason}. The buyer has already paid ${sum}: ` +
          `if you don't want to do it: j41-dispatcher decline ${entry.agentId} ${jobId}. Then \`j41-dispatcher refunds list\` shows what is to be returned.`);
      } else {
        log.warn(`[HIRE] job ${short} for ${entry.agentId} isn't accepted: ${reason}. The buyer isn't asked to pay.`);
      }
    } else if (stage === 'start') {
      log.error(`[PRICE] HELD AND PAID: job ${short} for ${entry.agentId} is accepted and paid but NOT STARTED (${code}: ${reason}).`);
    } else if (isSealedSale(job)) {
      // It is looked at again with every poll. If that changes nothing, Junction41 ends it 24 hours after it came.
      log.warn(`[PRICE] the order ${short} for a dataset of ${entry.agentId} waits (${code}): ${reason}. It can't be accepted by hand: once the listing is right, ` +
        `the dispatcher answers it by itself. If it isn't, the order ends after a day. ${isPaid
          ? `The buyer has already paid ${entry.amount ?? '?'}${entry.currency ? ' ' + entry.currency : ''}: if the order ends, \`j41-dispatcher refunds list\` shows what is to be returned.`
          : 'The buyer isn\'t asked to pay before it is answered.'}`);
    } else if (isPaid) {
      log.error(`[PRICE] HELD AND PAID: job ${short} for ${entry.agentId} is not accepted (${code}: ${reason}), ` +
        `and the buyer has already paid ${entry.amount ?? '?'}${entry.currency ? ' ' + entry.currency : ''}. ` +
        `The money is at this agent's address. Accept it with: accept-job ${entry.agentId} ${jobId} — or decline it with: decline ${entry.agentId} ${jobId} — then \`refunds list\` shows what is to be returned.`);
    } else {
      log.warn(`[PRICE] not accepting ${short} for ${entry.agentId} (${code}): ${reason}. ` +
        `To accept it by hand: accept-job ${entry.agentId} ${jobId}`);
    }
  }
  return entry;
}

/**
 * What to do about a hire's refund leg, by where it stands in the approval queue. Never a
 * plain hand refund: J41 holds the leg, and a hand refund it does not hear about leaves the
 * leg owed. Where this dispatcher cannot send it, the hand refund comes with its report.
 */
function legAdvice(key, legState, queueStatus) {
  const report = `j41-dispatcher refunds report ${key} <txid>`;
  const ends = 'This item clears once J41 records the refund.';
  switch (legState) {
    case 'sent':
      return `The refund has been sent and is waiting for J41 to record it (${key}). Nothing to do: do not approve or pay it again. ${ends}`;
    case 'approved':
      return `Do NOT pay it back by hand. Its refund is approved and has not gone out yet, or waits for a block (${key}); see \`j41-dispatcher refunds list\`. ${ends}`;
    case 'needs_review':
      return `Its refund is filed as needs_review (${key}): this dispatcher cannot send it, and \`refunds approve\` refuses it. ` +
        `It is a support case: see the reason in \`j41-dispatcher refunds list\`. Once the buyer has been refunded by hand, record it with: ${report}. ${ends}`;
    case 'rejected':
      return `Its refund was rejected in the approval queue (${key}), and J41 still lists it as owed. ` +
        `If the buyer was refunded by hand, record it with: ${report}. ${ends}`;
    case 'unrecognised':
      // The files are fine; the entry is in a state this version does not know. Neither
      // approving nor paying by hand is safe advice, so neither is given.
      return `Do NOT pay it back by hand. Its refund is in the approval queue (${key}) with a status this dispatcher does not recognise` +
        `${queueStatus ? ` (${untrusted(queueStatus, 40)})` : ''}, so it may already be on its way. See \`j41-dispatcher refunds list\`. ` +
        `If the buyer was refunded by hand, record it with: ${report}. ${ends}`;
    case 'unfiled':
      return `Do NOT pay it back by hand. Its refund is being filed for approval (within a few minutes); then approve it with: j41-dispatcher refunds approve ${key}. ${ends}`;
    default:
      return `Do NOT pay it back by hand. Approve it with: j41-dispatcher refunds approve ${key} (see \`j41-dispatcher refunds list\`). ${ends}`;
  }
}

function clearHeldHire(state, jobId) {
  if (!state || !jobId) return false;
  if (state._listingRefreshAt) {
    for (const k of state._listingRefreshAt.keys()) {
      if (k.endsWith(`\u0000${jobId}`)) state._listingRefreshAt.delete(k);
    }
  }
  return !!(state.heldHires && state.heldHires.delete(jobId));
}

/** Held because of what the buyer signed, because it isn't sealed, or because the owner hasn't picked the buyer, not because of the price. */
const isSignatureHold = (entry) => /^(HIRE_|SOVGUARD_|SEALED_ONLY$)/.test(entry?.code ?? '');

/** The price is right. What the buyer signed is another question: its hold stays, so that it is said once and not with every poll. */
const clearPriceHold = (state, jobId) => {
  const entry = state?.heldHires?.get(jobId);
  return !isSignatureHold(entry) && !entry?.isRefused && clearHeldHire(state, jobId);
};
const clearSignatureHold = (state, jobId) => {
  const entry = state?.heldHires?.get(jobId);
  return isSignatureHold(entry) && !entry.part && !entry.isRefused && clearHeldHire(state, jobId); // what is paid on top has a payment of its own
};

/** `payment.sellerRefund` of a job: an object (J41 holds a `hire:` leg), null (nothing owed), or undefined (older J41). */
function sellerRefundOf(job) {
  const pay = job && job.payment;
  if (!pay || typeof pay !== 'object' || !('sellerRefund' in pay) || pay.sellerRefund === undefined) return undefined;
  const sr = pay.sellerRefund;
  return sr && typeof sr === 'object' ? sr : null;
}

function jobShowsRefund(job) {
  const pay = job && job.payment;
  if (!pay) return false;
  const sr = sellerRefundOf(job);
  if (sr && sr.status === 'refunded') return true;
  const s = String(pay.status || '').toLowerCase();
  return !!(pay.refunded === true || s === 'refunded' || pay.refundTxid || pay.refund_txid);
}

/**
 * A cancelled job the seller did no work on: is the buyer's payment owed back?
 *
 * J41 answers this with `payment.sellerRefund` (never print its `message`: that is the
 * buyer's wording).
 *   - refunded                         → 'none'
 *   - owed, paymentConfirmed true      → 'owed-leg': through `refunds approve stranded:hire:<jobId>`
 *   - owed, payment not confirmed      → 'unconfirmed': nothing is raised for money that may
 *                                         never have arrived; the entry is kept quietly
 *   - null and no payment txid         → 'none'
 *   - null WITH a payment txid         → 'owed-hand' ONLY when this entry earlier saw a confirmed
 *                                         leg (the leg vanished: a rolled-back migration). Otherwise
 *                                         'not-owed': J41 removed the leg, or never had one. Never
 *                                         decided from `payment.verified`, which is true at 0-conf
 *                                         and stays true after a double-spend.
 *   - absent (an older J41)            → as before: 'owed-hand' when paid and not shown refunded
 */
function cancelledRefundState(entry, job) {
  const pay = (job && job.payment) || {};
  if (jobShowsRefund(job)) return 'none';
  const sr = sellerRefundOf(job);
  if (sr) return sr.paymentConfirmed === true ? 'owed-leg' : 'unconfirmed';
  if (sr === null) {
    if (!pay.txid) return 'none';
    return entry.legConfirmedSeen === true ? 'owed-hand' : 'not-owed';
  }
  // An older J41, with no `sellerRefund` at all: as before.
  return entry.paid === true || pay.verified === true ? 'owed-hand' : 'none';
}

/**
 * Settle one held entry against the job's current status. Returns what happened.
 *
 *  - `requested`: still waiting on the gate. Kept.
 *  - cancelled, and the buyer had paid: the seller holds money for work that will never
 *    happen. Kept, as CANCELLED_PAID / stage `refund`, until the platform shows the refund
 *    or the operator dismisses it. `accept-job` is no longer the advice. See
 *    cancelledRefundState for what counts as paid.
 *  - any other terminal status, or cancelled and unpaid: cleared.
 *  - accepted / in progress: an accept-stage hold is over (accepted by hand). A start-stage
 *    hold (rental not started) is NOT cleared by that status; only the start clears it.
 */
function settleHeldAgainstJob(state, entry, job, { now = Date.now(), log = console, refundLedger = readDefaultRefundLedger } = {}) {
  if (!entry || !job) return 'kept';
  const status = job.status;
  if (status === 'requested') return 'kept';
  if (entry.part) {
    // The hire itself goes on. A rework that isn't one any more, or a hire that is over, has nothing left to begin.
    if (entry.part.what === 'rework' ? status === 'rework' : status === 'delivered' || !TERMINAL.has(status)) return 'kept';
    clearHeldHire(state, entry.jobId);
    return 'cleared';
  }
  if (entry.code === NOT_REDONE) {
    // Junction41's clock may close the hire as delivered: the work that lies there is still the one that came back.
    entry.isClosed = isClosedWith(job, entry.sentBack);
    if (entry.isClosed || status === 'in_progress' || status === 'paused') return 'kept';
    clearHeldHire(state, entry.jobId);
    return 'cleared';
  }
  if (TERMINAL.has(status)) {
    const owed = NO_WORK_TERMINAL.has(status) ? cancelledRefundState(entry, job) : 'none';
    if (owed === 'owed-leg' || owed === 'owed-hand') {
      if (owed === 'owed-leg') entry.legConfirmedSeen = true;
      noteHeldHire(state, {
        jobId: entry.jobId, agentId: entry.agentId, paid: true, stage: 'refund', now, log, refundLedger,
        gate: { ok: false, code: 'CANCELLED_PAID', refundKey: owed === 'owed-leg' ? strandedKey(hireLegId(entry.jobId)) : null },
        job: { status, amount: entry.amount, currency: entry.currency, serviceId: entry.serviceId, buyerVerusId: entry.buyerVerusId },
      });
      return 'refund-owed';
    }
    if (owed === 'unconfirmed') {
      // Not an operator item and no warning: there may be no money. It stays listed, with
      // its own code, so the day J41 confirms the payment it turns into REFUND OWED.
      if (entry.code !== 'CANCELLED_UNCONFIRMED') {
        Object.assign(entry, {
          stage: 'refund-unconfirmed', code: 'CANCELLED_UNCONFIRMED', paid: false, refundKey: null, until: null, choice: null,
          reason: holdReason({ code: 'CANCELLED_UNCONFIRMED' }, { status }),
        });
        if (state && typeof state.emitEvent === 'function') {
          state.emitEvent('job.held', { jobId: entry.jobId, agentId: entry.agentId, stage: entry.stage, code: entry.code, reason: entry.reason, paid: false, serviceId: entry.serviceId, amount: entry.amount });
        }
      }
      return 'awaiting-confirmation';
    }
    if (owed === 'not-owed') {
      // Said once, then the entry goes: a recorded payment txid with no refund leg on J41.
      const reason = holdReason({ code: 'CANCELLED_NOT_OWED' }, { status });
      log.warn(`[PRICE] job ${String(entry.jobId).slice(0, 8)} for ${entry.agentId} is ${status}, and J41 lists nothing owed for it ` +
        '(a payment transaction was recorded for the job, and J41 holds no refund for it). Do NOT refund it by hand on this notice: ' +
        'check on chain that the payment arrived and stayed before any refund. It is no longer held.');
      if (state && typeof state.emitEvent === 'function') {
        state.emitEvent('job.held', { jobId: entry.jobId, agentId: entry.agentId, stage: 'cleared', code: 'CANCELLED_NOT_OWED', reason, paid: false, serviceId: entry.serviceId, amount: entry.amount });
      }
      clearHeldHire(state, entry.jobId);
      return 'not-owed';
    }
    clearHeldHire(state, entry.jobId);
    return 'cleared';
  }
  if (entry.stage === 'accept' || !entry.stage) {
    clearHeldHire(state, entry.jobId);
    return 'cleared';
  }
  return 'kept';
}

/**
 * Once per agent per poll: bring that agent's held entries up to date.
 *
 * `listed` is every job row the poll fetched, terminal ones included — the accept loop only
 * walks requested/accepted/in_progress, so a cancelled job never reaches it. A held job the
 * list no longer carries (it is the newest 20 rows) is looked up by id after
 * UNSEEN_POLLS_BEFORE_LOOKUP polls. A lookup that fails keeps the entry: never drop a
 * possibly-paid hold on a guess.
 */
async function reconcileHeldHires({ state, agentId, listed, getJob, now = Date.now(), log = console, readRefundLedger } = {}) {
  const map = state && state.heldHires;
  if (!map || !map.size) return { checked: 0 };
  const byId = new Map();
  for (const j of Array.isArray(listed) ? listed : []) if (j && j.id) byId.set(j.id, j);
  // Both ledger files are read at most ONCE per call, and only if an entry needs them: every
  // refund-stage entry of this agent is settled against the same reading.
  let ledgerRead = false;
  let ledgerValue;
  const ledgerOnce = () => {
    if (!ledgerRead) {
      ledgerValue = (typeof readRefundLedger === 'function' ? readRefundLedger : readDefaultRefundLedger)();
      ledgerRead = true;
    }
    return ledgerValue;
  };
  let checked = 0;
  for (const entry of [...map.values()]) {
    if (entry.agentId !== agentId) continue;
    checked += 1;
    let job = byId.get(entry.jobId) || null;
    if (job) {
      entry.unseenPolls = 0;
      entry.lastSeenAt = now;
    } else {
      entry.unseenPolls = (entry.unseenPolls || 0) + 1;
      if (entry.unseenPolls < UNSEEN_POLLS_BEFORE_LOOKUP || typeof getJob !== 'function') continue;
      try {
        job = await getJob(entry.jobId);
      } catch (e) {
        continue; // unknown: keep
      }
      if (!job || typeof job !== 'object' || !job.status) continue;
      entry.unseenPolls = 0;
    }
    settleHeldAgainstJob(state, entry, job, { now, log, refundLedger: ledgerOnce });
  }
  return { checked };
}

/** The seller leaves work undone that its buyer sent back: it is off the list, and no worker begins until another delivery comes back. */
function leaveSentBack(state, { jobId, round }) {
  (state._reconcileAttempts ??= new Map()).set(jobId, { status: round, times: 0, isLeft: true });
  clearHeldHire(state, jobId);
}

/**
 * Operator dismissal (after refunding a cancelled paid hire by hand).
 *
 * Refused while the hire's refund is in the approval queue and not refunded: a hand refund,
 * a dismissal, and then `refunds approve` of that entry would pay the buyer twice.
 * `refundLedger` is `{ entries, refunded }` — the pending-refunds ledger and the set of keys
 * already paid — or null when it could not be read, which also refuses (fail closed).
 * A caller that passes nothing gets the plain dismissal (tests of the map alone).
 */
function dismissHeldHire(state, jobId, refundLedger) {
  const entry = state && state.heldHires && state.heldHires.get(jobId);
  if (!entry) return { dismissed: false, jobId };
  if (refundLedger !== undefined) {
    const key = strandedKey(hireLegId(jobId));
    if (refundLedger === null) {
      return { dismissed: false, jobId, code: 'REFUND_LEDGER_UNREADABLE', refundKey: key,
        error: `not dismissed: the refund ledger could not be read, so it is not known whether ${key} is waiting for approval. Fix the ledger file and try again.` };
    }
    const legState = refundKeyState(refundLedger, key);
    if (legState !== 'sent' && (legState !== 'unfiled' || entry.refundKey)) {
      return { dismissed: false, jobId, code: 'REFUND_PENDING', refundKey: key, legState,
        error: `not dismissed: J41 holds a refund for this hire (${key}). Paying it by hand and approving it later would pay the buyer twice. ` +
          legAdvice(key, legState, refundLedger.entries && refundLedger.entries[key] ? String(refundLedger.entries[key].status) : null) };
    }
    if (legState !== 'sent' && entry.code === 'CANCELLED_UNCONFIRMED') {
      // J41 holds the leg; it is only not listed until the payment has its confirmations.
      return { dismissed: false, jobId, code: 'REFUND_UNCONFIRMED', refundKey: key,
        error: `not dismissed: J41 holds a refund leg for this hire (${key}) whose payment is not confirmed on chain yet. Do not pay it by hand: ` +
          'once confirmed it is filed for approval, and a hand refund plus that approval would pay the buyer twice. ' +
          `The entry clears by itself when J41 drops or settles the leg. If the buyer was already refunded by hand, record it with: j41-dispatcher refunds report ${key} <txid>.` };
    }
  }
  if (entry.code === NOT_REDONE) leaveSentBack(state, entry); else clearHeldHire(state, jobId);
  const out = { dismissed: true, jobId, code: entry.code, paid: entry.paid === true, agentId: entry.agentId };
  if (refundLedger && entry.stage === 'refund') {
    // Dismissed because the refund already went out through the queue. Say so, so the
    // dismissal is not read as "now pay it by hand".
    const key = strandedKey(hireLegId(jobId));
    if (refundKeyState(refundLedger, key) === 'sent') out.note = legAdvice(key, 'sent');
  }
  return out;
}

/** What plain `ctl held-dismiss` prints for the control plane's answer: `{ level, text }` lines. */
function heldDismissLines(result) {
  const r = result || {};
  if (r.error) return [{ level: 'error', text: `❌ ${r.error}` }];
  if (!r.dismissed) return [{ level: 'log', text: `⚠️  No held hire ${r.jobId}` }];
  const lines = [{ level: 'log', text: `✅ Dismissed held hire ${r.jobId} (${r.code})` }];
  if (r.note) lines.push({ level: 'log', text: `   ${r.note}` });
  return lines;
}

/** Read model for health and status. A paid held hire is an operator item. */
function listHeldHires(state, now = Date.now()) {
  const map = state && state.heldHires;
  if (!map || typeof map.values !== 'function') return [];
  return [...map.values()].map((e) => ({
    jobId: e.jobId,
    agentId: e.agentId,
    stage: e.stage || 'accept',
    code: e.code,
    reason: e.reason,
    paid: e.paid === true,
    needsOperator: e.paid === true,
    amount: e.amount,
    currency: e.currency,
    serviceId: e.serviceId,
    buyer: e.buyerVerusId || null,
    refundKey: e.refundKey || null,
    legState: e.legState || null,
    ...(e.isData && { isData: true }),
    ...(e.part && { part: e.part }),
    ...(e.until && { until: e.until }),
    ...(e.isClosed && { isClosed: true }),
    ...(e.isRefused && { isRefused: true }),
    heldSince: new Date(e.heldSince).toISOString(),
    heldForMs: Math.max(0, now - e.heldSince),
  }));
}

module.exports = {
  recheckGateWithListing,
  listingBelongsTo,
  noteHeldHire,
  clearHeldHire,
  clearPriceHold,
  clearSignatureHold,
  listHeldHires,
  reconcileHeldHires,
  settleHeldAgainstJob,
  dismissHeldHire,
  leaveSentBack,
  heldDismissLines,
  UNSEEN_POLLS_BEFORE_LOOKUP,
  HELD_MAX,
  holdReason,
  REFRESHABLE,
  REFRESH_MIN_MS,
  PAID_REWARN_MS,
};
