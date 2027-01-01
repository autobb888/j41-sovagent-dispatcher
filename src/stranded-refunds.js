'use strict';
/**
 * Stranded payments: money a buyer paid this sovagent toward a top-up or a
 * reactivation that could no longer be finished, for a hire that ended before it
 * began (leg `hire:<jobId>`), or a second time for the same part of a hire: its price, more time, or going on after a pause
 * (leg `hire:<jobId>:again:<txid>`, one for each such payment), or for a pack on a website that
 * never began or was ended halfway (leg `order:<part>`), or a second time for one (`order:<part>:again:<txid>`, with `:<output>` where that
 * transaction pays the part more than once), or for nothing that anybody knows
 * (`unmatched:<txid>:<output>`). J41 lists what this seller
 * received and still owes back (GET /v1/me/stranded-refunds). Each one is filed
 * into the pending-refunds ledger for the owner to approve.
 *
 * Nothing in this file sends money. The only send is `refunds approve`, through
 * attemptPendingRefund, with the allowlist, the rate gate and the in-flight lock.
 *
 * One stranded leg, one refund record, ever:
 *   - the ledger key is `stranded:<legId>`, so a restart or a re-poll finds the
 *     entry (whatever its status) and files nothing;
 *   - a leg already in refunded-jobs.json is never filed again;
 *   - before filing, this dispatcher claims the leg on J41 with its own
 *     instance id. A second dispatcher for the same seller is refused the claim
 *     and files nothing.
 *
 * The amount is J41's figure for what this seller received for that leg. The
 * platform-fee part of a stranded payment is the platform's to return, and is
 * never listed here.
 */
const crypto = require('crypto');
const { ORDER_CODE } = require('@junction41/sovagent-sdk/dist/packs/index.js');
const fs = require('fs');
const path = require('path');
const { withFileLockSync } = require('./file-lock');
const { replace, ownTmp } = require('./disk-files');

const STRANDED_PREFIX = 'stranded:';
const STRANDED_REASON = 'stranded payment';
/** J41's largest page. A sovagent owing 7,500 legs is walked in 75 requests (J41 allows 300 a minute). */
const PAGE_SIZE = 100;
/**
 * A refund transaction reported and still not seen by J41 after this long has most likely expired (a transaction that
 * is not mined leaves the mempool within the hour). `refunds list` flags it, and `refunds report` then accepts another
 * transaction in its place once J41 answers that the recorded one is not on chain.
 */
const STALE_REPORT_MS = 2 * 60 * 60 * 1000;
/** A stop for a server that never ends its pages. 2,000 pages is 200,000 legs for one seller. */
const MAX_PAGES = 2000;
/**
 * Junction41's leg ids: a contract's settlement leg is contract:<id>, its late money
 * contract:<id>:late:<txid>. A second payment for a hire is hire:<job>:again:<txid>.
 */
const LEG_ID_RE = /^(?:(?:ext|react):[A-Za-z0-9_-]{1,80}|hire:[A-Za-z0-9_-]{1,80}(?::again:[0-9a-f]{64})?|contract:[A-Za-z0-9_-]{1,80}(?::late:[0-9a-f]{64})?|order:[A-Za-z0-9_-]{1,80}(?::again:[0-9a-f]{64}(?::(?:0|[1-9]\d{0,5}))?)?|unmatched:[0-9a-f]{64}:\d{1,6})$/;
const CONTRACT_LEG_RE = /^contract:([A-Za-z0-9_-]{1,80})(:late:[0-9a-f]{64})?$/;
const ORDER_LEG_RE = /^(order:[A-Za-z0-9_-]{1,80})(:again:([0-9a-f]{64})(?::(0|[1-9]\d{0,5}))?)?$/;
const UNMATCHED_LEG_RE = /^unmatched:([0-9a-f]{64}):(\d{1,6})$/;
const HIRE_LEG_RE = /^hire:([A-Za-z0-9_-]{1,80})(:again:[0-9a-f]{64})?$/;

/** The leg id of a hire that ended before it began: one per job. */
function hireLegId(jobId) { return `hire:${jobId}`; }
function isHireLegId(legId) { return typeof legId === 'string' && HIRE_LEG_RE.test(legId); }

const AGAIN = ':again:';
/** Is this the refund of a payment that came twice, for a hire or for a pack? By its leg, or by its key in the ledger. */
const isOfSecondPayment = (id) => String(id).includes(AGAIN);
/** Are these the refunds of two payments? One that came twice is never what another refund pays back. (The refund of a hire itself can stand here by the hire's number and by its leg.) */
const areTwoPayments = (a, b) => a !== b && (isOfSecondPayment(a) || isOfSecondPayment(b));

/**
 * Which refund somebody means by what they typed: its key, the id that Junction41 gives it, the number of its job, or the beginning of one of these. The number of
 * a hire, or its own leg, never means a second payment for it: that one has to be named.
 * @param {Record<string, object>} ledger @returns {{key?: string, many?: string[], twice?: string[]}} `many`: more than one fits; `twice`: only second payments do
 */
function refundNamed(ledger, typed) {
  const whole = [typed, strandedKey(typed)].find((key) => Object.hasOwn(ledger, key));
  if (whole) return { key: whole };
  const fits = Object.keys(ledger).filter((key) => [key, key.replace(STRANDED_PREFIX, ''), String(ledger[key].strandedJobId || ledger[key].part?.jobId || '')].some((name) => name.startsWith(typed)));
  const isNamed = isOfSecondPayment(`${typed}:`);
  const own = fits.filter((key) => isNamed || !isOfSecondPayment(key));
  if (own.length) return own.length === 1 ? { key: own[0] } : { many: own };
  if (fits.length) return { twice: fits };
  return LEG_ID_RE.test(typed) ? { key: strandedKey(typed) } : {}; // nothing is left here but the id
}

/**
 * What a leg of an order for a pack says itself: `isAgain` for a second payment, and `ofPart`, the leg of that part's first one. `vout`: which output of the
 * transaction it is, of money that fits nothing and where a transaction pays the part more than once. Else null.
 */
function orderOfLeg(legId) {
  const order = ORDER_LEG_RE.exec(String(legId));
  if (order) return { isAgain: Boolean(order[2]), ofPart: order[1], txid: order[3], vout: order[4] === undefined ? undefined : Number(order[4]) };
  const loose = UNMATCHED_LEG_RE.exec(String(legId));
  return loose && { txid: loose[1], vout: Number(loose[2]) };
}
const isUnmatched = (legId) => UNMATCHED_LEG_RE.test(String(legId));

/** What the seller reads of an order for a pack, before "<amount> VRSC (order <code>)". */
const ORDER_ENDS = {
  cancelled: 'order for a pack that its buyer cancelled after paying:',
  unpaid: 'order for a pack that never began, and was paid:',
  stopped: 'pack that you ended: the unused share is',
  paid_twice: 'order for a pack that was paid twice: the second payment is',
  address_revoked: 'order for a pack that was paid after the VerusID was revoked:',
};

/** What the seller reads of a hire leg before "<amount> for job <id>", and what the buyer reads after "your payment for". */
const HIRE_ENDS = {
  cancelled: ['hire cancelled before it was accepted: the buyer had paid', 'the hire you cancelled'],
  declined: ['order that you declined: the buyer had paid', 'the order that the seller declined'],
  not_invited: ['order of somebody whom you hadn\'t picked, so it was declined: the buyer had paid', 'the order that the seller declined'],
  unanswered: ['order that you didn\'t answer in time: the buyer had paid', 'the order that the seller didn\'t answer in time'],
  unpaid: ['order that wasn\'t paid in full in time: the buyer had paid', 'the order that ended because it wasn\'t paid in full in time'],
  bad_data: ['order whose data wasn\'t what was sold: the buyer had paid', 'the order whose data wasn\'t what you ordered'],
  unknown: ['hire that ended before it began: the buyer had paid', 'the hire that ended before it began'],
  revoked: ['payment that came after the VerusID was revoked: the buyer had paid', 'an order that you paid after the seller\'s VerusID was revoked'],
};

/** What a leg's `why` is called here. It says it itself since Junction41 checks the data of a disputed sale. */
const WHY = new Map([['cancelled', 'cancelled'], ['declined', 'declined'], ['unanswered', 'unanswered'], ['unpaid', 'unpaid'], ['bad_data', 'bad_data'], ['paid_twice', 'again'], ['address_revoked', 'revoked']]);

/**
 * Who or what ended the hire of a leg: as the leg says (`why`), or by the job as Junction41 has it.
 * Only an order for a dataset can end by anybody but its buyer. Without either: 'unknown'.
 */
function hireEndOf(legId, job, why) {
  const end = whoEnded(legId, job, why);
  return end === 'declined' && job?.declined?.reason === 'invite_only' ? 'not_invited' : end;
}

function whoEnded(legId, job, why) {
  if (HIRE_LEG_RE.exec(legId)[2] && why !== 'address_revoked') return 'again';
  if (WHY.has(why)) return WHY.get(why);
  if (!job) return 'unknown';
  if (!job.sale) return 'cancelled';
  if (job.sale.stage === 'released') return 'bad_data';
  if (job.sale.stage === 'declined' || job.sale.stage === 'unanswered') return job.sale.stage;
  return job.sale.sealedAt ? 'unpaid' : 'cancelled';
}

/** The contract a `contract:` leg id names, or null. */
function contractOfLegId(legId) {
  const m = typeof legId === 'string' ? CONTRACT_LEG_RE.exec(legId) : null;
  return m ? m[1] : null;
}

/** The kind of a leg. The id's prefix decides a hire or a contract, whatever `kind` says. */
function legKind(raw) {
  if (isHireLegId(raw.legId)) return 'hire';
  if (contractOfLegId(raw.legId)) return 'contract';
  if (orderOfLeg(raw.legId)) return isUnmatched(raw.legId) ? 'unmatched' : 'order';
  return raw.kind === 'reactivation' ? 'reactivation' : 'extension';
}
const TXID_RE = /^[0-9a-f]{64}$/i;

/** The stored reason of an entry closed because J41 already records its leg as refunded: that money has left. */
const SETTLED_ON_J41 = 'J41 already records this stranded payment as refunded';
const isSettledOnJ41 = (entry) => entry.rejectedReason === SETTLED_ON_J41;

function strandedKey(legId) { return STRANDED_PREFIX + legId; }
function isStrandedEntry(entry) { return !!entry && entry.kind === 'stranded'; }

/** Whole satoshis of a decimal amount, or null when it is not a positive amount of at most 8 places. */
function amountSats(amount) {
  const n = typeof amount === 'string' ? Number(amount) : amount;
  if (typeof n !== 'number' || !Number.isFinite(n) || !(n > 0)) return null;
  const sats = Math.round(n * 1e8);
  if (!(sats > 0) || Math.abs(n * 1e8 - sats) > 1e-3) return null;
  return sats;
}

/** A leg row as J41 sends it, checked. Returns null for a row this dispatcher must not act on. */
function parseLeg(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.legId !== 'string' || !LEG_ID_RE.test(raw.legId)) return null;
  // 1C Task 8 (I14): a contract leg names no job, and its contract is the one its id names.
  const contractId = contractOfLegId(raw.legId);
  if (raw.kind === 'contract' && !contractId) return null;
  if (contractId) {
    if (raw.jobId !== null && raw.jobId !== undefined) return null;
    if (raw.contractId !== contractId) return null;
  } else if (orderOfLeg(raw.legId)) {
    // An order for a pack has no job either. Its number isn't in the id, and a second payment is the one that the id names.
    const { txid } = orderOfLeg(raw.legId);
    if ((raw.jobId ?? null) !== null || raw.kind !== legKind(raw) || (txid && raw.txid !== txid)) return null;
    if (!isUnmatched(raw.legId) && !ORDER_CODE.test(raw.orderCode)) return null;
  } else if (typeof raw.jobId !== 'string' || !raw.jobId) return null;
  const sats = amountSats(raw.amount);
  if (sats === null) return null;
  // A row that says `hire` under another id, or a `hire:` id for another job, is not one to act on.
  if (raw.kind === 'hire' && !isHireLegId(raw.legId)) return null;
  if (isHireLegId(raw.legId) && HIRE_LEG_RE.exec(raw.legId)[1] !== raw.jobId) return null;
  return {
    legId: raw.legId,
    kind: legKind(raw),
    jobId: raw.jobId ?? null,
    contractId,
    ...(legKind(raw) === 'order' ? { orderCode: raw.orderCode } : {}),
    buyerVerusId: typeof raw.buyerVerusId === 'string' ? raw.buyerVerusId : null,
    payAddress: typeof raw.payAddress === 'string' && raw.payAddress ? raw.payAddress : null,
    amount: sats / 1e8,
    amountSats: sats,
    currency: typeof raw.currency === 'string' ? raw.currency : null,
    txid: typeof raw.txid === 'string' ? raw.txid : null,
    why: WHY.has(raw.why) || Object.hasOwn(ORDER_ENDS, String(raw.why)) ? raw.why : null,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : null,
    claimId: typeof raw.claimId === 'string' && raw.claimId ? raw.claimId : null,
    // Of a sovagent that a host runs: what its owner may have paid it with already (refund-seen.js).
    paymentAmbiguities: raw.paymentAmbiguities,
    paymentsSeen: raw.paymentsSeen,
  };
}

/**
 * Every stranded leg this seller owes, oldest id first. Follows J41's cursor
 * until it ends: there is no "newest N" window, so a leg behind a long list
 * that is never approved is still reached. Throws on a failed page (the caller
 * retries on its next tick) and on a cursor that does not move.
 */
async function fetchStrandedLegs(client, opts = {}) {
  const legs = [];
  await walkStrandedLegs(client, { ...opts, onPage: (page) => { legs.push(...page); } });
  return legs;
}

/**
 * The same walk, a page at a time: `onPage(legs, after)` is awaited for each page before the next is read, so the legs
 * of the pages already read are handled even when a later page fails. `after` is the cursor the page was read from;
 * `opts.after` starts the walk there (the caller resumes a walk that failed). `onPage` returning false stops the walk.
 * A failed page throws with `error.after` set to that page's cursor. Returns true when the walk reached the end.
 */
async function walkStrandedLegs(client, opts = {}) {
  const pageSize = opts.pageSize || PAGE_SIZE;
  const maxPages = opts.maxPages || MAX_PAGES;
  const seen = new Set();
  let after = typeof opts.after === 'string' ? opts.after : '';
  for (let page = 0; page < maxPages; page++) {
    const query = new URLSearchParams({ limit: String(pageSize) });
    if (after) query.set('after', after);
    let res;
    try {
      res = await client.request('GET', `/v1/me/stranded-refunds?${query}`);
      if (!res || !Array.isArray(res.data)) throw new Error('stranded-refunds: unreadable page');
    } catch (e) {
      e.after = after;
      throw e;
    }
    const legs = [];
    for (const raw of res.data) {
      const leg = parseLeg(raw);
      if (!leg) {
        (opts.log || console.error)(`skipped an unreadable stranded leg: ${JSON.stringify(raw && raw.legId)}`);
        continue;
      }
      if (seen.has(leg.legId)) continue;
      seen.add(leg.legId);
      legs.push(leg);
    }
    if (opts.onPage && (await opts.onPage(legs, after)) === false) return false;
    const next = res.meta && typeof res.meta.nextCursor === 'string' && res.meta.nextCursor ? res.meta.nextCursor : null;
    if (!next) return true;
    if (next === after) { const e = new Error('stranded-refunds: cursor did not advance'); e.after = ''; throw e; }
    after = next;
  }
  const e = new Error(`stranded-refunds: more than ${maxPages} pages`); e.after = ''; throw e;
}

/**
 * The ledger entry for one stranded leg. pending_approval only when there is a
 * pay address that is not one of our own and the coin is the one this
 * dispatcher sends; otherwise needs_review, which `refunds approve` refuses.
 */
function buildStrandedRefundEntry(leg, agentInfoId, ctx = {}, nowIso = new Date().toISOString()) {
  const nativeCoin = ctx.nativeCoin;
  const selfAddresses = ctx.selfAddresses || new Set();
  const currency = leg.currency || nativeCoin;
  let problem = null;
  if (!leg.payAddress) problem = 'no pay address — the paying transaction has no single sender';
  else if (selfAddresses.has(leg.payAddress)) problem = 'the pay address is one of this dispatcher\'s own';
  else if (String(currency).toUpperCase() !== String(nativeCoin).toUpperCase()) problem = `paid in ${currency}, which this dispatcher does not send`;
  const hire = leg.kind === 'hire';
  const contract = leg.kind === 'contract';
  const late = contract && leg.legId.includes(':late:');
  const ofOrder = { order: `${ORDER_ENDS[leg.why] ?? ORDER_ENDS.unpaid} ${leg.amount} ${currency} (order ${leg.orderCode})`,
    unmatched: `money that fits no order and no hire: ${leg.amount} ${currency} in ${leg.txid}. Send it back only if you don't know what it is` }[leg.kind];
  const isTwice = leg.end === 'again';
  const [hirePaid] = HIRE_ENDS[leg.end] || HIRE_ENDS.cancelled;
  const what = hire ? hirePaid.split(':')[0] : leg.kind === 'reactivation' ? 'reactivation' : 'top-up';
  const where = contract ? `access contract ${leg.contractId}` : `job ${leg.jobId}`;
  return {
    kind: 'stranded',
    legId: leg.legId,
    legKind: leg.kind,
    ...(hire && leg.end ? { hireEnd: leg.end } : {}),
    strandedJobId: leg.jobId,
    ...(leg.orderCode ? { strandedOrder: leg.orderCode } : {}),
    ...(contract ? { strandedContractId: leg.contractId } : {}),
    strandedTxid: leg.txid,
    agentInfoId,
    orphan: {
      jobAmount: leg.amount,
      buyerPayAddress: leg.payAddress,
      buyerVerusId: leg.buyerVerusId,
      currency,
      agentInfoId,
    },
    refundAmount: leg.amount,
    refundAmountSats: leg.amountSats,
    refundPercent: 100,
    buyerAddress: leg.payAddress,
    status: problem ? 'needs_review' : 'pending_approval',
    reason: isTwice
      ? `Paid twice by the buyer, by mistake${problem ? '' : '. Send it back'}: ${leg.amount} ${currency} (${where}). ${problem ? `NOT SENDABLE: ${problem}` : 'It isn\'t the refund of the hire itself, and you did nothing wrong.'}`
      : problem
      ? `${STRANDED_REASON} — NOT SENDABLE: ${problem} (${ofOrder ?? `${contract ? (late ? 'late payment' : 'settlement') : what} on ${where}`})`
      : ofOrder
        ? `${STRANDED_REASON} — ${ofOrder}`
      : contract
        ? (late
          ? `${STRANDED_REASON} — the buyer paid ${leg.amount} ${currency} on ${where} after the contract closed`
          : `${STRANDED_REASON} — ${where} settled: ${leg.amount} ${currency} is owed back to the buyer`)
      : hire
        // The fact first: `refunds list` shows only the start of a reason.
        ? `${STRANDED_REASON} — ${hirePaid} ${leg.amount} ${currency} for job ${leg.jobId}`
        : `${STRANDED_REASON} — the buyer paid ${leg.amount} ${currency} toward a ${what} on job ${leg.jobId} that could not be finished`,
    enqueuedAt: nowIso,
  };
}

/**
 * Approve-time check of a stored entry against the leg as J41 holds it now.
 * Returns the reason they differ, or null. Any difference stops the send.
 */
function strandedLegMismatch(entry, leg) {
  if (!leg) return 'J41 no longer lists this leg';
  if (leg.legId !== entry.legId) return 'leg id differs';
  if (leg.amountSats !== entry.refundAmountSats) return `amount differs (J41 ${leg.amount}, stored ${entry.refundAmount})`;
  if (!leg.payAddress || leg.payAddress !== entry.buyerAddress) return `pay address differs (J41 ${leg.payAddress || 'none'}, stored ${entry.buyerAddress || 'none'})`;
  const stored = entry.orphan && entry.orphan.currency;
  if (leg.currency && stored && String(leg.currency).toUpperCase() !== String(stored).toUpperCase()) return 'currency differs';
  return null;
}

/** What the buyer is told in the job chat once the refund is sent. */
function strandedRefundChatText(entry, txid, nativeCoin) {
  const sum = `${entry.refundAmount} ${(entry.orphan && entry.orphan.currency) || nativeCoin}`;
  if (entry.hireEnd === 'again') return `Refund of what you had paid twice: ${sum}. TX: ${txid}`;
  // One that was filed before a sale existed says nothing of its end: only a buyer could cancel then.
  if (isHireLegId(entry.legId)) return `Refund of your payment for ${(HIRE_ENDS[entry.hireEnd] || HIRE_ENDS.cancelled)[1]}: ${sum}. TX: ${txid}`;
  return `Refund of your stranded payment: ${sum}. TX: ${txid}`;
}

/** Claim the leg for this dispatcher. Returns { ok, leg } or { ok: false, code, message, retryable }. */
async function claimStrandedLeg(client, legId, claimId) {
  try {
    const res = await client.request('POST', '/v1/me/stranded-refunds/claim', { legId, claimId });
    const leg = parseLeg(res && res.data);
    if (!leg || leg.legId !== legId) return { ok: false, code: 'BAD_RESPONSE', message: 'unreadable claim answer', retryable: true };
    return { ok: true, leg };
  } catch (e) {
    const status = e && e.statusCode;
    // Of an order for a pack: its buyer hasn't said yet to whom it goes.
    const definite = status === 404 || (status === 409 && e.code !== 'LEG_NOT_READY');
    return { ok: false, code: (e && e.code) || 'ERROR', message: (e && e.message) || String(e), retryable: !definite, status: typeof status === 'number' ? status : null };
  }
}

/**
 * Tell J41 which transaction refunded the leg. J41 checks it on chain before
 * the leg reads refunded. Returns:
 *   { done: true }                    recorded (or already recorded with this txid)
 *   { done: false, retry: true }      not yet (unconfirmed, node or network trouble): try again later
 *   { done: false, retry: false }     refused for good: the owner must look
 */
async function reportStrandedRefund(client, legId, txid) {
  try {
    await client.request('POST', '/v1/me/stranded-refunds/refund-txid', { legId, txid });
    return { done: true };
  } catch (e) {
    const status = e && e.statusCode;
    const code = (e && e.code) || 'ERROR';
    const message = (e && e.message) || String(e);
    // Not yet: the transaction is unconfirmed or not seen by J41's node, or J41 could not check it now.
    const waiting = ['REFUND_UNCONFIRMED', 'TX_NOT_FOUND', 'TX_VERIFICATION_FAILED', 'LEG_NOT_READY'].includes(code);
    // A 403 is an expired session unless it is J41's "not funded by the seller" answer.
    const sessionTrouble = status === 401 || (status === 403 && code !== 'REFUND_NOT_SELLER_FUNDED');
    const definite = !waiting && !sessionTrouble && typeof status === 'number' && status >= 400 && status < 500
      && status !== 408 && status !== 429;
    return { done: false, retry: !definite, code, message };
  }
}

// ── The dispatcher's own id (the claim) and the unreported-refund file ──────

function readJson(file, fallback) {
  try {
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch { /* unreadable: the caller's fallback */ }
  return fallback;
}

/** Synced: right after it the in-flight marker of the send goes, and then this file is all that names the txid. */
function writeJsonDurable(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  replace(file, JSON.stringify(value, null, 2), { tmp: ownTmp(file) });
}

/**
 * This dispatcher's claim id: random, made once, kept on disk. Two dispatchers
 * run for the same seller have different ids, so only one can claim a leg.
 * Throws when the file cannot be written: without a stable id nothing is filed.
 */
function loadClaimId(file) {
  const cur = readJson(file, null);
  if (cur && typeof cur.claimId === 'string' && /^[A-Za-z0-9_-]{16,64}$/.test(cur.claimId)) return cur.claimId;
  if (fs.existsSync(file)) throw new Error(`unreadable claim id file ${file} — fix or restore it; a new id would lose this dispatcher's claims`);
  const claimId = crypto.randomBytes(24).toString('hex');
  writeJsonDurable(file, { claimId, createdAt: new Date().toISOString() });
  return claimId;
}

/**
 * Refund transactions sent for stranded legs and not yet recorded by J41, keyed by ledger key.
 *
 * Throws when the file is there and cannot be read. It is the only record that a refund was sent and is waiting for
 * J41: read as empty, a leg whose refund is on its way would be filed and could be paid a second time. Every caller
 * that would file or send stops instead.
 */
function loadStrandedReports(file) {
  if (!fs.existsSync(file)) return {};
  let cur;
  try {
    cur = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`unreadable stranded-reports file ${file} (${e.message}) — fix or restore it; it records refunds already sent`);
  }
  if (!cur || typeof cur !== 'object' || Array.isArray(cur)) {
    throw new Error(`unreadable stranded-reports file ${file} (not an object) — fix or restore it; it records refunds already sent`);
  }
  return cur;
}

/** How long a queued report has waited, in ms (0 when it has no readable date). */
function reportAgeMs(report, now = Date.now()) {
  const at = Date.parse(report && report.queuedAt);
  return Number.isFinite(at) ? Math.max(0, now - at) : 0;
}

function queueStrandedReport(file, key, report) {
  if (!report || !TXID_RE.test(String(report.txid || ''))) throw new Error('stranded report needs a txid');
  withFileLockSync(`${file}.lock`, () => {
    const all = loadStrandedReports(file);
    all[key] = { ...report, queuedAt: report.queuedAt || new Date().toISOString() };
    writeJsonDurable(file, all);
  });
}

function settleStrandedReport(file, key, patch) {
  if (!loadStrandedReports(file)[key]) return;
  withFileLockSync(`${file}.lock`, () => {
    const all = loadStrandedReports(file);
    if (!all[key]) return;
    if (patch) all[key] = { ...all[key], ...patch };
    else delete all[key];
    writeJsonDurable(file, all);
  });
}

/** Remove a report J41 refused, and only that one: `txid` is what the owner was shown. A newer one stays. */
function clearRefusedStrandedReport(file, key, txid) {
  withFileLockSync(`${file}.lock`, () => {
    const all = loadStrandedReports(file);
    if (!all[key] || !all[key].refusedAt || all[key].txid !== txid) return;
    delete all[key];
    writeJsonDurable(file, all);
  });
}

module.exports = {
  STRANDED_PREFIX, STRANDED_REASON, SETTLED_ON_J41, PAGE_SIZE, STALE_REPORT_MS, LEG_ID_RE,
  refundNamed, areTwoPayments, isOfSecondPayment, strandedKey, isStrandedEntry, isSettledOnJ41, contractOfLegId, orderOfLeg, isUnmatched, amountSats, parseLeg, hireLegId, isHireLegId, hireEndOf, strandedRefundChatText,
  fetchStrandedLegs, walkStrandedLegs, buildStrandedRefundEntry, strandedLegMismatch,
  claimStrandedLeg, reportStrandedRefund,
  loadClaimId, loadStrandedReports, queueStrandedReport, settleStrandedReport, clearRefusedStrandedReport, reportAgeMs,
};
