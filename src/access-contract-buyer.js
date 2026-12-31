'use strict';
/**
 * Stage 1C Task 9: the buyer's contract request, accept check and payment (rev5 §6.4, map §3.5), resumable (I11, C3).
 *
 * requestContract(opts) returns {localId} at once (the localId is the contract nonce) and runs the process in the
 * background. Each step is written to the contract store before the external call it leads to, so a restart resumes
 * every unfinished process where it stood (start()), and a second call with the same localId never starts a second
 * process. The steps:
 *  check    the listing is the model kind with SovGuard off (I8), its catalog termsHash is the approved binding's
 *           (I7), the first payment fits the budget, and the seller's intake key checks (D5); then the per-contract
 *           keys (seal seed, K_grant, Ed25519, relay token) and the intake wrap are made and stored;
 *  sign     J41-CONTRACT is built here, compared byte for byte with Junction41's text (whose Pay and termsHash must be
 *           the binding's), signed through the constrained buyer signer, and posted;
 *  posted   wait for the seller's answer, by webhook (onContractEvent wakes the wait) or polling with backoff, for at
 *           most 15 minutes;
 *  accepted verify the accept before paying (I2): the seller's VerusID signature, Ref, SellerSig, SWrap, SG-ToSeller;
 *           then open s, derive K_contract, and spend K_grant;
 *  pay      the gate (contract_initial, ceiling = budget), the intent written, then one send of Price to Pay and Fee to
 *           FeePay; a send is never repeated: an intent with no txid after a restart is left for the owner;
 *  paid     report the txid, retried with backoff until Junction41 answers, across restarts (C3);
 *  reported wait for the contract to leave `accepted`.
 * Every state change seen (webhook or poll) is re-emitted on the bus as contract.<state>, and each process ends with
 * one contract.outcome carrying a map §3.5 outcome code.
 *
 * 2B Task 4 (SovData standing query access, design 2026-12-15 §3.4): a request carries its kind, model or data. A data
 * request names one dataset of the seller's catalog (datasetId) and is checked against that dataset's record at
 * Junction41, not the listing's services row: the record's terms, termsHash and currency are the contract's, and
 * its text says Kind:data and Dataset:<id>. A data contract is queried (queryContract: the sealed POST /data/query), never
 * called; an answered query is one unit of the buyer's own count, and every data receipt must carry resultHash, the
 * sha256 of the answer received (its parts' text joined, as UTF-8), or the contract pauses receipt_result_hash. Fix
 * round 1: every data receipt must bill exactly what the query was (unitsIn 1 for an answer, 0 otherwise; unitsOut 0),
 * or the contract pauses receipt_units; such a receipt is kept but never settled, and a data checkpoint is exact. Fix
 * round 2 (both kinds): a checkpoint, a co-signature or a resync runs one at a time per contract, after the calls in flight
 * there have settled (at most QUIET_WAIT_MS), and no call goes out meanwhile; a receipt stopped unsettled is still the
 * seller's count (confirm_seller_count, the resume); a query's reason is its own receipt's. Fix round 4: that bound is
 * per call (createCheckpointBarrier).
 */

const crypto = require('crypto');
const { ed25519 } = require('@noble/curves/ed25519');
const { verifyEd25519 } = require('./contract-ed25519.js');
const { generateSealKeys, wrapSecret, unwrapSecret } = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/index.js');
const { encodeWrap, decodeWrap, wrapHash, encodeSealPublicKey } = require('@junction41/sovagent-sdk/dist/contracts/wire.js');
const { deriveContractKey } = require('@junction41/sovagent-sdk/dist/contracts/keys.js');
const {
  buildContractText, contractRef, buildContractPauseText, buildContractEndText, buildContractCheckpointText,
  buildContractTopupText, buildContractNotServedText, buildContractDisputeText, contractEvidenceHash, buildContractReviewText,
  buildContractDisputeWithdrawText,
} = require('@junction41/sovagent-sdk/dist/signing/contract-messages.js');
const { createReceiptChain, readReceipt } = require('./contract-proof');
const {
  sealFrame, openFrame, encodeFrame, decodeFrame, ReplayWindow, deriveDirectionKeys, MAX_FRAME_PLAINTEXT,
} = require('@junction41/sovagent-sdk/dist/crypto/seal-v2/index.js');
const { keyConfirm } = require('@junction41/sovagent-sdk/dist/contracts/keys.js');
const { countUnits } = require('@junction41/sovagent-sdk/dist/contracts/units.js');
const { parseContractTerms, termsHash: termsHashOf } = require('@junction41/sovagent-sdk/dist/contracts/terms.js');
const { pieces, responseText, requestMessages, declaredOutUnits, OUTCOME_OF } = require('./access-contract-serve');
const { DATA_QUERY_PATH } = require('./contract-data-handler');
const { limitsOf } = require('./access-contract-admission');
const { createOwnCalls } = require('./contract-own-calls');
const { MODES, modeSold, saysNotSold, modeNotSold } = require('./contract-modes');
const { DATASET_ID_RE } = require('./dataset-filter');
const { datasetCurrency } = require('./dataset-catalog');
const { verifyIdentitySig } = require('./access-contract-keycheck');
const { gateExternalSend, recordSendOutcome, giveBackSend, allowContractRecipient, removeContractRecipient } = require('./spend-policy');
const { planHirePayment, sendOutcome } = require('./hire-pay');
const { feeAddressProblem } = require('./platform-fee');
const { payableAddresses } = require('./seller-address');
const { isFundingFailure } = require('./inbox-deadletter.js');
const { coinsWait } = require('./coins-wait.js');

const HEX64 = /^[0-9a-f]{64}$/;

const I_ADDR = /^i[1-9A-HJ-NP-Za-km-z]{20,60}$/;
/** The contract kind of each listing type, as Junction41 maps it (map §3.1). */
const KIND_OF_SERVICE = { 'api-endpoint': 'model', dataset: 'data', 'gpu-rental': 'compute', agent: 'agent' };
/** 2B Task 4: the kinds a buyer contracts for (compute and agent wait). */
const BUYABLE_KINDS = ['model', 'data'];
/** A record's kind; one written before 2B is a model contract. */
const kindOf = (r) => (r && r.kind) || 'model';
/**
 * 2B final fix wave (I3): the errors of a relayed call that do not say the seller never got it. Junction41's own coded
 * refusal comes before it forwards the call; these three come after it took the request, or may (a TIMEOUT with no
 * answer yet), and so may a 5xx with no code of Junction41's (HTTP_ERROR: a proxy in front of it answered). And the
 * connection errors that mean nothing was sent at all: no connection, or a server certificate refused in the handshake
 * (2B fix wave 2, N3; node's X.509 codes), before the request is written.
 */
const MAY_HAVE_SENT = new Set(['TIMEOUT', 'RELAY_TRUNCATED', 'RESPONSE_TOO_LARGE']);
const NEVER_CONNECTED = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ENETUNREACH', 'EHOSTUNREACH', 'UND_ERR_CONNECT_TIMEOUT',
  'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'CERT_REVOKED', 'CERT_UNTRUSTED', 'CERT_REJECTED', 'CERT_SIGNATURE_FAILURE', 'CERT_CHAIN_TOO_LONG',
  'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT',
  'UNABLE_TO_GET_ISSUER_CERT_LOCALLY', 'INVALID_CA', 'INVALID_PURPOSE', 'HOSTNAME_MISMATCH', 'ERR_TLS_CERT_ALTNAME_INVALID',
  // Wiring fix wave: the other end does not speak TLS. The second is what Node 22.22.2 (OpenSSL 3.5.5) says for the same.
  'ERR_SSL_WRONG_VERSION_NUMBER', 'ERR_SSL_PACKET_LENGTH_TOO_LONG']);
/** Node's words for a connection cut during the TLS handshake (its code, ECONNRESET, is also a reset after the request). */
const CUT_IN_HANDSHAKE = 'Client network socket disconnected before secure TLS connection was established';
/** True when a relayed call failed before anything of it was written. */
function neverConnected(e) {
  const cause = e && e.cause && e.cause.code ? e.cause : e;
  return Boolean(cause) && (NEVER_CONNECTED.has(cause.code) || (cause.code === 'ECONNRESET' && String(cause.message || '').includes(CUT_IN_HANDSHAKE)));
}
/**
 * Wiring fix wave (audit 8): Junction41's relay says the contract is over, or not in a state for calls: settled or
 * dead, ended (one relay per 5 s until it settles), or suspended. The buyer's record is behind: it is read again.
 */
const RELAY_SAYS_OVER = new Set(['CONTRACT_GONE', 'CLOSING_RATE', 'CONTRACT_NOT_ACTIVE']);
const relaySaysOver = (e) => Boolean(e) && Number.isInteger(e.statusCode) && RELAY_SAYS_OVER.has(e.code);
/** Fix round 3: Junction41's relay stops a call above twice the contract's own rate itself: the seller never saw it. */
const relaySaysTooFast = (e) => Boolean(e) && e.statusCode === 429 && e.code === 'RATE_LIMITED';
/** Junction41's relay is starting, or could not look the seller up: its own fault, and the seller never saw the call. */
const RELAY_SAYS_DOWN = new Set(['RELAY_NOT_READY', 'RELAY_UNAVAILABLE']);
const relaySaysDown = (e) => Boolean(e) && e.statusCode === 503 && RELAY_SAYS_DOWN.has(e.code);
/**
 * A 5xx before the relay's 200, with no code of Junction41's: what stands in front of it answered (its proxy, its tunnel).
 * Most likely Junction41 is down; but that proxy may also put its own page in place of the relay's SELLER_UNREACHABLE, so it
 * is out of the contract's two hours (notReady), not excused for ever.
 */
const relayGone = (e) => Boolean(e) && e.code === 'HTTP_ERROR' && e.statusCode >= 500;
/**
 * The most a data contract's buyer signs at a checkpoint: its own count, and the queries it sent that ended without a
 * receipt (the seller may have served and billed each; a lost receipt is not the seller's loss).
 */
function dataCeiling(L) {
  return L.own.units + L.unreceipted;
}
/**
 * The buyer has signed `units`, or resumed at them. Above its own count, the difference is queries it sent whose receipts were lost: taken
 * into its own count, spent from the allowance, and kept for the owner (unreceiptedPaid). Returns how many.
 */
function spendUnreceipted(L, units) {
  const paid = Math.min(Math.max(0, units - L.own.units), L.unreceipted);
  if (paid > 0) {
    L.own = { units: L.own.units + paid };
    L.unreceipted -= paid;
    L.unreceiptedPaid += paid;
  }
  return paid;
}
/** True when a relayed call that threw before any answer line never reached the seller. */
function refusedBeforeSend(e) {
  if (!e) return false;
  if (Number.isInteger(e.statusCode)) return !MAY_HAVE_SENT.has(e.code) && !(e.code === 'HTTP_ERROR' && e.statusCode >= 500);
  return neverConnected(e);
}

/**
 * W3 (M4): refusals that say the seller is not ready, not that it failed: its own node does not show the payment yet, its
 * dispatcher is stopping, or Junction41's news of the activation has not reached it. While that can be so (mayBeSo) they
 * are in neither the hour's failure report nor the review's measure, for EXCUSED_MAX_S of a contract's life in all: an
 * honest seller ends a contract whose payment never shows after an hour.
 */
const NOT_READY = new Set(['payment_unconfirmed', 'seller_stopping', 'contract_accepted']);
const EXCUSED_MAX_S = 2 * 3600;
/** How long one stop of the seller's dispatcher is believed. */
const STOPPING_MAX_S = 600;
/**
 * Fix rounds 2 and 3: a content call counts once, by how it ended (countCall). One that ended on the seller's refusal
 * counts as failed, whatever its status and its words, but for these (countRefused):
 *  - in neither count, when the buyer's own record shows that the buyer caused it: no_credit with its own count out of
 *    credit as well (creditLeft; never on a pass, which is paid once); rps, concurrency and daily_cap with its own calls, or
 *    its own units of the day, at the limit it agreed to; contract_<state> with its own record not active either
 *    (stillActive);
 *  - in neither count while the contract's two hours last (notReady), when it may be so for a while and the buyer cannot
 *    see whether it is: a seller not ready (NOT_READY); a top-up it does not count yet; one it has not heard of, or a resume
 *    (WOKE_S); a lost call that it may still be running (LOST_S); a request it could not read (400), or that it wanted put
 *    right first (PUT_RIGHT) when that did not help.
 * What the same call puts right on its way is nothing: the call goes again, and counts by how it ends.
 */
const PUT_RIGHT = new Set(['key_confirm', 'replay', 'checkpoint_required']);
/** How often Junction41 is asked whether a contract is active while its seller says that it is not. */
const ASK_STATE_S = 60;
/** Fix round 3: how long a seller may still say paused, or suspended, after the buyer saw the contract active again. */
const WOKE_S = 60;
const WOKEN_FROM = new Set(['paused', 'suspended']);
/** Fix round 3: how long the seller may still run a call whose connection was lost (it holds its credit and its slot). */
const LOST_S = 600;
/** Fix round 3: how far the two sides' clocks may be apart at midnight, where a pass's units of the day start again. */
const MIDNIGHT_S = 60;
const DAY_S = 86_400;
/** Fix round 3: these refusals come once the seller has taken the call (a place in its pool, its model, its file). */
const REFUSED_WHEN_TAKEN = new Set(['busy', 'upstream_unavailable', 'dataset_busy', 'dataset_unavailable']);
/**
 * A sealed answer that is the seller failing: its model's error, its limit, or (fix round 3) a 401, 402 or 403, which is
 * about the seller's own account there: a buyer sends none. Review focus 5: so is a dataset retired under a live contract
 * (410). Any other 4xx answers what the buyer asked.
 */
const answerFailed = (status, data) => status >= 500 || status === 429 || (status >= 401 && status <= 403) || (data && status === 410);
/** What a failed call is in the review's measure, by its status. */
const failedAs = (status) => (status === 504 || status === 408 ? 'timeout' : 'error');

/** Every unit the seller may have counted on a contract so far: by the buyer's own count, or the furthest receipt's. */
const unitsSoFar = (L) => Math.max(L.own.units + L.unreceipted, L.acc.units, L.balanceAt ?? 0);
/**
 * Fix round 3: the day (UTC) the seller's daily cap counts in, kept with the record: L.today = { day, from, was }, the units
 * so far when the day began (a call's units fall on the day it was settled), and what the day before came to. What was
 * settled in a day's last minute may be in the next one by the seller's clock: it counts in both (`eve`: the units so far as
 * that minute began).
 */
function turnDay(L, at) {
  const day = Math.floor(at / DAY_S);
  const units = unitsSoFar(L);
  const t = L.today;
  const last = Boolean(t) && t.day === day - 1;
  if (!t || t.day !== day) L.today = { day, from: last ? Math.min(t.eve ?? units, units) : units, was: last ? units - t.from : 0 };
  else if (units < t.from) L.today = { ...t, from: units }; // the owner took a lower count of the seller's
  if (at % DAY_S >= DAY_S - MIDNIGHT_S && L.today.eve === undefined) L.today = { ...L.today, eve: units };
}
/** W3 (I1 a): the owner is told once payment_unconfirmed has been the answer this long (the seller's short looks). */
const UNCONFIRMED_TELL_S = 230;

/**
 * Wiring fix wave (audit 5, 6): Junction41's answers to a payment report that are not its last word: the chain could not be
 * read, or does not show the payment yet, the contract is not in the state for it yet, or the session was dropped. The money
 * is out, so the report is made again (backoff, across restarts) until Junction41 takes the payment or refuses it for what
 * it is. A 4xx with no code of Junction41's (HTTP_ERROR: a proxy answered) is not its answer either.
 */
const PAYMENT_NOT_FINAL = new Set(['TX_VERIFICATION_FAILED', 'TX_NOT_FOUND', 'TX_NOT_CONFIRMABLE', 'CHAIN_UNAVAILABLE', 'CONTRACT_STATE',
  'CONTRACT_TS_STALE', 'CONTRACT_INITIAL_TAKEN', 'HTTP_ERROR']);
const NOT_FINAL_STATUS = new Set([401, 408, 425, 429]);
/** Junction41 has refused this payment for good: the owner is told (the money went out). */
const paymentRefused = (e) => Boolean(e && e.statusCode >= 400 && e.statusCode < 500 && !NOT_FINAL_STATUS.has(e.statusCode) && !PAYMENT_NOT_FINAL.has(e.code));
/** The states in which Junction41 keeps a payment it has not seen confirmed (a 202 on any other is recorded nowhere). */
const AWAITS_IN = ['requested', 'accepted', 'active', 'paused', 'suspended'];
const AWAITING = 'awaiting_confirmations';
/** The SDK's word on a payment report that did not credit it (2.18 at 02920e0): 'awaiting_confirmations', 'refund_filed' or null. */
const reportStatus = (c) => (c && c.paymentReport && c.paymentReport.status) || null;
/** After this many reports with no last word (about 25 minutes) the payment is in the owner's queue as well. */
const REPORTS_BEFORE_OWNER = 12;
/** A top-up that went out and that Junction41 has not taken or refused: it is being reported. */
const topupOpen = (tu) => Boolean(tu && tu.txid && !tu.reported && !tu.failed && !tu.unknown);
/**
 * Wiring fix wave (audit 7): a key check that did not get an answer from the chain: its source is down, on another chain or
 * at another height, or the two sources do not show the same identity. Not the seller's doing; the check is made again.
 */
const CHAIN_UNANSWERED = new Set(['chainvue_unreachable', 'wrong_chain', 'height_mismatch', 'chain_mismatch', 'identity_unchecked']);
/**
 * Junction41 drops an accepted contract that is unpaid for 10 minutes (UNPAID_MINUTES). Counted from the last moment the
 * contract was known not to be accepted; past this nothing is sent: it would reach a dead contract.
 */
const PAY_WITHIN_S = 9 * 60;
/** A request whose post had no answer goes again as the same text while Junction41 takes its Ts (10 minutes). */
const REPOST_WITHIN_S = 8 * 60;

/** The error answers a data query may carry (contract-data-handler.js); any other is query_failed. */
const QUERY_ERRORS = new Set(['bad_query', 'dataset_retired', 'dataset_too_large', 'row_too_large', 'query_timeout']);
/** The coins the wallet path pays (sendMultiPayment sends the chain's own coin only). */
const NATIVE = new Set(['VRSC', 'VRSCTEST']);
const ACCEPT_RE = /^J41-CONTRACT-ACCEPT\|v:1\|Nonce:([0-9a-f]{64})\|Ref:([0-9a-f]{64})\|SellerSig:([0-9a-f]{64})\|SWrap:([0-9a-f]{64})\|SG-ToSeller:(on|off)@([0-9]{1,7})\|Ts:([0-9]{1,12})$/;
const ACCEPT_WAIT_S = 15 * 60;
const POLL_MIN_MS = 2000;
const POLL_MAX_MS = 60_000;
const REREAD_GAP_MS = 600;
const REPORT_MAX_MS = 5 * 60_000;
const STATES = new Set(['requested', 'accepted', 'refused', 'active', 'paused', 'suspended', 'expired_unpaid', 'ended']);
/** Events that end a contract's use of its allowlist entry and keys. */
const CLOSING = new Set(['contract.settled', 'contract.refused', 'contract.expired_unpaid']);
const STOP = Symbol('stopped');
// Task 10 (map §3.1, C4, C5, I5, I13)
const WINDOW = 4096;
const MAX_REQUEST_FRAMES = 64;
const CHECKPOINT_EVERY_CALLS = 100;
const CHECKPOINT_EVERY_S = 600;
/**
 * 2B Task 4 fix round 2: how long a checkpoint waits for the content calls in flight on its contract to settle before it
 * goes ahead anyway (ms), from the checkpoint's own start. Fix round 4: a call it waited this long for is not waited for
 * again by any later checkpoint (createCheckpointBarrier). It caps a stall; it is not a call timeout: a call can be in
 * flight for longer (a long model answer: the relay's keep-alives, every 15 s, reset the SDK's one-minute idle timer). A
 * due checkpoint never waits.
 */
const QUIET_WAIT_MS = 60_000;
/** A seller cumulative more than this far over the buyer's own count pauses the contract. */
/** 1F: receipts the buyer keeps in revealable form, oldest first: the evidence for a contract dispute. */
const RECEIPTS_KEPT = 64;
const DIVERGENCE_PCT = 2;
/** Review I4: waits between tries of a refused closing checkpoint (seconds; about 19 minutes in all). */
const FINAL_RETRY_S = [5, 15, 30, 60, 120, 300, 600];
const NO_FINAL_RETRY = new Set(['fault', 'divergence', 'checkpoint_price', 'bad_signature', 'mismatch', 'CONTRACT_GONE']);
/**
 * Wiring fix wave (audit 4): how long after the end the closing checkpoint goes on waiting for a relay (Junction41 settles
 * an ended contract after 30 minutes), and the wait when its CLOSING_RATE names none.
 */
const CLOSE_WITHIN_S = 28 * 60;
const CLOSING_GAP_S = 5;
/** How the owner resolves a pause (1F: dispute). The approvals queue imports this list. */
// Owner round: 'withdraw' closes an open dispute (ending a contract no longer does); offered only while one is open.
// Fable fix A2: 'resume_accept_seller_count' is resume when the seller counts more than the buyer: the owner takes the
// seller's count by name. Plain 'resume' is refused then (confirm_seller_count).
const RESOLUTIONS = ['resume', 'resume_accept_seller_count', 'resume_checkpoint', 'end', 'dispute', 'withdraw'];
/**
 * 1F: the pauses with a count to dispute: they carry both counts, and only they offer a dispute. 2B Task 4: a data
 * receipt whose resultHash is not the answer's cannot be proved to Junction41 (the rows are sealed); the query is left
 * out of the buyer's own count, so the count path applies (plan 2B Global constraints, "Disputes"). Fix round 1: so
 * does a data receipt billing other units than the query was (receipt_units).
 */
const DISPUTABLE = ['divergence', 'contradiction', 'receipt_result_hash', 'receipt_units'];
/** 1F: an open dispute is read again this often, in case its webhook was lost. */
const DISPUTE_CHECK_S = 600;

/**
 * Fable fix A2: how far the seller's count (its furthest receipt the ledger holds) is past the buyer's own, which a
 * resume would take as the buyer's count: { ownUnits, sellerUnits, extraUnits }, or null when it is not past it.
 * 2B Task 4 fix round 2: a receipt stopped unsettled (receipt_units, receipt_result_hash: L.stopped) is one the ledger
 * holds too.
 */
function sellerCountGap(rec) {
  const L = rec && rec.ledger;
  if (!L || !L.acc || !L.own || !Number.isInteger(L.acc.units) || !Number.isInteger(L.own.units)) return null;
  const held = [...(Array.isArray(L.pending) ? L.pending : []), L.stopped];
  const sellerUnits = held.reduce((m, p) => (Number.isInteger(p && p.cumUnits) && p.cumUnits > m ? p.cumUnits : m), L.acc.units);
  const ownUnits = L.own.units;
  return sellerUnits > ownUnits ? { ownUnits, sellerUnits, extraUnits: sellerUnits - ownUnits } : null;
}
/** 1F: how long after the end the harness may still rate a contract; past it the review is sent unrated. */
const RATING_WINDOW_MS = 3_600_000;
const RATING_WINDOW_S = RATING_WINDOW_MS / 1000;

// ── 1F: what each call measured, in a record that never grows with the number of calls ──
const MEASURE_BUCKETS = 24;
/** calls, errors, timeouts, and time to first byte as a log-scale histogram: bucket i covers [2^i, 2^(i+1)) ms. */
function freshMeasure() {
  return { calls: 0, errors: 0, timeouts: 0, hist: new Array(MEASURE_BUCKETS).fill(0) };
}
/** One call: its outcome (ok | error | timeout), and its time to first byte when one arrived. */
function measureCall(m, { outcome, firstByteMs }) {
  m.calls += 1;
  if (outcome === 'timeout') m.timeouts += 1;
  else if (outcome === 'error') m.errors += 1;
  if (Number.isFinite(firstByteMs) && firstByteMs >= 0) {
    const i = firstByteMs < 1 ? 0 : Math.min(MEASURE_BUCKETS - 1, Math.floor(Math.log2(firstByteMs)));
    m.hist[i] += 1;
  }
  return m;
}
/** The review's numbers: the median and the 95th percentile are read as their bucket's upper bound. */
function measureSummary(m) {
  const total = m.hist.reduce((a, b) => a + b, 0);
  const at = (q) => {
    if (!total) return 0;
    const want = Math.ceil(q * total);
    let cum = 0;
    for (let i = 0; i < m.hist.length; i += 1) {
      cum += m.hist[i];
      if (cum >= want) return 2 ** (i + 1);
    }
    return 2 ** MEASURE_BUCKETS;
  };
  return { calls: m.calls, p50Ms: at(0.5), p95Ms: at(0.95), errors: m.errors, timeouts: m.timeouts };
}
const isTimeout = (e) => Boolean(e && (e.code === 'TIMEOUT' || e.statusCode === 408));
/** A renewal switch waits at most this long (seconds) for the predecessor's calls in flight to finish. */
const SWITCH_DRAIN_S = 180;
/** A contract's effective term end in seconds (R10: extensions included), or null before Junction41 has given one. */
function effectiveEnd(r) {
  const t = r && typeof r.termEnd === 'string' ? Date.parse(r.termEnd) : NaN;
  const add = (n) => (Number.isInteger(n) && n >= 0 ? n : 0);
  // 1F: paused time a dispute gave back moves the end as an extension does.
  return Number.isFinite(t) ? Math.floor(t / 1000) + add(r.extensionSeconds) + add(r.disputeSeconds) : null;
}
/**
 * Owner round: when a renewal takes over from its predecessor. Junction41 fixed the renewal's start when it activated
 * (R10, extensions and paused time given back included). Paused time given back to the predecessor after that does not
 * hold the switch (no time back once the renewal has started); an extension still does.
 */
function switchAt(succ, pred) {
  const end = effectiveEnd(pred);
  if (end === null) return null;
  const add = Number.isInteger(pred.disputeSeconds) && pred.disputeSeconds > 0 ? pred.disputeSeconds : 0;
  const start = succ && typeof succ.termStart === 'string' ? Date.parse(succ.termStart) : NaN;
  if (!Number.isFinite(start)) return end;
  const base = end - add;
  return Math.max(base, Math.min(end, Math.floor(start / 1000)));
}
/** Pauses another part of the dispatcher may ask for: the buyer canary check (1D Task 8, M5). */
const OUTSIDE_PAUSES = ['canary'];
// Task 11
const LIVE = ['active', 'paused', 'suspended'];
const END_REASONS = ['buyer', 'term'];
/** contract.low_credit: the verified balance below this share of the deposits (C4's 10%). */
const LOW_CREDIT_PCT = 10;
/** R4: an hour with more than this share of failed calls is an outage hour. */
const NOT_SERVED_PCT = 25;
const TOPUP_FIRST_TRIES = 3;
/** The deposit sums a receipt may imply are counted up to this many (top-ups may be credited in any order). */
const DEPOSIT_SUMS_MAX = 4096;
const FALLBACK_TOKENIZER = 'j41-utf8-4';
const CHECKPOINT_RE = /^J41-CONTRACT-CHECKPOINT\|v:1\|Nonce:([0-9a-f]{64})\|Seq:([0-9]{1,12})\|Units:([0-9]{1,15})\|Price:([0-9]{1,12}(?:\.[0-9]{1,8})?)\|Final:(0|1)\|Ts:([0-9]{1,12})$/;

const STATEMENT_RE = /^J41-CONTRACT-STATEMENT\|v:1\|Nonce:([0-9a-f]{64})\|Units:([0-9]{1,15})\|Price:([0-9]{1,12}(?:\.[0-9]{1,8})?)\|Balance:-?[0-9]{1,12}(?:\.[0-9]{1,8})?\|Ts:[0-9]{1,12}$/;

const sha256Hex = (b) => crypto.createHash('sha256').update(b).digest('hex');
const hex = (u8) => Buffer.from(u8).toString('hex');

function toSats(v) {
  const m = /^([0-9]{1,12})(?:\.([0-9]{1,8}))?$/.exec(String(v));
  if (!m) throw new Error(`Not an amount: ${String(v).slice(0, 24)}`);
  return BigInt(m[1]) * 100000000n + BigInt((m[2] || '').padEnd(8, '0'));
}
function fromSats(s) {
  const i = s / 100000000n;
  const f = s % 100000000n;
  return f === 0n ? `${i}` : `${i}.${f.toString().padStart(8, '0').replace(/0+$/, '')}`;
}
/** D2: the hire rule's 5%, rounded half up to the satoshi (as 1B's feeOf). */
const feeOf = (price) => fromSats((toSats(price) * 5n + 50n) / 100n);
const isAmount = (v) => { try { return toSats(v) > 0n; } catch { return false; } };

/** The barriers that take a checkpoint when they succeed: a checkpoint_required may join one of these (fix round 4). */
const TAKES_A_CHECKPOINT = new Set(['checkpoint', 'cosign']);
const NO_CALLS = new Set();
/**
 * 2B Task 4: the buyer's checkpoint barrier, per contract (fix rounds 2–4). One per engine; the engine's only copy of
 * these rules (test/contract-barrier-interleavings.test.js drives this function).
 *
 * A checkpoint, a co-signature or a resync is a barrier: one runs at a time per contract (exclusive), and no content
 * call goes out while one is set (enter waits, then checks and counts the call in flight with no await between the last
 * look and the count). A barrier first waits until the content calls in flight on its contract have settled, so the
 * totals it compares and signs are the ones both sides hold: none of the seller's is still on its way back.
 *
 * Fix round 4: that wait is bounded per call. Each call in flight carries a mark, waitedOut, false when it enters. A
 * barrier waits for every call in flight not marked (no call enters while it is set, so these are the calls that entered
 * before it), at most quietWaitMs from its own start. When the bound passes, every call still in flight is marked and
 * the barrier goes ahead; no later barrier waits for a marked call again. A marked call's late receipt is settled as any
 * other (leave, then the caller's settle).
 *
 * How each barrier is reached:
 *  - due:      a due checkpoint never waits: it is taken only with nothing in flight and no barrier set, else left to
 *              the next call (null);
 *  - joinAny:  a 402 joins the barrier set, if any (its checkpoint, or the next 402's proposal, covers this one), else
 *              takes its own;
 *  - required: a checkpoint_required joins only a barrier that takes a checkpoint, and counts it only when that barrier
 *              did take one; otherwise it takes its own. True when a checkpoint was taken for it.
 * A barrier's result is its fn's (true: a checkpoint taken); a barrier whose fn threw resolves null for those joined.
 */
function createCheckpointBarrier({
  quietWaitMs = QUIET_WAIT_MS, setTimer = setTimeout, clearTimer = clearTimeout, nowMs = () => Date.now(), log = () => {},
} = {}) {
  const set = new Map(); // nonce -> { kind, done }: the barrier set there; done resolves (never rejects) with its result
  const flights = new Map(); // nonce -> Set of { waitedOut }: the content calls in flight there
  const waiters = new Map(); // nonce -> wake(quiet): the barrier set there, while it waits for its calls
  const calls = (nonce) => flights.get(nonce) || NO_CALLS;
  /** A call in flight that a barrier still waits for: one not marked waited out. */
  const owed = (nonce) => {
    for (const c of calls(nonce)) if (!c.waitedOut) return true;
    return false;
  };

  /**
   * A content call goes out: it waits while a barrier is set, then check() (it may throw: the call does not go out)
   * and its count in flight, with no await between the last look and the count. Returns the call, for leave().
   */
  async function enter(nonce, check = () => {}) {
    while (set.has(nonce)) await set.get(nonce).done;
    check();
    const call = { waitedOut: false };
    if (!flights.has(nonce)) flights.set(nonce, new Set());
    flights.get(nonce).add(call);
    return call;
  }
  /**
   * A content call has settled or failed. The barrier waiting goes ahead once no call it waits for is left; it runs
   * only at its caller's next await, so the caller settles this call's receipt first (no await between).
   */
  function leave(nonce, call) {
    const s = flights.get(nonce);
    if (s) {
      s.delete(call);
      if (!s.size) flights.delete(nonce);
    }
    const wake = waiters.get(nonce);
    if (wake && !owed(nonce)) wake(true);
  }
  /** True once no call this barrier waits for is in flight; false when its bound passed first (those calls are marked). */
  function quiet(nonce) {
    if (!owed(nonce)) return Promise.resolve(true);
    return new Promise((resolve) => {
      let timer = null;
      const wake = (q) => {
        clearTimer(timer);
        if (waiters.get(nonce) === wake) waiters.delete(nonce);
        resolve(q);
      };
      timer = setTimer(() => {
        for (const c of calls(nonce)) c.waitedOut = true;
        wake(false);
      }, quietWaitMs);
      if (timer && timer.unref) timer.unref();
      waiters.set(nonce, wake);
    });
  }
  /** One barrier, after the one set (if any): it waits for its calls (bounded), then runs fn. */
  async function exclusive(nonce, kind, fn) {
    while (set.has(nonce)) await set.get(nonce).done;
    let done;
    set.set(nonce, { kind, done: new Promise((resolve) => { done = resolve; }) });
    let result = null;
    try {
      const t0 = nowMs();
      if (!(await quiet(nonce))) {
        log(`[contract] ${nonce.slice(0, 12)}… ${calls(nonce).size} call(s) still in flight after ${nowMs() - t0} ms (the bound is ${quietWaitMs} ms): the ${kind} goes ahead, and no later one waits for them`);
      }
      result = await fn();
      return result;
    } finally {
      set.delete(nonce);
      done(result);
    }
  }
  function joinAny(nonce, kind, fn) {
    const b = set.get(nonce);
    return b ? b.done.then(() => null) : exclusive(nonce, kind, fn);
  }
  async function required(nonce, fn) {
    const b = set.get(nonce);
    if (b && TAKES_A_CHECKPOINT.has(b.kind) && (await b.done) === true) return true;
    return (await exclusive(nonce, 'checkpoint', fn)) === true;
  }
  function due(nonce, fn) {
    return calls(nonce).size || set.has(nonce) ? Promise.resolve(null) : exclusive(nonce, 'checkpoint', fn);
  }
  return {
    enter, leave, exclusive, joinAny, required, due,
    /** The content calls in flight on a contract (waited out or not). */
    inFlight: (nonce) => calls(nonce).size,
    /** Whether a barrier is set on a contract. */
    isSet: (nonce) => set.has(nonce),
  };
}

/**
 * 2B final fix wave (M2): a checkpoint_required or a 402 signs nothing on a contract that is paused or no longer live
 * (an ended contract signs only its closing checkpoint, which never comes through here). One guard: the engine's
 * callAttempts and the interleaving model (test/contract-barrier-interleavings.test.js) both use this function.
 * @param {() => {paused?: any, state: string}} read - the contract's record as it is when the barrier runs fn
 * @param {() => Promise<any>} fn - what the barrier runs (a checkpoint or a co-signature)
 */
function signsUnlessStopped(read, fn) {
  return async () => {
    const r = read();
    return r.paused || !LIVE.includes(r.state) ? null : fn();
  };
}

/**
 * @param {object} o
 * @param {string} o.buyer - the buyer agent's i-address
 * @param {object} o.client - the agent's signed-in Junction41 client
 * @param {object} o.store - the agent's one contract store (shared with its seller runtime, if any)
 * @param {{checkIdentity: Function, checkSellerIntake: Function}} o.keyChecker
 * @param {{signMessage: Function}} o.signer - createBuyerContractSigner
 * @param {{send: Function, pending?: Function, unconfirmed?: Function, markPending?: Function}} o.wallet - the hire wallet path
 * @param {Function} o.emit - the dispatcher bus: emit(type, data)
 */
function createBuyerEngine({
  agentId, buyer, network, client, store, keyChecker, signer, wallet, emit = () => {}, log = () => {},
  now = () => Math.floor(Date.now() / 1000), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), random = crypto.randomBytes,
  // 1F: the clock each call's time to first byte is read from (ms).
  nowMs = () => Date.now(),
  // Owner round: whether this buyer's end-of-contract reviews are sent (config.toml [contracts] public_reviews).
  publicReviews = () => true,
  // 2B Task 4 fix round 2: QUIET_WAIT_MS (tests shorten it).
  quietWaitMs = QUIET_WAIT_MS,
  // Whether this account asks on its VerusID for Junction41's SovGuard on all that comes in when it buys (account-word.js): no contract has that.
  asksForSovguard = async () => false,
}) {
  const running = new Map();
  /** Renewals whose switch is being made (switchDue never runs one twice at once). */
  const switching = new Set();
  const wakers = new Map();
  let stopped = false;
  let started = false; // start() has run once in this process

  const mine = (r) => Boolean(r && r.role === 'buyer');
  function save(nonce, patch) {
    store.update(nonce, (r) => Object.assign(r, patch));
    store.flush();
  }
  function saveBeforePaying(nonce, patch) {
    store.update(nonce, (r) => Object.assign(r, patch));
    store.saveOnDisk(nonce);
  }

  const closing = new Map();
  const refusals = new Map();

  /** Sleep, cut short by a webhook for this contract (wake). */
  function nap(nonce, ms) {
    return new Promise((resolve) => {
      let set = wakers.get(nonce);
      if (!set) wakers.set(nonce, (set = new Set()));
      const done = () => { set.delete(done); resolve(); };
      set.add(done);
      Promise.resolve(sleep(ms)).then(done, done);
    }).then(() => { if (stopped) throw STOP; });
  }
  function wake(nonce) {
    for (const f of [...(wakers.get(nonce) || [])]) f();
  }

  /** A record of Junction41's seen: its state is stored, and re-emitted once per change. */
  function observe(nonce, c) {
    const rec = store.get(nonce);
    // R10: Junction41's term dates (a renewal starts at its predecessor's effective end; extensions move that end).
    if (c && typeof c.termEnd === 'string') {
      const ext = Number.isInteger(c.extensionSeconds) && c.extensionSeconds >= 0 ? c.extensionSeconds : 0;
      const ds = Number.isInteger(c.disputeSeconds) && c.disputeSeconds >= 0 ? c.disputeSeconds : 0;
      const start = typeof c.termStart === 'string' ? c.termStart : null;
      if (rec.termEnd !== c.termEnd || rec.extensionSeconds !== ext || rec.termStart !== start || (rec.disputeSeconds || 0) !== ds) {
        save(nonce, { termStart: start, termEnd: c.termEnd, extensionSeconds: ext, disputeSeconds: ds });
      }
    }
    // Settlement arrives after the end with the state still 'ended': read it before the unchanged-state return. Kept once,
    // as Junction41 gave it (settledAt and the refund it computed), so the owner's view can tell settling from settled.
    if (c && typeof c.settledAt === 'string' && c.settledAt && !rec.settledAt) {
      save(nonce, { settledAt: c.settledAt, refundOwed: typeof c.refundOwed === 'string' ? c.refundOwed : null });
    }
    if (!c || !STATES.has(c.state) || rec.state === c.state) return;
    const at = Math.floor(Date.parse(String(c.endedAt || '')) / 1000);
    save(nonce, c.state === 'ended' ? { state: c.state, endedAt: Number.isFinite(at) ? Math.min(now(), at) : now() }
      : { state: c.state, ...(c.state === 'active' && WOKEN_FROM.has(rec.state) ? { wokeAt: now() } : {}) });
    if (c.state === 'ended') dropEvidence(nonce); // owner round: no dispute can be opened once it has ended
    if (c.state === 'ended' && rec.step === 'done' && rec.outcome === 'active' && !store.get(nonce).settledAt) closeOut(nonce);
    const reason = c.state === 'refused' ? c.refuseReason : c.state === 'ended' ? c.endReason : c.state === 'suspended' ? c.suspendReason : null;
    emit(`contract.${c.state}`, { localId: nonce, contractId: rec.id || c.id || null, state: c.state, reason: reason || null });
  }

  /**
   * Wiring fix wave (audit 8): a contract as Junction41 holds it, read by the engine itself because a webhook may have been
   * missed: what the webhooks would have done is done. A pause kept here that Junction41 has not recorded stands.
   */
  async function seen(nonce, c) {
    if (!c) return;
    const was = store.get(nonce);
    observe(nonce, was.paused && c.state === 'active' ? { ...c, state: was.state } : c);
    const r = store.get(nonce);
    if (r.settledAt && !was.settledAt) {
      emit('contract.settled', { localId: nonce, contractId: r.id, state: r.state });
      await creditCarried(r);
      release(nonce);
    }
  }
  const reread = async (nonce) => seen(nonce, await client.getContract(store.get(nonce).id));
  /**
   * Wiring fix wave (audit 8): at start, every contract that was live, or ended and not settled, is read from Junction41:
   * the newest in one list, the others one by one; tried again (2 s doubling, at most 5 minutes) until each was read.
   */
  async function rereadAll() {
    const left = new Set(store.list().filter((r) => mine(r) && r.id && r.step === 'done' && r.outcome === 'active'
      && (LIVE.includes(r.state) || (r.state === 'ended' && !r.settledAt))).map((r) => r.nonce));
    let listed = false;
    for (let delay = POLL_MIN_MS; left.size;) {
      try {
        if (!listed) {
          for (const c of (await client.listContracts({ role: 'buyer', limit: 200 })) || []) {
            if (c && left.has(c.nonce)) { await seen(c.nonce, c); left.delete(c.nonce); }
          }
          listed = true;
        }
        for (const nonce of [...left]) {
          if (stopped) return;
          // Junction41 answers 120 of these a minute.
          if (left.size > 30) await nap('reread', REREAD_GAP_MS);
          try {
            await reread(nonce);
          } catch (e) {
            if (!(e && e.statusCode === 404)) throw e;
            log(`[contract] ${nonce.slice(0, 12)}… Junction41 has no such contract`);
          }
          left.delete(nonce);
        }
      } catch (e) {
        if (e === STOP) throw e;
        log(`[contract] contracts not read from Junction41 (${left.size} left): ${e && e.message}`);
        await nap('reread', delay);
        delay = Math.min(delay * 2, REPORT_MAX_MS);
      }
    }
  }
  /** The error a content call's caller gets: the contract is over when the relay said so and Junction41's record agrees. */
  async function overOr(nonce, e) {
    if (!relaySaysOver(e)) return e;
    try {
      await reread(nonce);
    } catch (x) {
      log(`[contract] ${nonce.slice(0, 12)}… ${e.code}, and not read from Junction41: ${x && x.message}`);
    }
    const { state } = store.get(nonce);
    return state === 'active' ? e : codeErr('not_active', `The contract is not active (${state})`, { stopped: true });
  }

  function release(nonce) {
    removeContractRecipient(nonce);
    store.eraseKeys(nonce);
    dropEvidence(nonce);
    chans.delete(nonce);
    askedState.delete(nonce);
    ownCalls.forget(nonce);
  }

  function finish(nonce, outcome, reason = null) {
    const rec = store.get(nonce);
    save(nonce, { step: outcome === 'active' ? 'done' : 'failed', outcome, outcomeReason: reason, finishedAt: now() });
    if (outcome !== 'active') release(nonce);
    if (reason) log(`[contract] ${nonce.slice(0, 12)}… ${outcome} (${reason})`);
    emit('contract.outcome', { localId: nonce, contractId: rec.id || null, outcome });
  }

  // ── check ──────────────────────────────────────────────────────────────────────────────────────────────────────
  /**
   * 2B Task 4: what a data contract is bought at: its dataset's record at Junction41 (GET /v1/datasets/:seller/:id),
   * never the listing's services row. The record must be this seller's, this dataset's and this listing's, and carry
   * terms whose hash is its contractTermsHash (the Terms the text signs; the receipts are checked at these terms).
   * {offer: {currency, termsHash, terms}} | {refuse: [outcome, reason]}; a lookup that fails is thrown (checked again).
   */
  async function dataOffer(rec) {
    let d;
    try {
      d = await client.getDataset(rec.seller, rec.datasetId);
    } catch (e) {
      if (e && (e.statusCode === 404 || e.code === 'DATASET_NOT_FOUND')) return { refuse: ['kind_not_available', 'dataset_not_for_sale'] };
      throw e;
    }
    if (!d || d.seller !== rec.seller || d.datasetId !== rec.datasetId) return { refuse: ['binding_mismatch', 'dataset'] };
    if (d.serviceId !== rec.listing) return { refuse: ['binding_mismatch', 'listing'] };
    if (d.contractTerms === null || d.contractTerms === undefined || !d.contractTermsHash) return { refuse: ['kind_not_available', 'terms_unavailable'] };
    const terms = parseContractTerms(d.contractTerms, 'data');
    if (!terms || termsHashOf(terms) !== d.contractTermsHash) return { refuse: ['binding_mismatch', 'terms_hash'] };
    return { offer: { currency: datasetCurrency(d), termsHash: d.contractTermsHash, terms } };
  }

  async function stepCheck(nonce, recIn) {
    let rec = recIn;
    const kind = kindOf(rec);
    const svc = await client.getService(rec.listing);
    if (!svc) return finish(nonce, 'kind_not_available', 'no_listing');
    // Junction41 takes the seller from the listing; the intake key is checked for, and wrapped to, rec.seller.
    if (svc.verusId !== rec.seller) return finish(nonce, 'binding_mismatch', 'seller');
    // It takes the kind from the listing too: a data contract is bought on a dataset listing, a model one on a model listing.
    if ((KIND_OF_SERVICE[svc.serviceType || 'agent'] || 'agent') !== kind) return finish(nonce, 'kind_not_available');
    if (svc.sovguard === true || rec.sovguard === true) return finish(nonce, 'sovguard_v2_unavailable');
    if (await asksForSovguard()) return finish(nonce, 'sovguard_v2_unavailable', 'account');
    let offer = { currency: svc.currency, termsHash: svc.termsHash, terms: svc.contractTerms || {} };
    if (kind === 'data') {
      const d = await dataOffer(rec);
      if (d.refuse) return finish(nonce, ...d.refuse);
      offer = d.offer;
    }
    if (!NATIVE.has(String(offer.currency))) return finish(nonce, 'gate_refused', 'currency_unsupported');
    if (!HEX64.test(String(offer.termsHash || ''))) return finish(nonce, 'binding_mismatch', 'terms_hash');
    if (rec.bindFromCatalog && !rec.binding.termsHash) {
      save(nonce, { binding: { ...rec.binding, termsHash: offer.termsHash } });
      rec = store.get(nonce);
    }
    if (offer.termsHash !== rec.binding.termsHash) return finish(nonce, 'binding_mismatch', 'terms_hash');
    const { terms } = offer;
    if (!Array.isArray(terms.modes) || !terms.modes.includes(rec.mode)) return finish(nonce, 'kind_not_available', 'mode_not_offered');
    let price = rec.deposit;
    if (rec.mode === 'pass') {
      const option = (terms.termOptions || []).find((o) => o && o.days === rec.term);
      price = option ? option.passPrice : null;
    } else if (price == null) {
      price = terms.minDeposit;
    }
    if (!isAmount(price)) return finish(nonce, 'kind_not_available', 'no_price');
    price = fromSats(toSats(price));
    const fee = feeOf(price);
    if (toSats(price) + toSats(fee) > toSats(rec.budget)) return finish(nonce, 'gate_refused', 'budget_below_first_payment');

    const intake = chainAnswered(await keyChecker.checkSellerIntake(rec.seller));
    if (intake.ok !== true) return finish(nonce, 'keycheck_failed', intake.reason || 'unchecked');

    const sealSeed = random(32);
    const kGrant = random(32);
    const sigSeed = random(32);
    const relayToken = random(32);
    const buyerSeal = await generateSealKeys(new Uint8Array(sealSeed), { fromIAddr: buyer, toIAddr: rec.seller, index: 0 });
    const intakeWrap = encodeWrap(await wrapSecret(new Uint8Array(kGrant), intake.pub, {
      jobRef: nonce, senderIAddr: buyer, recipientIAddr: rec.seller, recipientKeyId: intake.pub.keyId, purpose: 'contract-intake',
    }));
    for (const [name, bytes] of [['sealSeed', sealSeed], ['kGrant', kGrant], ['buyerSigSk', sigSeed], ['relayToken', relayToken]]) {
      store.setKey(nonce, name, bytes);
    }
    save(nonce, {
      step: 'sign', price, fee, currency: offer.currency, terms, buyerKey: encodeSealPublicKey(buyerSeal.pub), buyerKeyId: hex(buyerSeal.pub.keyId),
      buyerSigPk: hex(ed25519.getPublicKey(new Uint8Array(sigSeed))), relayHash: sha256Hex(relayToken), intakeWrap, intakeEpoch: intake.epoch,
    });
  }

  /** A key check's answer; one the chain did not give is thrown, so the step is tried again until its deadline (run). */
  function chainAnswered(who) {
    const reason = !who || typeof who !== 'object' ? 'identity_unchecked' : who.ok === true ? null : who.reason;
    if (reason !== null && CHAIN_UNANSWERED.has(reason)) throw codeErr('chain_unanswered', `the chain check gave no answer (${reason})`, { reason });
    return who;
  }

  // ── sign ───────────────────────────────────────────────────────────────────────────────────────────────────────
  /** Is this address the seller's? The approved one is one that Junction41 named, so the Verus node is asked all the same. One that somebody runs for its owner isn't paid at its own. */
  async function isSellers(rec, pay) {
    if (!chainAnswered(await keyChecker.checkOwnPay(rec.seller)).ok) return false;
    if (pay === rec.seller) return true;
    const who = chainAnswered(await keyChecker.checkIdentity(rec.seller));
    return who.ok === true && Array.isArray(who.state.primaryaddresses) && payableAddresses(rec.seller, who.state).includes(pay);
  }

  /** This contract as Junction41 holds it, found by its nonce among the buyer's newest contracts (null: not there). */
  async function findPosted(nonce) {
    const list = await client.listContracts({ role: 'buyer', limit: 200 });
    return (Array.isArray(list) ? list : []).find((x) => x && x.nonce === nonce) || null;
  }

  async function stepSign(nonce, rec) {
    if (rec.posting && rec.text) {
      // Review M1: an earlier post may have landed (its answer lost, or a restart before it was noted). It is found and
      // kept with the text it carried (the one the seller signs against), never re-signed with a new Ts.
      const found = await findPosted(nonce);
      if (found) {
        save(nonce, { step: 'posted', id: found.id, postedAt: now(), posting: false, state: 'requested' });
        observe(nonce, found);
        return undefined;
      }
    }
    // Begun while this mode was sold, and not at Junction41: nothing is signed for it now.
    if (!modeSold(rec.mode)) return finish(nonce, 'kind_not_available', 'mode_not_sold');
    // Wiring fix wave (audit 7): the same text again while its Ts is taken, so a first post that lands after all (its answer
    // timed out) is this one, and the seller's accept names it.
    const ts = rec.posting && Number.isInteger(rec.postTs) && now() - rec.postTs < REPOST_WITHIN_S ? rec.postTs : now();
    // 2B Task 4: a data contract names its dataset (Junction41 refuses one without, and a model one with).
    const kind = kindOf(rec);
    const dataset = kind === 'data' ? rec.datasetId : null;
    const fields = {
      nonce, listing: rec.listing, ...(dataset ? { dataset } : {}), mode: rec.mode, ...(rec.term != null ? { term: rec.term } : {}),
      ...(rec.mode !== 'pass' ? { price: rec.price } : {}), buyerKey: rec.buyerKeyId, buyerSig: sha256Hex(Buffer.from(rec.buyerSigPk, 'hex')),
      relay: rec.relayHash, wrap: wrapHash(rec.intakeWrap), sgToBuyer: 'off', sgToSeller: 'off', sgEpoch: 0,
      ...(rec.pred ? { pred: rec.pred } : {}), carry: rec.carry || '0', ts,
    };
    let server;
    try {
      server = await client.getContractText(fields);
    } catch (e) {
      // 2B Task 4: the dataset withdrawn, or its terms gone, since the check. Junction41's answer is final, not a lapse
      // to try again for 15 minutes; anything else is (the step runs again).
      if (e && saysNotSold(e.code)) return finish(nonce, 'kind_not_available', 'mode_not_sold');
      if (dataset && e && e.code === 'DATASET_NOT_AVAILABLE') return finish(nonce, 'kind_not_available', 'dataset_not_for_sale');
      if (dataset && e && e.code === 'terms_unavailable') return finish(nonce, 'kind_not_available', 'terms_unavailable');
      throw e;
    }
    if (!server || server.termsHash !== rec.binding.termsHash) return finish(nonce, 'binding_mismatch', 'pay_or_terms');
    if (!(await isSellers(rec, server.payAddress))) return finish(nonce, 'wrong_address', 'pay_address');
    if (rec.binding.payAddress && server.payAddress !== rec.binding.payAddress) return finish(nonce, 'binding_mismatch', 'pay_or_terms');
    // Every payment of this contract sends its fee there. The amount is worked out here (feeOf).
    const badFee = toSats(rec.fee) > 0n ? feeAddressProblem(server.feeAddress) : null;
    if (badFee) {
      log(`[contract] ${nonce.slice(0, 12)}… not signed: ${badFee}`);
      return finish(nonce, 'wrong_address', 'fee_address');
    }
    let text;
    try {
      text = buildContractText({
        nonce, buyer, seller: rec.seller, listing: rec.listing, dataset, kind, mode: rec.mode, term: rec.term ?? null,
        termsHash: rec.binding.termsHash, price: rec.price, currency: rec.currency, pay: server.payAddress, fee: rec.fee,
        feePay: server.feeAddress, buyerKey: rec.buyerKeyId, buyerSig: fields.buyerSig, relay: rec.relayHash, wrap: fields.wrap,
        sgToBuyer: false, sgToSeller: false, sgEpoch: 0, pred: rec.pred || null, carry: rec.carry || '0', ts,
      });
    } catch {
      return finish(nonce, 'binding_mismatch', 'unbuildable');
    }
    // R3: the buyer signs the text it built itself; Junction41's must be the same, byte for byte.
    if (server.text !== text) return finish(nonce, 'binding_mismatch', 'text_mismatch');
    const signature = await signer.signMessage(text);
    // R11: approving allows the bound pay address for this contract only, until it settles or dies.
    allowContractRecipient(nonce, server.payAddress, rec.seller);
    save(nonce, { text, pay: server.payAddress, feePay: server.feeAddress, sgEpoch: 0, posting: true, postTs: ts });
    let c;
    try {
      c = await client.requestContract({ fields, text, signature, buyerKey: rec.buyerKey, buyerSigPk: rec.buyerSigPk, intakeWrap: rec.intakeWrap });
    } catch (e) {
      const code = e && e.code;
      if (code === 'CONTRACT_NONCE_TAKEN') {
        // An earlier post landed before a restart: find it.
        c = await findPosted(nonce);
        if (!c) return finish(nonce, 'seller_unavailable', 'request_lost');
      } else if (code === 'CONTRACT_TS_STALE') {
        save(nonce, { postTs: null });
        return undefined; // the next pass builds a fresh Ts
      } else if (saysNotSold(code)) {
        return finish(nonce, 'kind_not_available', 'mode_not_sold');
      } else if (code === 'kind_not_available' || code === 'sovguard_v2_unavailable') {
        return finish(nonce, code);
      } else if (code === 'CONTRACT_TEXT_MISMATCH' || code === 'CONTRACT_KEY_MISMATCH' || code === 'CONTRACT_WRAP_MISMATCH') {
        return finish(nonce, 'binding_mismatch', code);
      } else if (e && e.statusCode >= 400 && e.statusCode < 500 && !NOT_FINAL_STATUS.has(e.statusCode)) {
        // A timeout (the SDK's 408) or a dropped session says nothing of the request: it is looked up by its nonce on the
        // next pass, before anything is posted again.
        return finish(nonce, 'seller_unavailable', code || `http_${e.statusCode}`);
      } else {
        throw e;
      }
    }
    save(nonce, { step: 'posted', id: c.id, postedAt: now(), posting: false, state: 'requested' });
    observe(nonce, c);
  }

  // ── posted: wait for the answer ────────────────────────────────────────────────────────────────────────────────
  async function stepWaitAccept(nonce, rec) {
    let delay = POLL_MIN_MS;
    // The last moment the contract was known not to be accepted: the time to pay is counted from it.
    let unaccepted = rec.postedAt;
    for (;;) {
      let c = null;
      const asked = now();
      try { c = await client.getContract(rec.id); } catch (e) { log(`[contract] ${nonce.slice(0, 12)}… poll: ${e.message}`); }
      if (c) {
        observe(nonce, c);
        if (c.state === 'refused') {
          const r = c.refuseReason;
          return finish(nonce, r === 'seller_full' ? 'seller_full' : r === 'seller_unavailable' ? 'seller_unavailable' : 'seller_refused', r || null);
        }
        if (c.state === 'expired_unpaid') return finish(nonce, 'expired_unpaid');
        if (c.state !== 'requested') {
          const at = Math.floor(Date.parse(String(c.acceptedAt || '')) / 1000);
          return save(nonce, { step: 'accepted', payBy: Math.min(now(), Math.max(unaccepted, Number.isFinite(at) ? at : 0)) + PAY_WITHIN_S });
        }
        unaccepted = asked;
      }
      if (now() >= rec.postedAt + ACCEPT_WAIT_S) return finish(nonce, 'seller_unavailable', 'no_answer');
      await nap(nonce, delay);
      delay = Math.min(delay * 2, POLL_MAX_MS);
    }
  }

  // ── accepted: verify, then open s ──────────────────────────────────────────────────────────────────────────────
  /** I2: null when the accept is the seller's own answer to this text; else the failed check. */
  async function badAccept(nonce, rec, c) {
    if (!c || typeof c.sellerText !== 'string' || typeof c.sellerSignature !== 'string' || typeof c.acceptWrap !== 'string'
      || !HEX64.test(String(c.sellerSigPk || ''))) return 'accept_missing';
    const who = chainAnswered(await keyChecker.checkIdentity(rec.seller));
    if (who.ok !== true) return who.reason || 'identity_refused';
    if (!verifyIdentitySig(who.state, c.sellerText, c.sellerSignature, 'signmessage', { signerIAddress: rec.seller, network })) return 'bad_signature';
    const m = ACCEPT_RE.exec(c.sellerText);
    if (!m) return 'accept_text';
    if (m[1] !== nonce) return 'nonce';
    if (m[2] !== contractRef(rec.text)) return 'ref';
    if (m[3] !== sha256Hex(Buffer.from(c.sellerSigPk, 'hex'))) return 'seller_sig';
    let swrap = null;
    try { decodeWrap(c.acceptWrap); swrap = wrapHash(c.acceptWrap); } catch { /* refused below */ }
    if (swrap !== m[4]) return 'swrap';
    if (m[5] !== 'off' || Number(m[6]) !== rec.sgEpoch) return 'sg_to_seller';
    return null;
  }

  async function stepVerify(nonce, rec) {
    const c = await client.getContract(rec.id);
    observe(nonce, c);
    if (c && (c.state === 'expired_unpaid' || c.state === 'ended')) return finish(nonce, 'expired_unpaid', 'not_paid_in_time');
    const bad = await badAccept(nonce, rec, c);
    if (bad) return finish(nonce, 'seller_refused', bad);
    const keys = await generateSealKeys(new Uint8Array(store.key(nonce, 'sealSeed')), { fromIAddr: buyer, toIAddr: rec.seller, index: 0 });
    let s;
    try {
      s = await unwrapSecret(decodeWrap(c.acceptWrap), keys, {
        jobRef: nonce, senderIAddr: rec.seller, recipientIAddr: buyer, recipientKeyId: keys.pub.keyId, purpose: 'contract-accept',
      });
    } catch {
      return finish(nonce, 'seller_refused', 'accept_wrap_unopenable');
    }
    const ref = contractRef(rec.text);
    const kContract = deriveContractKey({ kGrant: new Uint8Array(store.key(nonce, 'kGrant')), s, contractNonce: nonce, ref });
    store.setKey(nonce, 'kContract', kContract);
    store.dropKey(nonce, 'kGrant');
    store.dropKey(nonce, 'sealSeed');
    save(nonce, { step: 'pay', ref, sellerSigPk: c.sellerSigPk, acceptedAt: now() });
  }

  // ── pay ────────────────────────────────────────────────────────────────────────────────────────────────────────
  /**
   * A first payment that may have gone out and that nothing names: the contract keeps its keys and waits in
   * pay_unknown for the owner, who checks the wallet and settles it (settlePayment): its txid, or not sent.
   * `recorded`: whether the possible send is already counted against the budget.
   */
  function holdUnknown(nonce, outlay, { recorded, why, refused = null, txid = null }) {
    const rec = store.get(nonce);
    // `txid`: the transaction it went out as, when Junction41 refused that one.
    const payUnknown = { at: now(), amount: fromSats(outlay), to: rec.pay, recorded, why, refused, ...(txid ? { txid } : {}) };
    save(nonce, { step: 'pay_unknown', txid: null, payUnknown });
    log(`[contract] ${nonce.slice(0, 12)}… a payment of ${payUnknown.amount} to ${rec.pay} ${txid ? `is not credited: Junction41 refused ${txid} (${refused})` : 'may be live with no transaction id'}: check the wallet, then settle it (approvals list)`);
    emit('contract.payment_unknown', { localId: nonce, contractId: rec.id || null, kind: 'initial', amount: payUnknown.amount, to: rec.pay });
  }

  /** Wiring fix wave (audit 6): nothing is sent to a contract Junction41 has dropped, or is about to. True when it is over. */
  function payOver(nonce) {
    const r = store.get(nonce);
    if (['expired_unpaid', 'refused', 'ended'].includes(r.state)) finish(nonce, 'expired_unpaid', 'not_paid_in_time');
    else if (now() < (r.payBy ?? r.acceptedAt + PAY_WITHIN_S)) return false;
    else if (r.payHeld) finish(nonce, 'gate_refused', 'wallet_pending');
    else finish(nonce, 'expired_unpaid', 'not_paid_in_time');
    return true;
  }
  /** The payment waits for the wallet, and is tried again until its time to pay is over. */
  async function payLater(nonce, why) {
    if (!store.get(nonce).payHeld) { save(nonce, { payHeld: true }); log(`[contract] ${nonce.slice(0, 12)}… not paid yet: ${why}`); }
    await nap(nonce, POLL_MIN_MS * 5);
  }
  const CHANGE_UNCONFIRMED = 'the wallet\'s money is in the change of its last payment, which is unconfirmed';
  /** M2: the purchases this run found no money for, while the last payment's change was unconfirmed. */
  const dry = new Set();
  /** M2: whether the wallet says that its last payment is unconfirmed. One that cannot say is taken to be short. */
  async function changeUnconfirmed() {
    try { return typeof wallet.unconfirmed === 'function' && (await wallet.unconfirmed()) === true; } catch { return false; }
  }

  async function stepPay(nonce, rec) {
    if (rec.payIntent) {
      // The send may have gone out before a restart: it is never sent twice (C3). The owner settles it.
      return holdUnknown(nonce, toSats(rec.price) + toSats(rec.fee), { recorded: false, why: 'restart' });
    }
    if (payOver(nonce)) return undefined;
    // Wiring fix wave (audit 2): the wallet's pending spend is settled against the chain by cli.js, so it is awaited; a wallet
    // that cannot say holds the payment as one that says yes does.
    let held = null;
    try {
      const plan = planHirePayment({ pending: typeof wallet.pending === 'function' ? await wallet.pending() : null, now: Date.now() });
      if (!plan.ok) held = plan.reason;
    } catch (e) {
      held = `the wallet's pending spend is not known (${e && e.message})`;
    }
    if (held === null && dry.has(nonce)) {
      if (await changeUnconfirmed()) held = CHANGE_UNCONFIRMED;
      else dry.delete(nonce);
    }
    // W3 (M7): the wallet's answer can take a while: a stop, an expiry or the deadline may have come meanwhile. From here to
    // the send nothing is awaited.
    if (stopped) throw STOP;
    if (payOver(nonce)) return undefined;
    if (held !== null) return payLater(nonce, held);
    const outlay = toSats(rec.price) + toSats(rec.fee);
    const g = gateExternalSend({
      kind: 'contract_initial', jobId: nonce, toAddress: rec.pay, amount: fromSats(outlay), amountSats: Number(outlay), jobPrice: Number(rec.budget),
    });
    if (!g.allowed) return finish(nonce, 'gate_refused', g.reason);
    const outputs = [{ address: rec.pay, amount: Number(rec.price) }];
    if (toSats(rec.fee) > 0n) outputs.push({ address: rec.feePay, amount: Number(rec.fee) });
    const unsent = () => giveBackSend({ kind: 'contract_initial', jobId: nonce });
    try { saveBeforePaying(nonce, { payIntent: { at: now(), outputs } }); } catch (e) { unsent(); throw e; }
    let sent;
    try {
      sent = sendOutcome(await wallet.send(outputs), null);
    } catch (e) {
      sent = sendOutcome(null, e);
      if (!sent) {
        unsent();
        // Nothing was sent. W3 (M2): a wallet whose money is all in the change of its last payment has it again once that
        // confirms: the payment waits, as for a pending spend.
        if (!coinsWait(e) && (!isFundingFailure(e) || !(await changeUnconfirmed()))) return finish(nonce, 'gate_refused', `wallet: ${String(e && e.message).slice(0, 80)}`);
        dry.add(nonce);
        save(nonce, { payIntent: null });
        return payLater(nonce, CHANGE_UNCONFIRMED);
      }
      log(`[contract] ${nonce.slice(0, 12)}… the payment of ${fromSats(outlay)} to ${rec.pay} may have been broadcast (${String(e.message).slice(0, 80)})`);
    }
    if (!sent.txid) {
      // It may be live and nothing names it: counted against the budget, never sent again; the owner settles it.
      try { recordSendOutcome({ kind: 'contract_initial', jobId: nonce, toAddress: rec.pay, amount: fromSats(outlay), amountSats: Number(outlay), txid: null }); } catch (e) { log(`[contract] ledger: ${e.message}`); }
      return holdUnknown(nonce, outlay, { recorded: true, why: 'no_txid' });
    }
    const txid = sent.txid;
    save(nonce, { step: 'paid', txid, paidAt: now() });
    try { recordSendOutcome({ kind: 'contract_initial', jobId: nonce, toAddress: rec.pay, amount: fromSats(outlay), amountSats: Number(outlay), txid }); } catch (e) { log(`[contract] ledger: ${e.message}`); }
    if (typeof wallet.markPending === 'function') wallet.markPending({ txid, at: Date.now(), kind: 'contract-pay', amount: Number(fromSats(outlay)) });
  }

  // ── paid: report (C3) ──────────────────────────────────────────────────────────────────────────────────────────
  /**
   * Wiring fix wave (audit 5, 6): until Junction41 takes the payment, files its refund, or refuses it for good (then the
   * owner has it, with its transaction). A payment it has not seen confirmed is recorded while the contract is alive, and
   * credited when it confirms; on one that expired it is recorded nowhere, so it is reported again until the refund is filed.
   */
  async function stepReport(nonce) {
    let delay = POLL_MIN_MS;
    for (;;) {
      const rec = store.get(nonce);
      if (rec.step !== 'paid') return undefined; // the owner settled it meanwhile
      const { txid } = rec;
      const same = () => { const r = store.get(nonce); return r.step === 'paid' && r.txid === txid; };
      let answer = null;
      try {
        const c = await client.reportContractPayment(rec.id, { txid, kind: 'initial' });
        if (!same()) continue;
        observe(nonce, c);
        const st = reportStatus(c);
        const dead = Boolean(c) && !AWAITS_IN.includes(c.state);
        if (st === 'refund_filed' || (dead && st !== AWAITING)) {
          save(nonce, { reportedAt: now() });
          return finish(nonce, 'expired_unpaid', st);
        }
        if (!dead) return save(nonce, { step: 'reported', reportedAt: now() });
        answer = AWAITING;
      } catch (e) {
        if (e === STOP) throw e;
        if (!same()) continue;
        answer = String((e && (e.code || e.message)) || 'error').slice(0, 80);
        const taken = e && e.code === 'TXID_ALREADY_USED';
        if (taken && rec.txidBy !== 'owner') {
          return rec.state === 'expired_unpaid' ? finish(nonce, 'expired_unpaid') : save(nonce, { step: 'reported', reportedAt: now() });
        }
        if (taken || paymentRefused(e)) {
          const p = rec.payUnknown || {};
          return holdUnknown(nonce, toSats(p.amount || fromSats(toSats(rec.price) + toSats(rec.fee))), { recorded: p.recorded !== false, why: p.why || 'refused', refused: answer, txid });
        }
        log(`[contract] ${nonce.slice(0, 12)}… payment report: ${e && e.message}`);
      }
      save(nonce, { reportError: answer, reportAttempts: (rec.reportAttempts || 0) + 1 });
      await nap(nonce, delay);
      delay = Math.min(delay * 2, REPORT_MAX_MS);
    }
  }

  // ── reported: wait for activation ──────────────────────────────────────────────────────────────────────────────
  async function stepWaitActive(nonce) {
    let delay = POLL_MIN_MS;
    for (;;) {
      const rec = store.get(nonce);
      if (rec.state && rec.state !== 'accepted' && rec.state !== 'requested') {
        const outcome = rec.state === 'expired_unpaid' || rec.state === 'refused' ? 'expired_unpaid' : 'active';
        // Wiring fix wave (audit 6): the payment reported did not confirm in time. It may still: reported again, until
        // Junction41 files its refund.
        if (outcome === 'expired_unpaid') return save(nonce, { step: 'paid', reportError: 'expired_unpaid', reportAttempts: 0 });
        // Task 11: a renewal that went live ends its predecessor (the switch); a restart finishes it at start.
        if (outcome === 'active' && rec.pred) save(nonce, { switchPending: true });
        finish(nonce, outcome);
        if (outcome === 'active' && rec.pred) await switchDue();
        return undefined;
      }
      await nap(nonce, delay);
      delay = Math.min(delay * 2, POLL_MAX_MS);
      try { observe(nonce, await client.getContract(rec.id)); } catch (e) { log(`[contract] ${nonce.slice(0, 12)}… poll: ${e.message}`); }
    }
  }

  const STEPS = { check: stepCheck, sign: stepSign, posted: stepWaitAccept, accepted: stepVerify, pay: stepPay, paid: stepReport, reported: stepWaitActive };
  /** Steps before any money: a process stuck here for 15 minutes ends seller_unavailable. */
  const BEFORE_MONEY = new Set(['check', 'sign', 'posted', 'accepted']);

  async function run(nonce) {
    let delay = POLL_MIN_MS;
    for (;;) {
      if (stopped) return null;
      const rec = store.get(nonce);
      const step = STEPS[rec.step];
      if (!step) return rec.outcome;
      try {
        await step(nonce, rec);
        delay = POLL_MIN_MS;
      } catch (e) {
        if (e === STOP) return null;
        log(`[contract] ${nonce.slice(0, 12)}… ${rec.step}: ${e && e.message}`);
        // An accepted contract has its own deadline, the time to pay. Wiring fix wave (audit 7): a chain source that gave no
        // answer until then is why, not the seller.
        const until = rec.step === 'accepted' && Number.isInteger(rec.payBy) ? rec.payBy : rec.createdAt + ACCEPT_WAIT_S + 60;
        if (BEFORE_MONEY.has(rec.step) && now() >= until) {
          if (e && e.code === 'chain_unanswered') finish(nonce, 'keycheck_failed', e.reason);
          else finish(nonce, rec.step === 'accepted' ? 'expired_unpaid' : 'seller_unavailable', 'unreachable');
          continue;
        }
        try { await nap(nonce, delay); } catch (e2) { if (e2 === STOP) return null; throw e2; }
        delay = Math.min(delay * 2, POLL_MAX_MS);
      }
    }
  }

  function launch(nonce) {
    if (running.has(nonce)) return running.get(nonce);
    // Registered now (whenDone follows it at once); started on the next turn of the event loop, so whoever asked
    // (the harness API) has its answer written before the first step's key work takes the CPU.
    const p = new Promise((started) => setImmediate(started)).then(() => run(nonce)).catch((e) => {
      log(`[contract] ${nonce.slice(0, 12)}… stopped on an error: ${e && e.message}`);
      return null;
    }).finally(() => running.delete(nonce));
    running.set(nonce, p);
    return p;
  }

  function requestContract(o = {}) {
    if (o.localId !== undefined) {
      if (!HEX64.test(String(o.localId))) throw new Error('A localId is the contract nonce: 64 lowercase hex');
      if (store.has(o.localId)) {
        if (!mine(store.get(o.localId))) throw new Error('That localId is not a buyer contract');
        if (STEPS[store.get(o.localId).step]) launch(o.localId);
        return { localId: o.localId };
      }
    }
    if (!I_ADDR.test(String(o.seller || ''))) throw new Error('requestContract: seller is an i-address');
    if (typeof o.listingId !== 'string' || !o.listingId) throw new Error('requestContract: listingId is required');
    if (!MODES.includes(o.mode)) throw new Error(`requestContract: mode is one of ${MODES.join(', ')}`);
    // Only a new purchase or renewal is held to what is sold now (contract-modes.js): one already stored was found above.
    if (!modeSold(o.mode)) throw modeNotSold();
    // 2B Task 4: the kind (default model) and, for data, the one dataset of the seller's catalog it is bought on.
    const kind = o.kind === undefined ? 'model' : o.kind;
    if (!BUYABLE_KINDS.includes(kind)) throw new Error('requestContract: kind is model or data');
    // "-" is the contract text's "no dataset" (Dataset:-): the constrained signer never signs a data text saying it.
    if (kind === 'data' && (typeof o.datasetId !== 'string' || !DATASET_ID_RE.test(o.datasetId) || o.datasetId === '-')) {
      throw new Error('requestContract: a data contract names its dataset (datasetId)');
    }
    if (kind === 'model' && o.datasetId !== undefined && o.datasetId !== null) throw new Error('requestContract: only a data contract names a dataset');
    const term = o.mode === 'per_request' ? null : Number(o.term);
    if (term !== null && !(Number.isInteger(term) && term >= 1 && term <= 365)) throw new Error('requestContract: term is 1–365 days');
    if (!isAmount(o.budget)) throw new Error('requestContract: budget is a positive amount');
    if (o.deposit !== undefined && !isAmount(o.deposit)) throw new Error('requestContract: deposit is a positive amount');
    const b = o.binding || {};
    // payAddress null: the catalog names none, and the payment rule decides at sign (the seller's i-address or a
    // primary address on chain); the termsHash stays bound (1D Task 3 ruling).
    const payOk = b.payAddress === null || (typeof b.payAddress === 'string' && b.payAddress !== '');
    if (o.binding !== undefined && (!HEX64.test(String(b.termsHash || '')) || !payOk)) {
      throw new Error('requestContract: binding is {termsHash, payAddress (or null)}');
    }
    const nonce = o.localId || hex(random(32));
    store.create(nonce, {
      role: 'buyer', agentId: agentId || null, buyer, seller: o.seller, listing: o.listingId, kind, datasetId: kind === 'data' ? o.datasetId : null, mode: o.mode, term,
      budget: fromSats(toSats(o.budget)), deposit: o.deposit === undefined ? null : o.deposit, sovguard: o.sovguard === true,
      // I7: the approval's binding, or (none given) the catalog's termsHash read at check and the payment rule.
      binding: o.binding ? { termsHash: b.termsHash, payAddress: b.payAddress } : { termsHash: null, payAddress: null },
      bindFromCatalog: !o.binding, step: 'check', state: null, outcome: null, createdAt: now(),
      pred: o.pred || null, carry: o.carry === 'all' ? 'all' : '0',
    });
    launch(nonce);
    return { localId: nonce };
  }

  /** A contract.* webhook: re-emitted on the bus, and it cuts short a process's wait. */
  async function onContractEvent(type, id) {
    const rec = store.list().find((r) => mine(r) && r.id === id);
    if (!rec) return { ok: false, reason: 'not_ours' };
    const state = String(type).replace(/^contract\./, '');
    if (type === 'contract.disputed' || type === 'contract.dispute_resolved') {
      await refreshDispute(rec.nonce); // 1F: the finding is read from Junction41; it is emitted once, when it lands
    } else if (STATES.has(state)) {
      observe(rec.nonce, { id, state });
    } else {
      emit(type, { localId: rec.nonce, contractId: id, state: rec.state });
    }
    // An extension moves the effective term end (R10: the renewal switch waits for it), and a settlement brings settledAt and
    // the refund: read the record.
    if (type === 'contract.extended' || type === 'contract.settled') {
      try { observe(rec.nonce, await client.getContract(id)); } catch (e) { log(`[contract] ${rec.nonce.slice(0, 12)}… term: ${e.message}`); }
    }
    if (type === 'contract.settled') await creditCarried(store.get(rec.nonce));
    if (CLOSING.has(type) && !STEPS[store.get(rec.nonce).step]) release(rec.nonce);
    wake(rec.nonce);
    return { ok: true };
  }

  // ── Task 10: sealed calls, receipts, the ledger and pause ──────────────────────────────────────────────────────
  const chans = new Map();
  /**
   * 2B Task 4 fix rounds 2–4: the checkpoint barrier, per contract (createCheckpointBarrier): a checkpoint, a co-signature
   * or a resync runs one at a time per contract, after the content calls in flight there have settled (each call waited
   * for at most quietWaitMs once), and no content call goes out meanwhile.
   */
  const bar = createCheckpointBarrier({ quietWaitMs, log });
  const codeErr = (code, message, extra = {}) => Object.assign(new Error(message || code), { code }, extra);
  /** A report Junction41 will refuse again as it stands (a 4xx that is not a rate limit, a state to wait for, or a stale Ts). */
  const refusedForGood = (e) => Boolean(e && e.statusCode >= 400 && e.statusCode < 500 && e.statusCode !== 429 && !['CONTRACT_STATE', 'CONTRACT_TS_STALE'].includes(e.code));

  function resolveId(contractId) {
    const s = String(contractId || '');
    if (HEX64.test(s) && store.has(s) && mine(store.get(s))) return s;
    const r = store.list().find((x) => mine(x) && x.id === s);
    if (!r) throw codeErr('unknown_contract', `No buyer contract ${s.slice(0, 12)}`);
    return r.nonce;
  }

  function freshLedger() {
    return { acc: { units: 0, priceSats: '0' }, own: { units: 0 }, calls: 0, pending: [], cp: { seq: 0, at: null, calls: 0 },
      faults: 0, kcDone: false, lastReceipt: null, resyncs: 0, hour: null, measure: freshMeasure(), stopped: null,
      // 2B final fix wave (I3), data contracts: queries sent now (`out`), those that ended without a receipt and are not
      // paid for (`unreceipted`), and those paid for at a checkpoint (`unreceiptedPaid`).
      out: 0, unreceipted: 0, unreceiptedPaid: 0,
      // Wiring fix wave (audit 3): a run of the dispatcher has made calls here and has not stopped cleanly since: the next
      // run asks the seller's total before its first call (openSession).
      open: false };
  }
  function ledgerOf(nonce) {
    return { ...freshLedger(), ...(store.get(nonce).ledger || {}) };
  }
  /** Ledger changes go to the store in memory; its timer (and stop) write them (map §3.1: ceilings are written at once). */
  function edit(nonce, fn) {
    store.update(nonce, (r) => {
      r.ledger = { ...freshLedger(), ...(r.ledger || {}) };
      turnDay(r.ledger, now()); // before the change: what it adds is the new day's
      fn(r.ledger, r);
    });
  }

  function chanOf(nonce) {
    let ch = chans.get(nonce);
    if (ch) return ch;
    const r = store.get(nonce);
    const kContract = new Uint8Array(store.key(nonce, 'kContract'));
    const saved = r.windows && r.windows[nonce] && r.windows[nonce].s2b;
    const ceiling = r.ceilings && r.ceilings[nonce] && r.ceilings[nonce].b2s;
    ch = {
      kContract, keys: deriveDirectionKeys(kContract), sigSk: new Uint8Array(store.key(nonce, 'buyerSigSk')),
      sellerPub: new Uint8Array(Buffer.from(r.sellerSigPk, 'hex')), token: hex(store.key(nonce, 'relayToken')),
      window: saved ? ReplayWindow.from(saved) : new ReplayWindow(WINDOW),
      // A restart resumes above every seq the last run may have used (the ceiling is written before a block is used).
      sendSeq: Number.isInteger(ceiling) ? ceiling : 0,
    };
    chans.set(nonce, ch);
    return ch;
  }
  function nextSeq(nonce, ch) {
    const s = ch.sendSeq;
    ch.sendSeq += 1;
    store.reserve(nonce, nonce, 'b2s', s);
    return s;
  }

  const termsOf = (r) => {
    const t = r.terms || {};
    return { tokenizer: t.tokenizer || FALLBACK_TOKENIZER, unitPriceSats: r.mode === 'pass' || t.unitPrice == null ? 0n : toSats(String(t.unitPrice)) };
  };
  /** The balances a receipt may imply: the buyer's deposits so far, in order (a later one may not be credited yet). */
  function depositSteps(r) {
    // Task 11: the seller credits each top-up when it confirms, and a carried amount when the predecessor settles, in
    // any order: every sum of the initial payment with some of them is a balance it may show.
    let sums = new Set([toSats(String(r.price || '0'))]);
    const extras = [...(r.topups || []).filter((tu) => tu && tu.txid && !tu.owed).map((tu) => toSats(String(tu.amount))),
      ...(r.carriedSats ? [BigInt(r.carriedSats)] : [])];
    for (const a of extras) {
      const next = new Set(sums);
      for (const v of sums) if (next.size < DEPOSIT_SUMS_MAX) next.add(v + a);
      sums = next;
    }
    return [...sums];
  }
  const signedAmount = (v) => (v < 0n ? `-${fromSats(-v)}` : fromSats(v));
  const signedSats = (v) => (String(v).startsWith('-') ? -toSats(String(v).slice(1)) : toSats(String(v)));

  function countHour(nonce, failed) {
    edit(nonce, (L) => {
      const h = Math.floor(now() / 3600);
      if (L.hour && L.hour.h !== h) L.prevHour = L.hour;
      const cur = L.hour && L.hour.h === h ? L.hour : { h, calls: 0, failed: 0 };
      L.hour = { h, calls: cur.calls + 1, failed: cur.failed + (failed ? 1 : 0) };
    });
  }
  /**
   * May the seller still wait for a payment? Until its first receipt (it has answered a call, so it has the money), and
   * while a top-up was sent that its last receipt does not count.
   */
  function paymentMayWait(r) {
    const L = r.ledger || {};
    if (!L.calls) return true;
    const sent = (r.topups || []).filter((tu) => tu && tu.txid);
    if (!sent.length) return false;
    const all = sent.reduce((sum, tu) => sum + toSats(String(tu.amount)), toSats(String(r.price || '0')));
    const counted = toSats(String(L.deposits || '0'));
    return counted !== all && counted !== all + BigInt(r.carriedSats || '0');
  }
  /**
   * What the buyer's own count says of a contract's credit, for a call that the seller refuses no_credit: 'left', 'out', or
   * 'topup' (out, but for money sent that no receipt counts yet). `beside`: what the buyer's own other calls held meanwhile.
   */
  function creditLeft(nonce, beside) {
    const r = store.get(nonce);
    if (r.mode === 'pass') return 'left';
    const L = ledgerOf(nonce);
    const data = kindOf(r) === 'data';
    const { unitPriceSats } = termsOf(r);
    const own = data ? dataCeiling(L) : L.own.units;
    const used = BigInt(Math.max(own, L.acc.units)) * unitPriceSats + beside;
    const out = (paid) => paid - used < (data ? unitPriceSats : 1n); // as the seller's creditOf
    const price = toSats(String(r.price || '0'));
    if (!out(L.deposits == null ? price : toSats(String(L.deposits)))) return 'left';
    const sent = (r.topups || []).filter((tu) => tu && tu.txid && !tu.owed && !tu.failed);
    const all = sent.reduce((sum, tu) => sum + toSats(String(tu.amount)), price + BigInt(r.carriedSats || '0'));
    return out(all) ? 'out' : 'topup';
  }
  /** The content calls in flight on each contract, and those just ended, as the seller counts them (contract-own-calls.js). */
  const ownCalls = createOwnCalls({ nowMs });
  /** What the seller reserves for a call (access-contract-serve.js): one query, or the input and the most output it declares. */
  function reserveOf(r, request) {
    const { tokenizer, unitPriceSats } = termsOf(r);
    if (kindOf(r) === 'data') return unitPriceSats;
    const body = String(request.body || '');
    // One that cannot be counted is refused by the seller, and holds nothing there.
    try { return BigInt(countUnits(tokenizer, requestMessages(body), '').unitsIn + declaredOutUnits(body)) * unitPriceSats; } catch { return 0n; }
  }
  /**
   * The seller says that the contract is not active. The buyer's record decides; one that says active may be behind, so it
   * is read again from Junction41 (once in ASK_STATE_S: a seller that says so to every call costs no more than that). Calls
   * refused while that question is on its way wait for the same answer.
   */
  const askedState = new Map(); // nonce -> { at, answer: a promise while Junction41 has not answered }
  async function stillActive(nonce) {
    const active = () => { const r = store.get(nonce); return r.state === 'active' && !r.paused; };
    let asked = askedState.get(nonce);
    if (active() && !(asked && now() - asked.at < ASK_STATE_S)) {
      asked = { at: now(), answer: null };
      askedState.set(nonce, asked);
      asked.answer = reread(nonce).catch((e) => {
        log(`[contract] ${nonce.slice(0, 12)}… the seller says it is not active, and it was not read from Junction41: ${e && e.message}`);
      }).finally(() => { asked.answer = null; });
    }
    if (asked && asked.answer) await asked.answer;
    return active();
  }
  /**
   * The seller's answer to a content call (`reason`: its refusal's, null when it served it). True for a refusal that is not
   * the seller failing (NOT_READY; `maybe`: another that can be so for a while, countRefused). The run of them is kept, so a
   * restart neither forgets it nor tells the owner twice.
   *
   * Fix round 1: what is excused comes out of one allowance per contract (L.excusedS), which no answer gives back. A
   * refusal costs the time since the seller last said anything; the first of a run, right after an answer, at least a
   * second and at most one stop's time, so refusing every other call is not free.
   */
  function notReady(nonce, reason, maybe = false) {
    const r = store.get(nonce);
    const was = r.refusing || null;
    const L = { excusedS: 0, heardAt: null, ...(r.ledger || {}) };
    if (!maybe && !NOT_READY.has(reason)) {
      // In memory: the write that follows the receipt holds the call's counts too, and a write here would be without them.
      edit(nonce, (l, x) => { l.heardAt = now(); if (was) x.refusing = null; });
      return false;
    }
    const run = {
      unconfirmedSince: reason !== 'payment_unconfirmed' ? null : (was && was.unconfirmedSince) ?? now(),
      stoppingSince: (was && was.stoppingSince) ?? (reason === 'seller_stopping' ? now() : null), told: Boolean(was && was.told),
    };
    const mayBeSo = reason === 'seller_stopping' ? now() - run.stoppingSince < STOPPING_MAX_S : maybe || paymentMayWait(r);
    let cost = L.heardAt === null ? 0 : Math.max(0, now() - L.heardAt);
    if (!was && L.heardAt !== null) cost = Math.min(STOPPING_MAX_S, Math.max(1, cost));
    const used = mayBeSo ? Math.min(EXCUSED_MAX_S, L.excusedS + cost) : L.excusedS;
    edit(nonce, (l) => { l.heardAt = now(); l.excusedS = used; });
    const tell = run.unconfirmedSince !== null && !run.told && now() - run.unconfirmedSince >= UNCONFIRMED_TELL_S;
    if (tell) run.told = true;
    if (used !== L.excusedS || JSON.stringify(run) !== JSON.stringify(was)) save(nonce, { refusing: run });
    if (tell) {
      const txids = [r.txid, ...(r.topups || []).map((tu) => tu && tu.txid)].filter(Boolean);
      log(`[contract] ${nonce.slice(0, 12)}… the seller still answers payment_unconfirmed: its own node does not show your payment`);
      emit('contract.payment_unconfirmed', { localId: nonce, contractId: r.id, side: 'buyer', txids, since: run.unconfirmedSince });
    }
    return mayBeSo && used < EXCUSED_MAX_S;
  }

  /**
   * Fix round 3: one content call in both counts, the hour's (Junction41's failure report) and the review's measure, once,
   * by how it ended: 'ok', 'error' or 'timeout'; null: in neither.
   */
  function countCall(nonce, probe, outcome) {
    if (probe.counted) return;
    probe.counted = true;
    if (outcome === null) return;
    countHour(nonce, outcome !== 'ok');
    edit(nonce, (L) => {
      const m = L.measure ? { ...L.measure, hist: [...L.measure.hist] } : freshMeasure();
      L.measure = measureCall(m, { outcome, firstByteMs: probe.firstByte });
    });
  }
  /**
   * A pass's day by the buyer's own count: { left: its units left, turning: the seller's clock may still have it in the day
   * before, whose units were used up }. No daily cap: all are left.
   */
  function dayOf(nonce, cap) {
    if (cap === null) return { left: Infinity, turning: false };
    const L = ledgerOf(nonce);
    turnDay(L, now());
    return { left: cap - (unitsSoFar(L) - L.today.from), turning: now() % DAY_S < MIDNIGHT_S && L.today.was >= cap };
  }
  /**
   * A content call that ended on the seller's refusal (the rule: PUT_RIGHT, above). `call` is what the seller refused, just
   * landed: no await between. A refusal for the contract's rate or concurrency, or for units of the day that queries still
   * out may hold, is counted when the calls that were out beside it have shown whose doing it was (ownCalls.overLimit), so
   * it can be a later hour's.
   */
  async function countRefused(nonce, probe, refusal, call) {
    const { status, reason } = refusal;
    const r = store.get(nonce);
    const within = (at, s) => at != null && now() - at < s;
    const lost = within((r.ledger || {}).lostAt, LOST_S);
    const limits = limitsOf({ mode: r.mode, fairUse: (r.terms || {}).fairUse });
    let own = false;
    let maybe = status === 400 || PUT_RIGHT.has(reason);
    let over = null;
    if (reason === 'no_credit') {
      const credit = creditLeft(nonce, call.beside);
      own = credit === 'out';
      maybe ||= credit === 'topup' || (lost && r.mode !== 'pass');
    } else if (reason === 'daily_cap') {
      const day = dayOf(nonce, limits.cap);
      own = day.left <= 0;
      maybe ||= lost || day.turning;
      // A query holds its unit from when the seller takes it; what a call to a model costs is known when it ends.
      if (kindOf(r) === 'data') over = ownCalls.overLimit(nonce, call, reason, { day: day.left });
      else if (limits.cap !== null) maybe ||= call.most > 0;
    } else if (reason === 'rps' || reason === 'concurrency') {
      over = ownCalls.overLimit(nonce, call, reason, limits);
      maybe ||= reason === 'concurrency' && lost;
    } else if (reason === 'contract_paused' || reason === 'contract_suspended') {
      maybe ||= within(r.wokeAt, WOKE_S);
    }
    if (notReady(nonce, reason, maybe && !own) || own) return countCall(nonce, probe, null);
    if (over) {
      probe.later = true;
      over.then((buyers) => { if (!stopped) countCall(nonce, probe, buyers ? null : failedAs(status)); });
      return undefined;
    }
    if (reason.startsWith('contract_') && !NOT_READY.has(reason) && !(await stillActive(nonce))) return countCall(nonce, probe, null);
    return countCall(nonce, probe, failedAs(status));
  }
  function fault(nonce, why) {
    edit(nonce, (L) => { L.faults += 1; });
    log(`[contract] ${nonce.slice(0, 12)}… seller fault: ${why}`);
  }

  /** One sealed exchange with the seller: yields refusal | head | chunk | receipt | outcome events. */
  async function* attempt(nonce, request, progress = {}) {
    // 2B fix wave 2 (N3): the dispatcher's client signs in lazily (session-client.js). The session first: what fails
    // before the frames are handed over (signing in, the keystore, sealing) was never sent.
    const link = typeof client.signedIn === 'function' ? await client.signedIn() : client;
    const r = store.get(nonce);
    const ch = chanOf(nonce);
    const reqId = hex(random(8));
    const chunks = request.body ? pieces(String(request.body)) : [''];
    const kc = !ledgerOf(nonce).kcDone;
    const plaintexts = chunks.map((chunk, i) => {
      const pt = { reqId, part: i, last: i === chunks.length - 1 };
      if (i === 0) {
        Object.assign(pt, { method: request.method || 'POST', path: request.path, headers: request.headers || {} });
        if (kc) pt.kc = hex(keyConfirm(ch.kContract, nonce, 'buyer'));
      }
      pt.chunk = chunk;
      const b = Buffer.from(JSON.stringify(pt), 'utf8');
      if (b.length > MAX_FRAME_PLAINTEXT) throw codeErr('request_too_large', 'A request frame is over the frame limit');
      return b;
    });
    const frames = plaintexts.map((plaintext) => sealFrame({
      key: ch.keys.b2s, signSecret: ch.sigSk, header: { channel: nonce, dir: 'b2s', seq: nextSeq(nonce, ch), requestId: reqId }, plaintext,
    }));
    const reqCommit = frames[0].header.commit;
    const sellerKc = hex(keyConfirm(ch.kContract, nonce, 'seller'));
    let part = 0;
    let status = null;
    let sawLast = false;
    let refusal = null;
    try {
      const wires = frames.map(encodeFrame);
      if (progress.onSend) progress.onSend();
      progress.handed = true;
      if (progress.onHanded) progress.onHanded();
      for await (const item of link.relayFrames(r.id, ch.token, wires)) {
        progress.reached = true; // the relay answers 200 only to a request it forwards
        if (item.outcome !== undefined) {
          const expected = refusal ? (refusal.reason === 'checkpoint_required' ? 'checkpoint_required' : OUTCOME_OF(refusal.status)) : OUTCOME_OF(status);
          if (item.outcome !== expected) fault(nonce, `outcome ${item.outcome} over a sealed ${refusal ? refusal.status : status}`);
          if (refusal) yield { type: 'refusal', msg: refusal };
          yield { type: 'outcome', outcome: item.outcome, expected };
          return;
        }
        let f;
        let o;
        try {
          f = decodeFrame(item.frame);
          if (f.header.requestId !== reqId) throw new Error('another request\'s frame');
          o = openFrame(f, { key: ch.keys.s2b, senderPub: ch.sellerPub, window: ch.window, expect: { channel: nonce, dir: 's2b' } });
        } catch (e) {
          throw codeErr('bad_response', `A seller frame did not open: ${e.message}`);
        }
        const msg = JSON.parse(Buffer.from(o.plaintext).toString('utf8'));
        if (!msg || msg.reqId !== reqId) throw codeErr('bad_response', 'A frame for another request');
        if (msg.kc !== undefined) {
          if (msg.kc !== sellerKc) throw codeErr('bad_response', 'The seller\'s key confirmation is wrong');
        } else if (!ledgerOf(nonce).kcDone) {
          edit(nonce, (L) => { L.kcDone = true; });
        }
        if (refusal || sawLast && !msg.receipt) throw codeErr('bad_response', 'A frame after the answer ended');
        if (msg.receipt !== undefined) {
          if (!sawLast || msg.reqCommit !== reqCommit) throw codeErr('bad_response', 'A receipt that is not this call\'s');
          yield { type: 'receipt', receipt: msg.receipt, raw: { frame: item.frame, kf: hex(o.kf), plaintext: Buffer.from(o.plaintext).toString('base64') } };
          continue;
        }
        if (msg.part === undefined && Number.isInteger(msg.status) && typeof msg.reason === 'string') {
          if (part !== 0) throw codeErr('bad_response', 'A refusal after content');
          refusal = msg;
          progress.refused = true;
          continue;
        }
        // I6: every content frame names this request's commitment, in order.
        if (msg.reqCommit !== reqCommit || msg.part !== part || typeof msg.chunk !== 'string') throw codeErr('bad_response', 'An answer frame out of place');
        if (part === 0) {
          if (!Number.isInteger(msg.status)) throw codeErr('bad_response', 'An answer with no status');
          status = msg.status;
          yield { type: 'head', status, headers: msg.headers || {} };
        }
        part += 1;
        if (msg.chunk) yield { type: 'chunk', text: msg.chunk };
        if (msg.last === true) sawLast = true;
      }
    } finally {
      store.update(nonce, (rr) => { rr.windows = { ...(rr.windows || {}), [nonce]: { s2b: ch.window.toJSON() } }; });
    }
  }

  /**
   * Owner round: each contract's kept receipts, checked once as each arrives. Read from the store's evidence the first
   * time; the evidence (never in the record views, which are copied on every read) is what a restart reads back.
   */
  const chains = new Map();
  function chainOf(nonce) {
    let c = chains.get(nonce);
    if (!c) {
      c = createReceiptChain({ unitPriceSats: termsOf(store.get(nonce)).unitPriceSats, max: RECEIPTS_KEPT });
      c.load(store.evidence(nonce).packs);
      chains.set(nonce, c);
    }
    return c;
  }
  function dropEvidence(nonce) {
    chains.delete(nonce);
    store.dropEvidence(nonce);
  }

  /**
   * I5, I6: one receipt against the ledger. Returns the reason to pause, or null.
   *
   * The reasons, first to last (2B Task 4 fix round 1). A receipt with more than one fault pauses for the first:
   *   1. contradiction (this receipt and the seller's own receipts kept disagree, or it disagrees with itself: a proof,
   *      found as it is kept; fix round 2: only its own, not one another receipt made), receipt_shape;
   *   2. receipt_price, receipt_balance, receipt_backwards, divergence (the receipt's own arithmetic, its place in the
   *      chain, and the counts as settled);
   *   3. receipt_units: a data receipt bills other units than the query was (`expect`: unitsIn 1 for an answer below
   *      400, else 0; unitsOut 0, always);
   *   4. receipt_result_hash: a data receipt names another answer (`answerBad`).
   * A data receipt paused for 3 or 4 is kept (the evidence above) but never settled: the seller's settled count, which a
   * checkpoint signs, does not move, and so it cannot make a divergence either. The buyer's own count takes the query
   * as served or not (`ownUnits`); a dispute sets the two counts against the receipt kept. Fix round 2: its totals are
   * noted (L.stopped): still the seller's count, for confirm_seller_count and a resume.
   */
  function settle(nonce, receipt, ownUnits, raw, opts) {
    // 1F: every receipt the seller signed is kept, in revealable form, before any check: a lying one is the evidence.
    let found = null;
    if (raw) {
      const c = chainOf(nonce);
      found = c.add(raw);
      store.updateEvidence(nonce, (ev) => { ev.packs = c.packs(); if (found && !ev.found) ev.found = found; });
      // Fable fix A4: a receipt Junction41 would refuse (read exactly as it reads one) is never settled: it would count
      // in the ledger yet prove nothing, and leave a dispute no evidence. It is kept above; the contract pauses.
      if (readReceipt(raw) === null) return 'receipt_shape';
    }
    const reason = settleCounts(nonce, receipt, ownUnits, raw, opts);
    return found ? 'contradiction' : reason;
  }
  function settleCounts(nonce, receipt, ownUnits, raw, { expect = null, answerBad = false } = {}) {
    const r = store.get(nonce);
    const { unitPriceSats } = termsOf(r);
    const x = receipt || {};
    const ints = [x.unitsIn, x.unitsOut, x.cumUnits].every((n) => Number.isInteger(n) && n >= 0);
    let price;
    let cumPrice;
    let balance;
    try { price = toSats(String(x.price)); cumPrice = toSats(String(x.cumPrice)); balance = signedSats(x.balance); } catch { return 'receipt_shape'; }
    if (!ints) return 'receipt_shape';
    const per = x.unitsIn + x.unitsOut;
    if (price !== BigInt(per) * unitPriceSats) return 'receipt_price';
    if (!depositSteps(r).includes(balance + cumPrice)) return 'receipt_balance';
    const unitsBad = expect !== null && (x.unitsIn !== expect.unitsIn || x.unitsOut !== expect.unitsOut);
    if (unitsBad || answerBad) {
      const L0 = ledgerOf(nonce);
      // A receipt that goes backwards pauses as that (below, as for any receipt); otherwise it stops here, unsettled.
      if (!(x.cumUnits - per < L0.acc.units || cumPrice - price < BigInt(L0.acc.priceSats))) {
        edit(nonce, (L) => {
          L.own = { units: L.own.units + ownUnits };
          if (!L.stopped || x.cumUnits > L.stopped.cumUnits) L.stopped = { cumUnits: x.cumUnits, cumPriceSats: cumPrice.toString() };
        });
        return unitsBad ? 'receipt_units' : 'receipt_result_hash';
      }
    }
    let reason = null;
    let crossing = null;
    edit(nonce, (L) => {
      const furthest = x.cumUnits >= (L.balanceAt ?? -1);
      const backwards = x.cumUnits - per < L.acc.units || cumPrice - price < BigInt(L.acc.priceSats);
      // Task 11: the balance of the furthest receipt, and whether it crossed 10% of the deposits it implies.
      if (furthest) {
        const deposits = balance + cumPrice;
        const low = balance * 100n < deposits * BigInt(LOW_CREDIT_PCT);
        L.balance = signedAmount(balance);
        L.deposits = fromSats(deposits);
        L.balanceAt = x.cumUnits;
        if (low && !L.low) crossing = { balance: L.balance, deposits: fromSats(deposits) };
        L.low = low;
      }
      L.own = { units: L.own.units + ownUnits };
      L.calls += 1;
      L.cp = { ...L.cp, calls: L.cp.calls + 1 };
      // What a resync shows the seller: its furthest receipt. Wiring fix wave (audit 3): never a backwards one, which would
      // leave a seller that lost its counts where it is.
      if (furthest && !backwards) L.lastReceipt = raw;
      const entry = { cumUnits: x.cumUnits, cumPriceSats: cumPrice.toString(), per, priceSats: price.toString() };
      if (backwards) { reason = 'receipt_backwards'; return; }
      L.pending = [...L.pending, entry];
      // Settle in the seller's order: each receipt starts where the one before it ended.
      for (let moved = true; moved;) {
        moved = false;
        const i = L.pending.findIndex((p) => p.cumUnits - p.per === L.acc.units && BigInt(p.cumPriceSats) - BigInt(p.priceSats) === BigInt(L.acc.priceSats));
        if (i >= 0) {
          const p = L.pending[i];
          L.acc = { units: p.cumUnits, priceSats: p.cumPriceSats };
          L.pending = L.pending.filter((_, j) => j !== i);
          moved = true;
        }
      }
      if (L.acc.units * 100 > L.own.units * (100 + DIVERGENCE_PCT)) reason = 'divergence';
    });
    if (crossing) emit('contract.low_credit', { localId: nonce, contractId: r.id, ...crossing });
    return reason;
  }

  /** 1F: a contradiction among the receipts kept, or null (owner round: found as each receipt arrived). */
  function contradiction(nonce) {
    return store.evidence(nonce).found;
  }
  /** 1F: the buyer's own count, and the seller's furthest signed receipt (its cumulative is the seller's count). */
  function countsOf(nonce) {
    const L = ledgerOf(nonce);
    const top = chainOf(nonce).top();
    return { buyerUnits: L.own.units, sellerUnits: top ? top.cumUnits : L.acc.units, top };
  }

  async function pause(nonce, reason) {
    const r = store.get(nonce);
    if (r.paused) return;
    if (!LIVE.includes(r.state)) { log(`[contract] ${nonce.slice(0, 12)}… not paused (${reason}): the contract is ${r.state}`); return; }
    let counts = {};
    if (DISPUTABLE.includes(reason)) {
      const c = countsOf(nonce);
      // W3 (M5): the furthest count the seller gave, also in a resync's answer, which no receipt shows. (A dispute's counts
      // stay those of its evidence: the furthest receipt.)
      const gap = sellerCountGap(store.get(nonce));
      counts = { buyerUnits: c.buyerUnits, sellerUnits: Math.max(c.sellerUnits, gap ? gap.sellerUnits : 0) };
    }
    save(nonce, { paused: { reason, at: now(), ...counts, posted: false }, state: 'paused' });
    emit('contract.paused', { localId: nonce, contractId: r.id, state: 'paused', reason, ...counts });
    try {
      await postPause(nonce);
    } catch (e) {
      log(`[contract] ${nonce.slice(0, 12)}… pause not recorded at Junction41: ${e && e.message}`);
    }
  }
  /** The signed pause at Junction41; the local pause notes that it was recorded (review M6: a dispute needs it). */
  async function postPause(nonce) {
    const r = store.get(nonce);
    const text = buildContractPauseText({ nonce, paused: true, ts: now() });
    try {
      await client.pauseContract(r.id, { text, signature: await signer.signMessage(text) });
    } catch (e) {
      // Owner round: an earlier post can have landed with its answer lost; Junction41 then refuses a second pause.
      // It holding the contract paused is the pause recorded.
      if (!(e && e.code === 'CONTRACT_STATE')) throw e;
      const c = await client.getContract(r.id);
      if (!c || c.state !== 'paused') throw e;
    }
    const now_ = store.get(nonce);
    if (now_.paused) save(nonce, { paused: { ...now_.paused, posted: true } });
  }
  /**
   * Owner round: each pause Junction41 has not recorded is posted again from the minute's housekeeping (its term clock
   * runs and the seller is not told until it is), with the review's backoff: 2 s doubling, at most 5 minutes.
   */
  async function postPausesDue() {
    for (const r of store.list()) {
      if (!mine(r) || !r.id || !r.paused || r.paused.posted !== false || !LIVE.includes(r.state)) continue;
      if (now() < (r.paused.nextAt || 0)) continue;
      try {
        await postPause(r.nonce);
      } catch (e) {
        const cur = store.get(r.nonce);
        if (!cur.paused) continue;
        const tries = (cur.paused.tries || 0) + 1;
        const wait = Math.min((POLL_MIN_MS / 1000) * 2 ** (tries - 1), REPORT_MAX_MS / 1000);
        save(r.nonce, { paused: { ...cur.paused, tries, nextAt: now() + wait } });
        log(`[contract] ${r.nonce.slice(0, 12)}… pause still not recorded at Junction41 (${(e && (e.code || e.message)) || e}); again in ${wait}s`);
      }
    }
  }

  /** The call itself, with the retries a refusal before any content allows (each once). */
  /**
   * 1F: every content call is counted once, whatever happened to it (its retries inside are one call): as callAttempts finds
   * that it ended, or here when it threw, or its reader went away with the answer begun.
   */
  async function* callEvents(nonce, request) {
    if (String(request.path || '').startsWith('/j41/')) { yield* callAttempts(nonce, request, null); return; }
    const probe = { t0: nowMs(), firstByte: null, left: null, counted: false, later: false };
    let end;
    try {
      yield* callAttempts(nonce, request, probe);
    } catch (e) {
      // Fix round 3: a call the buyer stops for its own pause, or the contract's end, is not measured against the seller.
      // Wiring fix wave: nor is one that failed on the buyer's own side (notSeller).
      end = e && (e.stopped || e.notSeller) ? null : isTimeout(e) ? 'timeout' : 'error';
      throw e;
    } finally {
      if (!probe.later) countCall(nonce, probe, end === undefined ? probe.left : end);
    }
  }

  async function* callAttempts(nonce, request, probe) {
    const tried = new Set();
    const content = !String(request.path || '').startsWith('/j41/');
    // 2B Task 4: a data contract's content call is a query (one unit when answered below 400), and its receipt names the
    // answer: resultHash, the sha256 of the answer as received, its parts' text joined and encoded as UTF-8 (fix round 1:
    // the joined text, so parts cut between the two halves of a character are not a fault).
    const data = content && kindOf(store.get(nonce)) === 'data';
    if (content) {
      try {
        await openSession(nonce);
      } catch (e) {
        throw await overOr(nonce, e);
      }
      probe.t0 = nowMs(); // the seller's time is the call's, not the resync's
    }
    for (;;) {
      let refusal = null;
      let head = null;
      let text = '';
      let receipt = null;
      let failed = true;
      // Fix round 2: no content call goes out while a checkpoint, a co-signature or a resync runs on its contract. No
      // await from the last look to the count in flight (bar.enter). Fix round 3: and none goes out on a contract
      // paused, or no longer live, since it was opened (a barrier it waited behind, a receipt, the owner), nor is a
      // refused one sent again then.
      const flight = content ? await bar.enter(nonce, () => {
        const cur = store.get(nonce);
        if (cur.paused) throw codeErr('contract_paused', `The contract is paused (${cur.paused.reason})`, { stopped: true });
        if (!LIVE.includes(cur.state)) throw codeErr('not_active', 'The contract is not active', { stopped: true });
      }) : null;
      const out = content ? ownCalls.takeOff(nonce, () => reserveOf(store.get(nonce), request)) : null;
      // 2B final fix wave (I3): a query is marked sent as it goes out, and when it ends without its receipt and without
      // the seller's refusal it stays counted (unreceipted). 2B fix wave 2 (N3): the mark is on disk before the send. The
      // record written holds every count settled until then too, so a hard kill (no 10-second flush, no stop) leaves
      // own + unreceipted + out at no less than the queries sent. One that cannot be written stops the query, unsent.
      const progress = { sent: false, reached: false, refused: false };
      // The seller's rate counts a call as it comes, not while it waited here (a new sign-in, sealing).
      if (out) progress.onHanded = () => { out.at = nowMs(); };
      if (data) {
        progress.onSend = () => {
          edit(nonce, (L) => { L.out += 1; });
          try {
            store.save(nonce);
          } catch (e) {
            edit(nonce, (L) => { L.out -= 1; });
            throw e;
          }
          progress.sent = true;
        };
      }
      let complete = false;
      let thrown = null;
      try {
        for await (const ev of attempt(nonce, request, progress)) {
          if (ev.type === 'refusal') refusal = ev.msg;
          else if (ev.type === 'head') {
            head = ev;
            if (probe) {
              if (probe.firstByte === null) probe.firstByte = nowMs() - probe.t0;
              probe.left = answerFailed(ev.status, data) ? failedAs(ev.status) : 'ok';
            }
            yield ev;
          }
          else if (ev.type === 'chunk') { text += ev.text; yield ev; }
          else if (ev.type === 'receipt') receipt = ev;
          // Fix round 3: an end with nothing before it (a stream dropped before a word of the seller's) is a failed call too,
          // and so is an answer with no receipt.
          else if (ev.type === 'outcome') failed = ev.outcome !== ev.expected || !head || !receipt || answerFailed(head.status, data);
        }
        complete = true;
      } catch (e) {
        thrown = e;
        if (e && e.code === 'bad_response') fault(nonce, e.message);
        // Wiring fix wave (concern 2): a call that failed here (signing in, the keystore, sealing), that met no connection or
        // a certificate it refuses, or that Junction41 refused itself (the contract is over, the buyer's rate, its relay is
        // down), says nothing of the seller: not in the hour's errors, not in the review's measure.
        if (e && typeof e === 'object' && (!progress.handed || (!progress.reached && (neverConnected(e) || relaySaysOver(e) || relaySaysTooFast(e) || relaySaysDown(e))))) e.notSeller = true;
        else if (!progress.reached && relayGone(e) && notReady(nonce, 'relay_gone', true)) e.notSeller = true;
      } finally {
        if (progress.sent) {
          // Not unreceipted: its receipt is settled below, the seller refused it, it never went out (the relay's own
          // refusal, or no connection), or its answer was 400 or more, which the seller does not bill.
          const known = (complete && receipt) || progress.refused || (head && head.status >= 400)
            || (!progress.reached && refusedBeforeSend(thrown));
          edit(nonce, (L) => { L.out -= 1; if (!known) L.unreceipted += 1; });
        }
        // No await from here to the settlement below: a concurrent call cannot see this one counted out but unsettled.
        // Fix round 2: nor can a barrier woken here, which runs only at this generator's next await or yield.
        if (flight) bar.leave(nonce, flight);
        if (out) {
          // Fix round 3: the seller took it, unless it said otherwise or the request never got there. One that it took and
          // that ended here without its last word may still be running there.
          const took = refusal ? REFUSED_WHEN_TAKEN.has(refusal.reason) : Boolean(progress.handed) && !(!progress.reached && refusedBeforeSend(thrown));
          if (took && !refusal && !receipt) edit(nonce, (L) => { L.lostAt = now(); });
          ownCalls.land(nonce, out, took);
        }
      }
      if (thrown) throw content ? await overOr(nonce, thrown) : thrown;
      // Every data receipt is checked, whatever the status: one with no resultHash, or another one, is a mismatch.
      const hashBad = Boolean(data && head && receipt && ((receipt.receipt || {}).resultHash !== sha256Hex(Buffer.from(text, 'utf8'))));
      if (hashBad) failed = true;
      // Fix round 3: a refusal that this call may put right (below) is not its end: it is counted there if it stays that.
      const again = content && Boolean(refusal) && PUT_RIGHT.has(refusal.reason) && !tried.has(refusal.reason);
      if (content && !refusal) {
        // An answer that is none (cut before a line of the seller's) says nothing of the seller's readiness.
        if (head) notReady(nonce, null);
        countCall(nonce, probe, failed ? failedAs(head && head.status) : 'ok');
      } else if (content && !again) {
        await countRefused(nonce, probe, refusal, out); // a refusal has no receipt: nothing waits to be settled here
      }
      // The pause this call's receipt caused, as recorded (a concurrent call may have recorded its own first).
      let paused = null;
      if (head && content) {
        if (!receipt) {
          fault(nonce, 'an answer with no receipt');
        } else {
          const r = store.get(nonce);
          let own = 0;
          if (data) {
            // Review focus 1: a query whose answer is not the one its receipt names is not counted as served.
            own = head.status < 400 && !hashBad ? 1 : 0;
          } else if (head.status < 400) {
            const u = countUnits(termsOf(r).tokenizer, requestMessages(String(request.body || '')), responseText(text));
            own = u.unitsIn + u.unitsOut;
          }
          // Fix round 1: a data receipt bills exactly one unit in for an answer, nothing for a refused or failed query.
          const expect = data ? { unitsIn: head.status < 400 ? 1 : 0, unitsOut: 0 } : null;
          // 1F: the seller's own signed receipts contradicting each other is a proof; it outranks any other reason (the
          // order: settle). Fix round 2: the reason is this receipt's own; another query's contradiction is its own.
          const reason = settle(nonce, receipt.receipt, own, receipt.raw, { expect, answerBad: hashBad });
          // Wiring fix wave (audit 3): on disk with the counts it makes, so a kill comes back even with the seller. A write
          // that fails costs no answer: the next run asks the seller's total first (openSession).
          try { store.save(nonce); } catch (e) { log(`[contract] ${nonce.slice(0, 12)}… receipt not written: ${e && e.message}`); }
          if (reason) {
            await pause(nonce, reason);
            paused = (store.get(nonce).paused && store.get(nonce).paused.reason) || reason;
          }
        }
      }
      // A receipt still waiting for its predecessor once nothing is in flight: the seller charged a call never seen.
      if (content && !bar.inFlight(nonce) && ledgerOf(nonce).pending.length > 0 && !store.get(nonce).paused) await pause(nonce, 'receipt_skipped');
      // queryContract returns the receipt with the rows, or throws the pause it caused; nothing else reads this event.
      if (data && head) yield { type: 'settled', receipt: receipt ? receipt.receipt : null, paused };
      if (!refusal) return;
      const why = refusal.reason;
      // Fix round 2: a content call's checkpoint, co-signature or resync takes the contract's barrier; a control call's
      // runs inside the barrier already (its checkpoint or resync). Fix round 3: a 402 joins the barrier set, if any; and
      // neither a checkpoint_required nor a 402 signs anything on a contract paused meanwhile.
      const unlessPaused = (fn) => signsUnlessStopped(() => store.get(nonce), fn);
      if (why === 'key_confirm' && !tried.has(why)) {
        tried.add(why);
        edit(nonce, (L) => { L.kcDone = false; });
        continue;
      }
      if (why === 'checkpoint_required' && !tried.has(why)) {
        // Fix round 4: it joins only a barrier that takes a checkpoint, else takes its own (bar.required), and it is
        // tried only when a checkpoint was taken for it: then the call goes again (once). A call whose checkpoint was not
        // taken is not sent again (the seller would refuse it again): its caller is told checkpoint_required; one on a
        // contract paused or ended meanwhile is stopped at the top of the loop.
        const take = unlessPaused(() => checkpointNow(nonce));
        if ((await (content ? bar.required(nonce, take) : take())) === true) {
          tried.add(why);
          continue;
        }
        const cur = store.get(nonce);
        if (content && (cur.paused || !LIVE.includes(cur.state))) continue;
      }
      if (why === 'replay' && refusal.resync && Number.isInteger(refusal.resync.floor) && !tried.has(why)) {
        tried.add(why);
        const resync = () => resyncNow(nonce, refusal.resync.floor);
        await (content ? bar.exclusive(nonce, 'resync', resync) : resync());
        continue;
      }
      if (refusal.status === 402 && refusal.checkpoint) {
        const cosign = unlessPaused(() => cosignNow(nonce, refusal.checkpoint));
        await (content ? bar.joinAny(nonce, 'cosign', cosign) : cosign());
      }
      if (again) await countRefused(nonce, probe, refusal, out);
      yield { type: 'refused', status: refusal.status, reason: why, msg: refusal };
      return;
    }
  }

  /**
   * A control request (/j41/…): its one JSON answer, or the refusal. Wiring fix wave (audit 4): Junction41 relays an ended
   * contract once per 5 s, so a request that meets CLOSING_RATE waits what it says and goes again, as it was, for as long as
   * the closing checkpoint has (closeOut).
   */
  async function control(nonce, pathName, payload) {
    for (;;) {
      try {
        return await controlOnce(nonce, pathName, payload);
      } catch (e) {
        const c = closing.get(nonce);
        if (!c || !relaySaysOver(e) || e.code !== 'CLOSING_RATE') throw e;
        const wait = Number.isInteger(e.retryAfter) && e.retryAfter > 0 ? e.retryAfter : CLOSING_GAP_S;
        if (now() + wait > c.until) throw e;
        c.waiting();
        await nap(nonce, wait * 1000);
      }
    }
  }
  async function controlOnce(nonce, pathName, payload) {
    let status = null;
    let body = '';
    let refused = null;
    for await (const ev of callEvents(nonce, { method: 'POST', path: pathName, headers: {}, body: JSON.stringify(payload) })) {
      if (ev.type === 'head') status = ev.status;
      else if (ev.type === 'chunk') body += ev.text;
      else if (ev.type === 'refused') refused = ev;
    }
    if (refused) return { ok: false, status: refused.status, reason: refused.reason, msg: refused.msg };
    try { return { ok: status === 200, status, answer: JSON.parse(body) }; } catch { return { ok: false, status, reason: 'bad_control_answer' }; }
  }

  async function postCheckpoint(nonce, body) {
    try {
      await client.postContractCheckpoint(store.get(nonce).id, body);
    } catch (e) {
      // The seller posts every checkpoint too (Task 8): already stored there is landed.
      if (!(e && e.code === 'CONTRACT_SEQ')) log(`[contract] ${nonce.slice(0, 12)}… checkpoint not posted: ${e && e.message}`);
    }
  }

  /**
   * C4: a checkpoint at the seller's cumulative as the buyer verified it. A seller that answers with other totals is
   * followed when they are within 2% of the buyer's own count (or always, when the owner chose resume_checkpoint);
   * beyond that the contract pauses.
   */
  /**
   * Review C1: the buyer signs only totals it can stand behind. The price must be what the units make at the agreed
   * unit price (a pass: 0), and the units must be within the divergence bound of the buyer's own count, unless the
   * owner chose to take the seller's units (resume_checkpoint). Junction41 settles from what both signed.
   * Returns null, or the reason to pause.
   */
  function totalsFault(nonce, units, priceSats, { anyUnits = false, signing = false } = {}) {
    if (!Number.isInteger(units) || units < 0) return 'checkpoint_price';
    if (priceSats !== BigInt(units) * termsOf(store.get(nonce)).unitPriceSats) return 'checkpoint_price';
    if (anyUnits) return null;
    const L = ledgerOf(nonce);
    const own = L.own.units;
    // 2B Task 4 fix round 1: a data count is exact (one unit an answered query), so it has no tokenizer band: a seller
    // total above the buyer's own count is a divergence, never signed. Fix round 2: it is compared with nothing in flight
    // (the barrier), so every receipt the seller signed for a query sent is in the buyer's own count by then.
    // 2B final fix wave (I3): at a checkpoint (`signing`) it also stands behind the queries it sent that ended without a
    // receipt (dataCeiling). A resync signs nothing, so it keeps to the buyer's own count.
    if (kindOf(store.get(nonce)) === 'data') return units > (signing ? dataCeiling(L) : own) ? 'divergence' : null;
    if (units * 100 > own * (100 + DIVERGENCE_PCT)) return 'divergence';
    return null;
  }

  /** 2B final fix wave (I3): the owner is told what a checkpoint paid for without a receipt. */
  function tellUnreceipted(nonce, paid, total, final) {
    if (!(paid > 0)) return;
    log(`[contract] ${nonce.slice(0, 12)}… ${paid} query(s) sent with no receipt back are paid for: the seller's total ${total} is taken`);
    emit('contract.unreceipted_paid', { localId: nonce, contractId: store.get(nonce).id, units: paid, total, final });
  }

  /** Fix round 2: a checkpoint takes the contract's barrier (its retries and the closing one included). */
  function checkpoint(nonce, opts) {
    return bar.exclusive(nonce, 'checkpoint', () => checkpointNow(nonce, opts));
  }
  async function checkpointNow(nonce, { final = false, adopt = 'within' } = {}) {
    const ch = chanOf(nonce);
    const L = ledgerOf(nonce);
    let totals = { units: L.acc.units, priceSats: BigInt(L.acc.priceSats) };
    // Review C1: the first proposal is one the buyer stands behind. The seller's totals it holds while paused for a
    // divergence are not: past the bound it proposes its own count, and the seller answers with its totals.
    if (totalsFault(nonce, totals.units, totals.priceSats, { anyUnits: adopt === 'always' })) {
      totals = { units: L.own.units, priceSats: BigInt(L.own.units) * termsOf(store.get(nonce)).unitPriceSats };
    }
    let seq = L.cp.seq + 1;
    for (let i = 0; i < 2; i += 1) {
      const text = buildContractCheckpointText({ nonce, seq, units: totals.units, price: fromSats(totals.priceSats), final, ts: now() });
      const buyerSig = hex(ed25519.sign(Buffer.from(text, 'utf8'), ch.sigSk));
      const r = await control(nonce, '/j41/checkpoint', { text, buyerSig });
      if (r.ok) {
        const a = r.answer || {};
        let good = false;
        try { good = a.text === text && verifyEd25519(Buffer.from(String(a.sellerSig), 'hex'), Buffer.from(text, 'utf8'), ch.sellerPub); } catch { good = false; }
        if (!good) { fault(nonce, 'a checkpoint countersignature that does not verify'); refusals.set(nonce, 'fault'); return false; }
        let paid = 0;
        edit(nonce, (l) => {
          paid = spendUnreceipted(l, totals.units);
          l.cp = { seq, at: now(), calls: 0, units: totals.units, price: fromSats(totals.priceSats), final };
          l.acc = { units: totals.units, priceSats: totals.priceSats.toString() };
          l.pending = [];
          if (adopt === 'always') {
            l.own = { units: totals.units };
            // Wiring fix wave (audit 3): a count given up by the owner is not brought back by the receipt that carried it.
            if (Number.isInteger(l.balanceAt) && l.balanceAt > totals.units) { l.balanceAt = totals.units; l.lastReceipt = null; }
          }
        });
        tellUnreceipted(nonce, paid, totals.units, final);
        await postCheckpoint(nonce, { text, buyerSig, sellerSig: a.sellerSig });
        return true;
      }
      const s = r.msg && r.msg.seller;
      if (r.reason !== 'checkpoint_mismatch' || !s || !Number.isInteger(s.units) || !Number.isInteger(s.seq)) {
        log(`[contract] ${nonce.slice(0, 12)}… checkpoint refused: ${r.reason || r.status}`);
        refusals.set(nonce, r.reason || `status_${r.status}`);
        return false;
      }
      let sPrice;
      try { sPrice = toSats(String(s.price)); } catch { refusals.set(nonce, 'mismatch'); return false; }
      const bad = totalsFault(nonce, s.units, sPrice, { anyUnits: adopt === 'always', signing: true });
      if (bad) { await pause(nonce, bad); refusals.set(nonce, bad); return false; }
      totals = { units: s.units, priceSats: sPrice };
      seq = Math.max(seq, s.seq + 1);
    }
    refusals.set(nonce, 'mismatch');
    return false;
  }

  /**
   * Review I4: every ended contract gets its Final:1 checkpoint, whoever ended it (the buyer, the seller, Junction41's
   * term sweep). The seller may learn of the end after the buyer and refuse not_ended until then: the checkpoint is
   * tried again for about 19 minutes, inside Junction41's 30-minute settle_by. Totals the buyer cannot stand behind,
   * or a countersignature that does not verify, are not tried again. { first, done }: after the first try, and at the
   * end.
   */
  function closeOut(nonce) {
    if (closing.has(nonce)) return closing.get(nonce);
    let firstDone;
    const first = new Promise((resolve) => { firstDone = resolve; });
    /** Wiring fix wave: what the owner's view says of it (Junction41 settles from the last checkpoint both signed). */
    const notMade = (why) => {
      log(`[contract] ${nonce.slice(0, 12)}… the closing checkpoint was not made (${why}): Junction41 settles from the last one`);
      save(nonce, { closingFailed: { reason: String(why).slice(0, 80), at: now() } });
      return false;
    };
    const entry = { first, done: null, until: Math.max((store.get(nonce).endedAt || now()) + CLOSE_WITHIN_S, now() + 60), waiting: () => firstDone(false) };
    closing.set(nonce, entry);
    entry.done = (async () => {
      try {
        for (let i = 0; ; i += 1) {
          const r = store.get(nonce);
          if (r.state !== 'ended' || (r.ledger && r.ledger.cp && r.ledger.cp.final)) return true;
          if (!store.key(nonce, 'kContract')) return false; // settled: the keys are gone
          let ok = false;
          let why = null;
          refusals.delete(nonce);
          try {
            ok = await checkpoint(nonce, { final: true });
            why = ok ? null : refusals.get(nonce) || 'refused';
          } catch (e) {
            if (e === STOP) return false;
            why = (e && e.code) || 'unreachable';
          }
          firstDone(ok);
          if (ok) { if (store.get(nonce).closingFailed) save(nonce, { closingFailed: null }); return true; }
          if (why === 'CONTRACT_GONE') { try { await reread(nonce); } catch (e) { log(`[contract] ${nonce.slice(0, 12)}… not read: ${e && e.message}`); } }
          if (NO_FINAL_RETRY.has(why) || i >= FINAL_RETRY_S.length || now() + FINAL_RETRY_S[i] > entry.until) return notMade(why);
          await nap(nonce, FINAL_RETRY_S[i] * 1000);
        }
      } catch (e) {
        if (e !== STOP) log(`[contract] ${nonce.slice(0, 12)}… closing checkpoint: ${e && e.message}`);
        return false;
      } finally {
        firstDone(false);
        closing.delete(nonce);
      }
    })();
    return entry;
  }

  /**
   * A sealed 402 carries the seller's checkpoint at its totals: co-signed and posted when it is the buyer's view too.
   * Fix round 2: inside the contract's barrier (callAttempts).
   */
  async function cosignNow(nonce, proposal) {
    const ch = chanOf(nonce);
    const L = ledgerOf(nonce);
    const m = CHECKPOINT_RE.exec(String(proposal && proposal.text));
    if (!m || m[1] !== nonce || m[5] !== '0' || Number(m[2]) <= L.cp.seq) return false;
    const units = Number(m[3]);
    let ok = false;
    try {
      ok = buildContractCheckpointText({ nonce, seq: Number(m[2]), units, price: m[4], final: false, ts: Number(m[6]) }) === proposal.text
        && verifyEd25519(Buffer.from(String(proposal.sellerSig), 'hex'), Buffer.from(proposal.text, 'utf8'), ch.sellerPub);
    } catch { ok = false; }
    if (!ok) return false;
    // Signed by the seller: a total the buyer cannot stand behind pauses the contract.
    const bad = totalsFault(nonce, units, toSats(m[4]), { signing: true });
    if (bad) { await pause(nonce, bad); return false; }
    const buyerSig = hex(ed25519.sign(Buffer.from(proposal.text, 'utf8'), ch.sigSk));
    let paid = 0;
    edit(nonce, (l) => {
      paid = spendUnreceipted(l, units);
      // The lost receipts are signed for: the next receipt follows this total.
      if (paid > 0) { l.acc = { units, priceSats: toSats(m[4]).toString() }; l.pending = []; }
      l.cp = { seq: Number(m[2]), at: now(), calls: 0, units, price: m[4], final: false };
    });
    tellUnreceipted(nonce, paid, units, false);
    // Review M3: the countersignature goes back to the seller, which records the checkpoint, posts it and then its
    // zero-balance statement. Only when the seller does not take it does the buyer post it to Junction41 itself.
    let taken = false;
    try {
      const r = await control(nonce, '/j41/checkpoint', { text: proposal.text, buyerSig });
      const a = (r && r.ok && r.answer) || {};
      taken = a.text === proposal.text && verifyEd25519(Buffer.from(String(a.sellerSig), 'hex'), Buffer.from(proposal.text, 'utf8'), ch.sellerPub);
    } catch (e) {
      if (e === STOP) throw e;
      taken = false;
    }
    if (!taken) await postCheckpoint(nonce, { text: proposal.text, buyerSig, sellerSig: proposal.sellerSig });
    return true;
  }

  /**
   * I5: jump to the seller's floor and show it the last receipt; its cumulative becomes the buyer's view. Fix round 2:
   * inside the contract's barrier (callAttempts). Wiring fix wave (audit 3): with no receipt to show, the seller's signed
   * statement says its total; and queries whose receipts were lost are paid from the allowance here as at a checkpoint
   * (dataCeiling), or the next receipt would not follow the buyer's count. True when both are at one total.
   */
  async function resyncNow(nonce, floor = 0) {
    const ch = chanOf(nonce);
    ch.sendSeq = Math.max(ch.sendSeq, floor);
    edit(nonce, (L) => { L.resyncs += 1; });
    const last = ledgerOf(nonce).lastReceipt;
    const r = await control(nonce, last ? '/j41/resync' : '/j41/statement', last || {});
    const a = (r.ok && r.answer) || null;
    let units;
    let p;
    if (last) {
      if (!a || !Number.isInteger(a.cumUnits)) return false;
      units = a.cumUnits;
      try { p = toSats(String(a.cumPrice)); } catch { return false; }
      if (Number.isInteger(a.floor)) ch.sendSeq = Math.max(ch.sendSeq, a.floor);
    } else {
      if (!a) return false; // refused: the seller is not ready, or the contract is over
      const m = STATEMENT_RE.exec(String(a.text));
      let good = false;
      try { good = Boolean(m) && m[1] === nonce && verifyEd25519(Buffer.from(String(a.sig), 'hex'), Buffer.from(a.text, 'utf8'), ch.sellerPub); } catch { good = false; }
      if (!good) { fault(nonce, 'a statement that does not verify'); return false; }
      units = Number(m[2]);
      p = toSats(m[3]);
    }
    const bad = totalsFault(nonce, units, p, { signing: true });
    if (bad) {
      // Held as the seller's count, as a receipt stopped unsettled is: a plain resume is refused (confirm_seller_count), and
      // the one that accepts it goes on from it.
      if (bad === 'divergence') edit(nonce, (L) => { if (!L.stopped || units > L.stopped.cumUnits) L.stopped = { cumUnits: units, cumPriceSats: p.toString() }; });
      await pause(nonce, bad);
      return false;
    }
    let paid = 0;
    edit(nonce, (L) => {
      paid = spendUnreceipted(L, units);
      L.acc = { units, priceSats: p.toString() };
      L.pending = [];
    });
    tellUnreceipted(nonce, paid, units, false);
    return true;
  }

  /** The contracts this run has made a content call on (or is about to): each was level with the seller first. */
  const opened = new Set();
  /**
   * Wiring fix wave (audit 3): before a run's first content call on a contract, a resync when the last run did not stop
   * cleanly: what it had out when it was killed is settled (the allowance, or a pause for the owner) before more is bought.
   * One that fails, or that the seller refuses (W3, M7), leaves the next call to make it again.
   */
  async function openSession(nonce) {
    if (opened.has(nonce)) return;
    if (!ledgerOf(nonce).open) {
      opened.add(nonce);
      edit(nonce, (L) => { L.open = true; });
      store.save(nonce);
      return;
    }
    await bar.exclusive(nonce, 'resync', async () => {
      if (opened.has(nonce)) return;
      if (!store.get(nonce).paused && (await resyncNow(nonce))) opened.add(nonce);
    });
  }

  /**
   * Fix round 3: a due checkpoint never waits. With a call in flight, or a checkpoint already running, it is left to the
   * next call (due is a schedule; the seller's checkpoint_required forces one if it lags), so no call is held for it but
   * for its own round trip. Taken, it is the contract's barrier at once: no await between the look and the barrier. Its
   * caller has just found the contract not paused (openCall), with no await since.
   */
  async function dueCheckpoint(nonce) {
    const L = ledgerOf(nonce);
    const since = L.cp.at ?? store.get(nonce).finishedAt ?? now();
    const due = L.cp.calls >= CHECKPOINT_EVERY_CALLS || (L.cp.calls > 0 && now() - since >= CHECKPOINT_EVERY_S);
    if (due) await bar.due(nonce, () => checkpointNow(nonce));
  }

  /** The checks every content call passes, a due checkpoint, then its events. */
  async function openCall(nonce, request) {
    const r = store.get(nonce);
    if (r.step !== 'done' || r.outcome !== 'active' || !LIVE.includes(r.state)) throw codeErr('not_active', 'The contract is not active');
    if (r.paused) throw codeErr('contract_paused', `The contract is paused (${r.paused.reason})`);
    if (typeof request.path !== 'string' || !request.path.startsWith('/') || request.path.startsWith('/j41/')) throw codeErr('bad_request', 'A call names a model path');
    if (request.body !== undefined && typeof request.body !== 'string') throw codeErr('bad_request', 'A call body is a string');
    if (request.body && pieces(request.body).length > MAX_REQUEST_FRAMES) throw codeErr('request_too_large', `A request is at most ${MAX_REQUEST_FRAMES} frames`);
    try {
      await dueCheckpoint(nonce);
    } catch (e) {
      // Fix round 3: it stops the call, which failed as the checkpoint did: a seller that is down is not one that is not called.
      if (!(e && (e.stopped || e.notSeller))) countCall(nonce, { firstByte: null }, isTimeout(e) ? 'timeout' : 'error');
      throw e;
    }
    if (store.get(nonce).paused) throw codeErr('contract_paused', 'The contract is paused');
    return callEvents(nonce, request);
  }
  /** A refusal's Retry-After (a seller's 429 or 503 dataset_busy), in whole seconds, when it gave one. */
  const retryAfterOf = (ev) => {
    const sec = ev.msg && ev.msg.retryAfter;
    return Number.isInteger(sec) && sec > 0 ? sec : null;
  };

  async function contractCall(contractId, request = {}, { stream = false, head = false } = {}) {
    const nonce = resolveId(contractId);
    // 2B Task 4: a data contract has one content path, and its answers are checked against their receipts: queryContract.
    if (kindOf(store.get(nonce)) === 'data') throw codeErr('bad_request', 'A data contract is queried (queryContract), not called');
    const events = await openCall(nonce, request);
    if (stream) {
      // head: the answer's status and headers come first, as {type: 'head'}, and each chunk as {type: 'chunk', text}.
      return (async function* chunks() {
        for await (const ev of events) {
          if (ev.type === 'head') { if (head) yield { type: 'head', status: ev.status, headers: ev.headers }; }
          else if (ev.type === 'chunk') yield head ? { type: 'chunk', text: ev.text } : ev.text;
          else if (ev.type === 'refused') {
            throw codeErr('refused', `The seller refused the call: ${ev.reason}`, { status: ev.status, reason: ev.reason, retryAfter: retryAfterOf(ev) });
          }
        }
      }());
    }
    let status = null;
    let headers = {};
    let body = '';
    let refused = null;
    for await (const ev of events) {
      if (ev.type === 'head') { status = ev.status; headers = ev.headers; }
      else if (ev.type === 'chunk') body += ev.text;
      else if (ev.type === 'refused') {
        status = ev.status;
        const ra = retryAfterOf(ev);
        headers = { 'content-type': 'application/json', ...(ra ? { 'retry-after': String(ra) } : {}) };
        body = JSON.stringify({ error: ev.reason });
        refused = ev.reason;
      }
    }
    // `refused`: the seller's own refusal (its reason), not an answer from its model.
    return refused ? { status, headers, body, refused } : { status, headers, body };
  }

  /**
   * 2B Task 4: one query on a data contract (plan 2B "A query, exact"): the sealed POST /data/query with
   * {"where":[…], "q": text, "offset": n} (the dataset is the contract's, never named), answered with
   * {rows, total, nextOffset} and the seller's receipt, returned as {rows, total, nextOffset, receipt}. An answered query
   * (below 400) is one unit of the buyer's own count, a refused or failed one none. Thrown, with `status`:
   *   a pause reason      this query's receipt is not one the buyer accepts, and the contract is paused: the reason as
   *                       recorded (receipt_result_hash, Review focus 1; receipt_units, other units than the query was;
   *                       any other receipt reason, settle's order);
   *   no_receipt          an answer without its receipt: no rows;
   *   bad_query, dataset_retired, dataset_too_large, row_too_large, query_timeout (query_failed for another)  the
   *                       seller's answer, not charged (a 410 means the seller ends the contract: seller_revoked);
   *   no_credit (402)  the balance does not pay one query; Junction41 suspends a data contract for credit only at 0, so
   *                    nothing comes to wait for: top it up or end it;
   *   refused  any other refusal (503 dataset_busy with retryAfter, 503 dataset_unavailable, 429, 409), not a query served.
   * No idempotency key: a repeat is a new query and a new charge.
   */
  async function queryContract(contractId, query = {}) {
    const nonce = resolveId(contractId);
    if (kindOf(store.get(nonce)) !== 'data') throw codeErr('not_data', 'Only a data contract is queried');
    const isObject = query !== null && typeof query === 'object' && !Array.isArray(query);
    const extra = isObject ? Object.keys(query).find((k) => !['where', 'q', 'offset'].includes(k)) : null;
    if (!isObject || extra !== undefined) throw codeErr('bad_query', `A query is {where, q, offset}${extra ? `, not ${String(extra).slice(0, 32)}` : ''}`);
    const { where = [], q = '', offset = 0 } = query;
    if (!Array.isArray(where)) throw codeErr('bad_query', 'where is a list of conditions');
    if (typeof q !== 'string') throw codeErr('bad_query', 'q is text');
    if (!Number.isSafeInteger(offset) || offset < 0) throw codeErr('bad_query', 'offset is a whole number of 0 or more');
    const events = await openCall(nonce, {
      method: 'POST', path: DATA_QUERY_PATH, headers: { 'content-type': 'application/json' }, body: JSON.stringify({ where, q, offset }),
    });
    let status = null;
    let text = '';
    let refused = null;
    let settled = null;
    for await (const ev of events) {
      if (ev.type === 'head') status = ev.status;
      else if (ev.type === 'chunk') text += ev.text;
      else if (ev.type === 'refused') refused = ev;
      else if (ev.type === 'settled') settled = ev;
    }
    if (refused) {
      const credit = refused.reason === 'no_credit';
      throw codeErr(credit ? 'no_credit' : 'refused', credit
        ? 'The contract has no credit for another query: top it up or end it'
        : `The seller refused the query: ${refused.reason}`, { status: refused.status, reason: refused.reason, retryAfter: retryAfterOf(refused) });
    }
    // Fix round 1: a receipt the buyer cannot accept pauses the contract; the query reports the pause as recorded.
    if (settled && settled.paused) {
      throw codeErr(settled.paused, `The seller's receipt for this query is not one the buyer accepts: the contract is paused (${settled.paused})`, { status, reason: settled.paused });
    }
    if (!Number.isInteger(status)) throw codeErr('no_answer', 'The seller sent no answer', { status: null });
    // Fix round 1: rows without the seller's receipt for them are not returned.
    if (!settled || !settled.receipt) throw codeErr('no_receipt', 'The seller answered without a receipt: no rows are returned', { status });
    let a = null;
    try { a = JSON.parse(text); } catch { a = null; }
    if (status >= 400) {
      const error = a && typeof a.error === 'string' && QUERY_ERRORS.has(a.error) ? a.error : 'query_failed';
      const message = a && typeof a.message === 'string' && a.message ? a.message.slice(0, 300) : error;
      throw codeErr(error, message, { status });
    }
    const page = a && Array.isArray(a.rows) && Number.isSafeInteger(a.total) && a.total >= 0
      && (a.nextOffset === null || (Number.isSafeInteger(a.nextOffset) && a.nextOffset >= 0));
    if (!page) throw codeErr('bad_answer', 'The seller\'s answer is not {rows, total, nextOffset}', { status });
    return { rows: a.rows, total: a.total, nextOffset: a.nextOffset, receipt: settled ? settled.receipt : null };
  }

  async function endContract(contractId, reason = 'buyer') {
    if (!END_REASONS.includes(reason)) throw new Error('A buyer ends a contract for term or buyer');
    const nonce = resolveId(contractId);
    const r = store.get(nonce);
    if (r.step !== 'done' || r.outcome !== 'active' || !LIVE.includes(r.state)) throw codeErr('not_live', 'The contract is not live');
    // Owner round: an open dispute stays open through the end (it still gets its finding); withdrawDispute closes it.
    const text = buildContractEndText({ nonce, by: 'buyer', reason, ts: now() });
    let c;
    try {
      c = await client.endContract(r.id, { text, signature: await signer.signMessage(text) });
    } catch (e) {
      // Wiring fix wave (audit 8): it had ended already, and the buyer was not told: read again, and closed out.
      if (!(e && e.code === 'CONTRACT_STATE')) throw e;
      await reread(nonce);
      if (LIVE.includes(store.get(nonce).state)) throw e;
      c = store.get(nonce);
    }
    save(nonce, { paused: null });
    observe(nonce, c && c.state ? c : { state: 'ended' });
    if (store.get(nonce).settledAt) return { state: store.get(nonce).state };
    // C4: the closing checkpoint at the totals both sides hold. Review I4: the first try is awaited; a seller that has
    // not yet learned of the end is tried again in the background.
    await closeOut(nonce).first;
    store.flush();
    return { state: store.get(nonce).state };
  }

  /**
   * A pause the gateway asks for (Task 8): only for a reason the buyer's own checks give (OUTSIDE_PAUSES). It goes
   * through the same path as 1C's own pauses: contract.paused, the owner's queue, the signed pause at Junction41.
   */
  async function pauseContract(contractId, reason) {
    if (!OUTSIDE_PAUSES.includes(reason)) throw codeErr('bad_reason', `A pause from outside 1C is for ${OUTSIDE_PAUSES.join(', ')}`);
    const nonce = resolveId(contractId);
    const r = store.get(nonce);
    if (r.step !== 'done' || r.outcome !== 'active' || !LIVE.includes(r.state)) throw codeErr('not_active', 'The contract is not active');
    await pause(nonce, reason);
    return { localId: nonce, paused: store.get(nonce).paused };
  }

  // ── 1F: the end-of-contract review ──
  const reviewOf = (r) => r.review || { rating: null, sent: false, tries: 0, nextAt: 0 };
  /** The harness's 1-5 rating: while the contract is live, or within RATING_WINDOW_MS of its end; the last one wins. */
  async function rateContract(contractId, rating) {
    if (!Number.isInteger(rating) || rating < 1 || rating > 5) throw codeErr('bad_rating', 'A rating is a whole number from 1 to 5');
    const nonce = resolveId(contractId);
    const r = store.get(nonce);
    const rv = reviewOf(r);
    const live = r.step === 'done' && r.outcome === 'active' && LIVE.includes(r.state);
    const ended = r.state === 'ended' && r.outcome === 'active' && (!Number.isInteger(r.endedAt) || now() < r.endedAt + RATING_WINDOW_S);
    if (rv.sent || rv.failed || rv.optedOut || !(live || ended)) {
      throw codeErr('rating_closed', 'A contract is rated while it is live, or within an hour of its end before its review is sent');
    }
    save(nonce, { review: { ...rv, rating } });
    if (r.state === 'ended') await sendReview(nonce); // ended and rated: sent now
    const after = reviewOf(store.get(nonce));
    return { localId: nonce, rating, sent: after.sent === true, optedOut: after.optedOut === true };
  }
  /** The signed review, sent once; a failure is tried again with the report backoff; CONTRACT_REVIEWED counts as sent. */
  async function sendReview(nonce) {
    const r = store.get(nonce);
    const rv = reviewOf(r);
    // Owner round: the owner turned public reviews off: this one is never sent, nor signed (not later either).
    if (!publicReviews()) {
      save(nonce, { review: { ...rv, optedOut: true } });
      log(`[contract] ${nonce.slice(0, 12)}… review not sent: public reviews are off`);
      return;
    }
    const s = measureSummary(ledgerOf(nonce).measure || freshMeasure());
    try {
      const text = buildContractReviewText({ nonce, ...s, rating: rv.rating || 0, ts: now() });
      await client.submitContractReview(r.id, { text, signature: await signer.signMessage(text) });
      save(nonce, { review: { ...rv, sent: true, sentAt: now() } });
    } catch (e) {
      if (e && e.code === 'CONTRACT_REVIEWED') { save(nonce, { review: { ...rv, sent: true, sentAt: now() } }); return; }
      // Review M4: a 401 is a session Junction41 dropped, not a refusal of the review: tried again with the backoff
      // (the agent's session cache signs in again within 10 minutes).
      if (refusedForGood(e) && e.statusCode !== 401) {
        save(nonce, { review: { ...rv, failed: e.code || String(e.statusCode) } });
        log(`[contract] ${nonce.slice(0, 12)}… review refused for good: ${e.code || e.message}`);
        return;
      }
      const tries = (rv.tries || 0) + 1;
      const backoff = Math.min((POLL_MIN_MS / 1000) * 2 ** (tries - 1), REPORT_MAX_MS / 1000);
      save(nonce, { review: { ...rv, tries, nextAt: now() + backoff } });
      log(`[contract] ${nonce.slice(0, 12)}… review not sent (${(e && (e.code || e.message)) || e}); again in ${backoff} s`);
    }
  }
  /** Each ended contract's review: sent once it is rated, or once the rating window has passed unrated. */
  async function sendReviewsDue() {
    for (const r of store.list()) {
      if (!mine(r) || !r.id || r.state !== 'ended' || r.outcome !== 'active') continue;
      const rv = reviewOf(r);
      if (rv.sent || rv.failed || rv.optedOut) continue;
      if (!Number.isInteger(r.endedAt)) { save(r.nonce, { endedAt: now() }); continue; } // ended before 1F: the window starts now
      if (rv.rating == null && now() < r.endedAt + RATING_WINDOW_S) continue;
      if (now() < (rv.nextAt || 0)) continue;
      await sendReview(r.nonce);
    }
  }

  // ── 1F: disputes ──
  /** Junction41's dispute, as the buyer keeps it: emitted once when it is found (or withdrawn). */
  function noteDispute(nonce, d) {
    const r = store.get(nonce);
    const was = r.dispute || null;
    const next = { id: String(d.id), state: String(d.state), how: d.how == null ? null : String(d.how), checkedAt: now() };
    save(nonce, { dispute: next });
    if (next.state !== 'open' && (!was || was.id !== next.id || was.state === 'open')) {
      emit('contract.dispute_resolved', { localId: nonce, contractId: r.id, state: store.get(nonce).state, reason: next.how,
        dispute: { id: next.id, state: next.state, how: next.how } });
    }
    return next;
  }
  async function refreshDispute(nonce) {
    const r = store.get(nonce);
    try {
      const d = noteDispute(nonce, await client.getContractDispute(r.id));
      // A finding for the buyer moves the term end (the paused time added back).
      if (d.state === 'found_buyer') observe(nonce, await client.getContract(r.id));
    } catch (e) {
      if (r.dispute) save(nonce, { dispute: { ...r.dispute, checkedAt: now() } });
      log(`[contract] ${nonce.slice(0, 12)}… dispute not read: ${e && e.message}`);
    }
  }
  /** Each open dispute not read for DISPUTE_CHECK_S is read again (a lost webhook is not a lost finding). */
  async function checkDisputesDue() {
    for (const r of store.list()) {
      if (!mine(r) || !r.id || !r.dispute || r.dispute.state !== 'open') continue;
      if (now() < (r.dispute.checkedAt || 0) + DISPUTE_CHECK_S) continue;
      await refreshDispute(r.nonce);
    }
  }
  /**
   * The owner disputes a divergence or a contradiction: a contradiction is sent as a proof with the receipts that
   * show it; otherwise the seller's furthest receipt is sent with both counts, for the seller to accept or reject.
   * 2B Task 4: a data answer its receipt does not name (receipt_result_hash), or a data receipt billing other units
   * than the query was (receipt_units), is disputed on the counts too.
   */
  async function dispute(nonce) {
    const r = store.get(nonce);
    if (!DISPUTABLE.includes(r.paused.reason)) throw codeErr('not_disputable', `A ${r.paused.reason} pause has no count to dispute`);
    if (r.dispute && r.dispute.state === 'open') throw codeErr('dispute_open', 'A dispute is open on this contract');
    if (r.paused.posted === false) {
      // Review M6: Junction41 disputes only a contract it holds paused; a pause it never recorded is posted again first.
      try {
        await postPause(nonce);
      } catch (e) {
        throw codeErr('pause_unrecorded', `Junction41 has not recorded this pause yet (${(e && (e.code || e.message)) || e}); try again`);
      }
    }
    const proof = contradiction(nonce);
    const c = countsOf(nonce);
    if (proof) {
      try {
        return await sendDispute(nonce, 'proof', proof.packs, c);
      } catch (e) {
        // Review I2: Junction41's check is the stricter one. A proof it refuses still leaves the count to dispute.
        if (!(e && /^CONTRACT_PROOF_/.test(String(e.code))) || !c.top || c.buyerUnits >= c.sellerUnits) throw e;
        log(`[contract] ${nonce.slice(0, 12)}… proof refused (${e.code}); disputing the count instead`);
      }
    }
    if (!c.top || c.buyerUnits >= c.sellerUnits) throw codeErr('no_evidence', 'No receipt counts more than the buyer did');
    return sendDispute(nonce, 'count', [c.top.pack], c);
  }
  async function sendDispute(nonce, basis, packs, c) {
    const r = store.get(nonce);
    const text = buildContractDisputeText({ nonce, basis, buyerUnits: c.buyerUnits, sellerUnits: c.sellerUnits, evidence: contractEvidenceHash(packs), ts: now() });
    const d = await client.openContractDispute(r.id, { text, signature: await signer.signMessage(text), evidence: packs });
    const kept = noteDispute(nonce, d);
    if (kept.state === 'found_buyer') { try { observe(nonce, await client.getContract(r.id)); } catch { /* read at the next check */ } }
    return { dispute: { id: kept.id, state: kept.state, how: kept.how } };
  }

  /** Owner round: the buyer withdraws its open dispute with its own signed text (paused, or after the end). */
  async function withdrawDispute(contractId) {
    const nonce = resolveId(contractId);
    const r = store.get(nonce);
    if (!r.id || !r.dispute || r.dispute.state !== 'open') throw codeErr('no_dispute', 'No dispute is open on this contract');
    const text = buildContractDisputeWithdrawText({ nonce, ts: now() });
    let d;
    try {
      d = await client.withdrawContractDispute(r.id, { text, signature: await signer.signMessage(text) });
    } catch (e) {
      // Found (or withdrawn) meanwhile: read what Junction41 holds, so the owner sees the finding.
      if (e && e.code === 'CONTRACT_DISPUTE_NONE') await refreshDispute(nonce);
      throw e;
    }
    const kept = noteDispute(nonce, d);
    return { dispute: { id: kept.id, state: kept.state, how: kept.how } };
  }

  async function pauseResolution(contractId, choiceIn, { acceptSellerCount = false } = {}) {
    if (!RESOLUTIONS.includes(choiceIn)) throw new Error('A pause resolves as resume, resume_accept_seller_count, resume_checkpoint, end, dispute or withdraw');
    const nonce = resolveId(contractId);
    const r = store.get(nonce);
    if (!r.paused) throw codeErr('not_paused', 'The contract is not paused');
    const accept = acceptSellerCount === true || choiceIn === 'resume_accept_seller_count';
    const choice = choiceIn === 'resume_accept_seller_count' ? 'resume' : choiceIn;
    if ((choice === 'resume' || choice === 'resume_checkpoint') && !accept) {
      // Fable fix A2: a dispute moves no count. Resuming past the buyer's own count takes the seller's (and resuming from
      // its checkpoint signs it): only when the owner says so.
      const gap = sellerCountGap({ ledger: ledgerOf(nonce) });
      if (gap) {
        const how = choice === 'resume_checkpoint'
          ? 'its checkpoint signs its count. Resume from the seller\'s checkpoint with acceptSellerCount (approvals resolve … resume_checkpoint --accept-seller-count)'
          : 'resuming takes its count. Resume and accept the seller\'s count (resume_accept_seller_count)';
        throw codeErr('confirm_seller_count', `The seller counts ${gap.sellerUnits} units, ${gap.extraUnits} more than your ${gap.ownUnits}: ${how}, `
          + 'or end the contract (ending never co-signs the disputed totals)', gap);
      }
    }
    if (choice === 'dispute') return dispute(nonce);
    if (choice === 'withdraw') return withdrawDispute(nonce);
    if (choice === 'end') return endContract(nonce, 'buyer');
    if (choice === 'resume' && r.paused.reason === 'receipt_backwards') {
      // Wiring fix wave (audit 3): the seller lost calls it had counted (it came back from an older record). Its own furthest
      // receipt is shown to it first and it takes its count back; without that the next receipt would go backwards again.
      let level = false;
      try {
        level = await bar.exclusive(nonce, 'resync', () => resyncNow(nonce));
      } catch (e) {
        if (e === STOP) throw e;
        log(`[contract] ${nonce.slice(0, 12)}… resync for the resume: ${e && e.message}`);
      }
      if (level !== true) {
        throw codeErr('seller_not_level', 'The seller did not take its own last receipt back into its count, so the next call would pause the contract again: '
          + 'try again later, resume from a checkpoint (resume_checkpoint: at the seller\'s lower count), or end the contract');
      }
    }
    if (choice === 'resume_checkpoint') {
      // The owner takes the seller's numbers: they are signed by both before calls resume.
      if (!(await checkpoint(nonce, { adopt: 'always' }))) throw codeErr('checkpoint_failed', 'The checkpoint did not complete');
    }
    const text = buildContractPauseText({ nonce, paused: false, ts: now() });
    const c = await client.pauseContract(r.id, { text, signature: await signer.signMessage(text) });
    // From here the comparison starts again at the seller's verified totals.
    edit(nonce, (L) => {
      // Fix round 2: with the receipt stopped unsettled, if any (the next one follows it).
      const held = L.stopped ? [...L.pending, L.stopped] : L.pending;
      const top = held.reduce((m, p) => (p.cumUnits > m.units ? { units: p.cumUnits, priceSats: p.cumPriceSats } : m), L.acc);
      L.acc = top;
      L.pending = [];
      L.stopped = null;
      // 2B fix wave 2 (N1): the seller's count taken here pays for the queries whose receipts were lost, as a signature
      // does: they leave the allowance, so no later total can charge them again.
      spendUnreceipted(L, top.units);
      L.own = { units: top.units };
    });
    // 1F: what was disputed (or let go) is not found again. Owner round: the receipts stay, so the first receipt after
    // the resume is checked against the last one before it.
    store.updateEvidence(nonce, (ev) => { ev.found = null; });
    save(nonce, { paused: null });
    observe(nonce, c && c.state ? c : { state: 'active' });
    return { state: store.get(nonce).state };
  }

  // ── Task 11: top-up, end, renew and not-served reports ─────────────────────────────────────────────────────────
  const topupProcs = new Map();

  function markTopup(nonce, i, patch) {
    store.update(nonce, (r) => { r.topups = r.topups.map((tu, j) => (j === i ? { ...tu, ...patch } : tu)); });
    store.flush();
  }

  /**
   * I10: a top-up passes the spend gate as contract_topup (the contract's budget covers every send), is sent to the
   * contract's Pay with its fee, and is reported with its signed J41-CONTRACT-TOPUP text. The intent is stored before
   * the send and the txid before the report, so a restart reports it again and never sends it again (C3).
   */
  async function topUp(contractId, amount, { force = false } = {}) {
    const nonce = resolveId(contractId);
    const r = store.get(nonce);
    if (r.step !== 'done' || r.outcome !== 'active' || !LIVE.includes(r.state)) throw codeErr('not_live', 'The contract is not live');
    if (r.mode === 'pass') throw codeErr('not_metered', 'A pass takes no top-up');
    // Fable fix A1: no money to a seller whose contract is paused or under an open dispute, unless the owner forces it.
    // Before the send: an auto top-up refused here is tried again once the contract runs.
    const disputed = Boolean(r.dispute && r.dispute.state === 'open');
    if (!force && (r.paused || r.state === 'paused' || disputed)) {
      throw codeErr('contract_paused', `The contract is ${disputed ? 'under an open dispute' : 'paused'}: no top-up (the owner can force one)`, { retryable: true });
    }
    if (!isAmount(amount)) throw codeErr('bad_amount', 'A top-up is a positive amount');
    // Review I2: a top-up is in progress from its entry (written before the send, with no await between this check and
    // that write) until it is reported or failed; one still being sent counts too, and so does one whose payment is
    // unknown until the owner settles it (settlePayment), so nothing is paid twice.
    if ((r.topups || []).some((tu) => tu.unknown && !tu.reported && !tu.failed)) throw codeErr('topup_in_progress', 'A top-up\'s payment is unknown: the owner settles it first (approvals list)');
    if ((r.topups || []).some((tu) => !tu.reported && !tu.failed)) throw codeErr('topup_in_progress', 'A top-up is still being sent or reported');
    const value = fromSats(toSats(String(amount)));
    const fee = feeOf(value);
    const outlay = toSats(value) + toSats(fee);
    const g = gateExternalSend({
      kind: 'contract_topup', jobId: nonce, toAddress: r.pay, amount: fromSats(outlay), amountSats: Number(outlay), jobPrice: Number(r.budget),
    });
    if (!g.allowed) throw codeErr('gate_refused', g.reason, { retryable: g.retryable === true });
    const outputs = [{ address: r.pay, amount: Number(value) }];
    if (toSats(fee) > 0n) outputs.push({ address: r.feePay, amount: Number(fee) });
    const i = (r.topups || []).length;
    const unsent = () => giveBackSend({ kind: 'contract_topup', jobId: nonce });
    try { saveBeforePaying(nonce, { topups: [...(r.topups || []), { amount: value, fee, at: now(), txid: null }] }); } catch (e) { unsent(); throw e; }
    let sent;
    try {
      sent = sendOutcome(await wallet.send(outputs), null);
    } catch (e) {
      sent = sendOutcome(null, e);
      if (!sent) {
        unsent();
        markTopup(nonce, i, { failed: `wallet: ${String(e && e.message).slice(0, 80)}` });
        throw codeErr('wallet', `The wallet did not send the top-up: ${e && e.message}`, { retryable: coinsWait(e) });
      }
      log(`[contract] ${nonce.slice(0, 12)}… the top-up of ${fromSats(outlay)} to ${r.pay} may have been broadcast (${String(e.message).slice(0, 80)})`);
    }
    if (!sent.txid) {
      markTopup(nonce, i, { unknown: true, recorded: true });
      try { recordSendOutcome({ kind: 'contract_topup', jobId: nonce, toAddress: r.pay, amount: fromSats(outlay), amountSats: Number(outlay), txid: null }); } catch (e) { log(`[contract] ledger: ${e.message}`); }
      emit('contract.payment_unknown', { localId: nonce, contractId: r.id || null, kind: 'topup', topup: i, amount: value, to: r.pay });
      throw codeErr('payment_unknown', 'The top-up may have been broadcast and no transaction id names it: check the wallet before topping up again');
    }
    const { txid } = sent;
    markTopup(nonce, i, { txid });
    try { recordSendOutcome({ kind: 'contract_topup', jobId: nonce, toAddress: r.pay, amount: fromSats(outlay), amountSats: Number(outlay), txid }); } catch (e) { log(`[contract] ledger: ${e.message}`); }
    if (typeof wallet.markPending === 'function') wallet.markPending({ txid, at: Date.now(), kind: 'contract-topup', amount: Number(fromSats(outlay)) });
    const tu = await reportTopup(nonce, i, TOPUP_FIRST_TRIES);
    if (topupOpen(tu)) retryTopups(nonce);
    return { txid, amount: value, fee, reported: Boolean(tu.reported), owed: Boolean(tu.owed) };
  }

  /**
   * Report top-up i, up to `tries` times (C3); its text is signed afresh each time (Ts within 10 minutes). Wiring fix wave
   * (audit 5, 6): it ends when Junction41 takes the payment or files its refund, or refuses it for good (the owner has it
   * then, with its transaction). Any other answer is not its last: the report is made again.
   */
  async function reportTopup(nonce, i, tries) {
    let delay = POLL_MIN_MS;
    for (let n = 0; n < tries; n += 1) {
      if (stopped) throw STOP;
      const r = store.get(nonce);
      const tu = r.topups[i];
      if (!topupOpen(tu)) return tu;
      const { txid } = tu;
      /** Still the transaction this top-up is named by (the owner may name another while this one's answer is on its way). */
      const same = () => { const t = store.get(nonce).topups[i]; return topupOpen(t) && t.txid === txid; };
      let code = null;
      let refused = false;
      try {
        const text = buildContractTopupText({ nonce, txid, amount: tu.amount, ts: now() });
        const c = await client.reportContractPayment(r.id, { txid, kind: 'topup', text, signature: await signer.signMessage(text) });
        if (!same()) { observe(nonce, c); continue; }
        const st = reportStatus(c);
        const dead = Boolean(c) && !AWAITS_IN.includes(c.state);
        if (st !== AWAITING || !dead) {
          // Money that reaches an ended contract is filed by Junction41 as a refund.
          const owed = st === 'refund_filed' || (dead && st === null && !(c.credited || []).some((p) => p.txid === txid));
          markTopup(nonce, i, { reported: true, reportedAt: now(), owed });
          if (owed) emit('contract.topup_owed', { localId: nonce, contractId: r.id, txid, amount: tu.amount });
          observe(nonce, c);
          return store.get(nonce).topups[i];
        }
        observe(nonce, c);
        code = AWAITING;
      } catch (e) {
        if (e === STOP) throw e;
        if (!same()) continue;
        code = String((e && (e.code || e.message)) || 'error').slice(0, 80);
        refused = paymentRefused(e);
        if (e && e.code === 'TXID_ALREADY_USED' && tu.txidBy !== 'owner') {
          // An earlier report landed and its answer was lost. W3 (M7): the contract says as what: credited, or filed as a
          // refund because the contract was over. Not read: the report is made again.
          let c = null;
          try { c = await client.getContract(r.id); } catch { /* asked again */ }
          if (!same()) continue;
          if (c) {
            const owed = !AWAITS_IN.includes(c.state) && !(c.credited || []).some((p) => p.txid === txid);
            markTopup(nonce, i, { reported: true, reportedAt: now(), owed });
            if (owed) emit('contract.topup_owed', { localId: nonce, contractId: r.id, txid, amount: tu.amount });
            observe(nonce, c);
            return store.get(nonce).topups[i];
          }
          refused = false;
        }
        log(`[contract] ${nonce.slice(0, 12)}… top-up report: ${e && e.message}`);
      }
      markTopup(nonce, i, { reportError: code, reportAttempts: (tu.reportAttempts || 0) + 1, ...(refused ? ownersTopup(txid, code) : {}) });
      if (refused) {
        emit('contract.payment_unknown', { localId: nonce, contractId: r.id || null, kind: 'topup', topup: i, amount: tu.amount, to: r.pay });
        return store.get(nonce).topups[i];
      }
      if (n + 1 < tries) {
        await nap(nonce, delay);
        delay = Math.min(delay * 2, REPORT_MAX_MS);
      }
    }
    return store.get(nonce).topups[i];
  }
  /** A top-up whose transaction Junction41 refused for good: back to the owner, never dropped (the money went out). */
  const ownersTopup = (txid, code) => ({ unknown: true, txid: null, refusedTxid: txid, ownerRefused: code });

  /** Keep reporting every sent, unreported top-up of a contract until each is reported (or this engine stops). */
  function retryTopups(nonce) {
    if (topupProcs.has(nonce)) return topupProcs.get(nonce);
    const p = (async () => {
      for (;;) {
        const i = (store.get(nonce).topups || []).findIndex(topupOpen);
        if (i < 0) return;
        await reportTopup(nonce, i, Infinity);
      }
    })().catch((e) => { if (e !== STOP) log(`[contract] ${nonce.slice(0, 12)}… top-up reports: ${e && e.message}`); })
      .finally(() => topupProcs.delete(nonce));
    topupProcs.set(nonce, p);
    return p;
  }

  /** At start: a top-up sent and not reported is reported again; one whose send may have gone out is never resent. */
  function resumeTopups(r) {
    (r.topups || []).forEach((tu, i) => {
      // Wiring fix wave (audit 5): a top-up given up before this version. Its money went out: reported again, or the owner's.
      const given = !tu.reported && tu.txid && /^report: (.+)$/.exec(String(tu.failed || ''));
      if (given) {
        const final = paymentRefused({ statusCode: 400, code: given[1] }) && !['UNAUTHORIZED', 'TIMEOUT', 'REQUEST_TIMEOUT'].includes(given[1]);
        markTopup(r.nonce, i, { failed: null, ...(final ? ownersTopup(tu.txid, given[1]) : {}) });
        if (final) emit('contract.payment_unknown', { localId: r.nonce, contractId: r.id || null, kind: 'topup', topup: i, amount: tu.amount, to: r.pay });
      }
      if (!tu.txid && !tu.failed && !tu.unknown) {
        markTopup(r.nonce, i, { unknown: true, recorded: false });
        log(`[contract] ${r.nonce.slice(0, 12)}… a top-up to ${r.pay} may have been broadcast before a restart and is not sent again: check the wallet, then settle it (approvals list)`);
        emit('contract.payment_unknown', { localId: r.nonce, contractId: r.id || null, kind: 'topup', topup: i, amount: tu.amount, to: r.pay });
      }
    });
    if ((store.get(r.nonce).topups || []).some(topupOpen)) retryTopups(r.nonce);
  }

  /**
   * The owner settles a payment the engine could not name (pay_unknown, or an unknown top-up) after checking the
   * wallet: `{ txid }` — it went out as that transaction, reported now (and counted, if it never was); or
   * `{ sent: false }` — it never went out: a first payment ends the contract, a top-up is failed. `topup` picks the
   * top-up by its index. A txid Junction41 refuses comes back to the owner, never sent again.
   *
   * Wiring fix wave (audit 5): a payment that went out and is still being reported is settled here too: its txid reports it
   * at once, another one takes its place, and "not sent" is taken only when Junction41's last answer is that no such
   * transaction exists (it was dropped and never mined).
   */
  async function settlePayment(contractId, o = {}) {
    const nonce = resolveId(contractId);
    const hasTxid = o.txid !== undefined;
    if (hasTxid === (o.sent === false) || (!hasTxid && o.sent !== false)) throw codeErr('bad_choice', 'Settle a payment with its txid, or with sent: false');
    if (hasTxid && !HEX64.test(String(o.txid))) throw codeErr('bad_txid', 'A txid is 64 lowercase hex');
    const r = store.get(nonce);
    if (o.topup !== undefined) {
      if (!Number.isInteger(o.topup) || o.topup < 0) throw codeErr('bad_topup', 'A top-up is named by its index, from 0');
      const i = o.topup;
      const tu = (r.topups || [])[i];
      if (!tu || tu.reported || tu.failed || !(tu.unknown || topupOpen(tu))) throw codeErr('not_unknown', 'That top-up is not waiting for the owner');
      if (!hasTxid) {
        if (!tu.unknown && tu.reportError !== 'TX_NOT_FOUND') throw paymentSent(tu.txid, tu.reportError);
        markTopup(nonce, i, { unknown: false, failed: 'owner: not sent' });
        return { settled: 'not_sent' };
      }
      const outlay = toSats(tu.amount) + toSats(tu.fee || '0');
      markTopup(nonce, i, { unknown: false, txid: o.txid, txidBy: tu.txid === o.txid ? tu.txidBy || null : 'owner', ownerRefused: null, refusedTxid: null, reportError: null, reportAttempts: 0, recorded: true });
      if (tu.recorded === false) {
        try { recordSendOutcome({ kind: 'contract_topup', jobId: nonce, toAddress: r.pay, amount: fromSats(outlay), amountSats: Number(outlay), txid: o.txid }); } catch (e) { log(`[contract] ledger: ${e.message}`); }
      }
      const done = await reportTopup(nonce, i, TOPUP_FIRST_TRIES);
      if (topupOpen(done)) retryTopups(nonce);
      return { settled: 'sent', txid: o.txid, reported: Boolean(done.reported) };
    }
    if (r.step !== 'pay_unknown' && !(r.step === 'paid' && r.txid)) throw codeErr('not_unknown', 'No first payment of this contract waits for the owner');
    if (!hasTxid) {
      if (r.step === 'paid' && r.reportError !== 'TX_NOT_FOUND') throw paymentSent(r.txid, r.reportError);
      finish(nonce, 'expired_unpaid', 'payment_not_sent');
      wake(nonce);
      return { settled: 'not_sent' };
    }
    const p = r.payUnknown || {};
    if (p.recorded === false) {
      try { recordSendOutcome({ kind: 'contract_initial', jobId: nonce, toAddress: r.pay, amount: p.amount, amountSats: Number(toSats(p.amount)), txid: o.txid }); } catch (e) { log(`[contract] ledger: ${e.message}`); }
    }
    save(nonce, {
      step: 'paid', txid: o.txid, txidBy: r.txid === o.txid ? r.txidBy || null : 'owner', paidAt: now(), reportError: null, reportAttempts: 0,
      ...(r.payUnknown ? { payUnknown: { ...p, recorded: true, refused: null, txid: null, settledAt: now() } } : {}),
    });
    if (running.has(nonce)) wake(nonce);
    else launch(nonce);
    return { settled: 'sent', txid: o.txid };
  }
  const paymentSent = (txid, answer) => codeErr('payment_sent', `That payment went out as ${txid} and is being reported (Junction41's last answer: ${answer || 'none yet'}): "not sent" is taken only once Junction41 finds no such transaction`);

  /**
   * C2: a renewal is a new contract (new keys, a new nonce) naming its predecessor, through requestContract, so the
   * spend gate and the binding apply again. Carry:all only between metered contracts.
   */
  function renewContract(contractId, { carryCredit = false } = {}) {
    const pred = resolveId(contractId);
    const r = store.get(pred);
    if (r.step !== 'done' || r.outcome !== 'active' || !LIVE.includes(r.state)) throw codeErr('not_live', 'The contract is not live');
    if (carryCredit && r.mode !== 'metered_term') throw codeErr('carry_needs_metered', 'Carry:all needs a metered contract');
    // 2B: a renewal is for the same kind and dataset (Junction41's CONTRACT_PRED_MISMATCH).
    return requestContract({
      agentId: r.agentId || undefined, seller: r.seller, listingId: r.listing, kind: kindOf(r), ...(kindOf(r) === 'data' ? { datasetId: r.datasetId } : {}),
      mode: r.mode, term: r.term ?? undefined,
      budget: r.budget, deposit: r.deposit ?? undefined, sovguard: r.sovguard, binding: r.binding, pred, carry: carryCredit ? 'all' : '0',
    });
  }

  /**
   * The switch (R10): at the predecessor's effective term end (extensions included), once the calls in flight on it
   * have finished (at most SWITCH_DRAIN_S), the predecessor ends with its closing checkpoint (C4). Until then it
   * serves; a predecessor no longer live needs nothing. Returns whether the switch is done; retried by switchDue()
   * and at start.
   */
  async function switchOver(nonce) {
    const rec = store.get(nonce);
    const pred = rec.pred && store.has(rec.pred) ? store.get(rec.pred) : null;
    try {
      if (pred && mine(pred) && pred.outcome === 'active' && LIVE.includes(pred.state)) {
        // Owner round: an open dispute no longer holds the switch: ending keeps it, and it goes on to its finding.
        const end = switchAt(rec, pred);
        if (end === null || now() < end) return false;
        for (const until = now() + SWITCH_DRAIN_S; bar.inFlight(pred.nonce) > 0 && now() < until && !stopped;) await sleep(250);
        await endContract(pred.nonce, 'buyer');
      }
      save(nonce, { switchPending: false, switchedAt: now() });
      return true;
    } catch (e) {
      log(`[contract] ${nonce.slice(0, 12)}… switch from ${String(rec.pred).slice(0, 12)}…: ${e && e.message}`);
      return false;
    }
  }

  /** Every renewal whose switch is due (its predecessor's term end has passed): switched, one at a time. */
  async function switchDue() {
    for (const r of store.list()) {
      if (mine(r) && r.switchPending && r.outcome === 'active' && !switching.has(r.nonce)) {
        switching.add(r.nonce);
        try { await switchOver(r.nonce); } finally { switching.delete(r.nonce); }
      }
    }
  }

  /** C2: a predecessor's settlement credits each Carry:all renewal the amount Junction41 carried, once. */
  async function creditCarried(pred) {
    for (const r of store.list()) {
      if (!mine(r) || r.pred !== pred.nonce || r.carry !== 'all' || r.carriedSats !== undefined || !r.id) continue;
      let c;
      try { c = await client.getContract(r.id); } catch (e) { log(`[contract] carried credit: ${e.message}`); continue; }
      if (!c || c.nonce !== r.nonce || c.carriedAmount === null || c.carriedAmount === undefined) continue;
      const carried = toSats(String(c.carriedAmount));
      const L = pred.ledger || {};
      const own = L.balance !== undefined && L.cp && L.cp.final ? signedSats(L.balance) + BigInt(L.acc.priceSats) - toSats(String(L.cp.price)) : null;
      if (own !== null && own !== carried) log(`[contract] ${r.nonce.slice(0, 12)}… carried ${fromSats(carried)}, the buyer's count says ${signedAmount(own)}`);
      save(r.nonce, { carriedSats: carried.toString() });
    }
  }

  /**
   * R4: each closed hour (of the last two) in which more than 25% of calls failed is reported once, signed with the
   * contract's Ed25519 key.
   */
  async function fileNotServed(contractId) {
    const nonce = resolveId(contractId);
    const r = store.get(nonce);
    const L = ledgerOf(nonce);
    const cur = Math.floor(now() / 3600);
    const filed = [];
    for (const h of [L.prevHour, L.hour]) {
      if (!h || h.h >= cur || (L.filedHours || []).includes(h.h)) continue;
      if (!(h.calls > 0 && h.failed * 100 > h.calls * NOT_SERVED_PCT)) continue;
      const sk = store.key(nonce, 'buyerSigSk');
      if (!sk) throw codeErr('no_key', 'The contract\'s keys are gone');
      const text = buildContractNotServedText({ nonce, from: h.h * 3600, to: (h.h + 1) * 3600, failed: h.failed, total: h.calls, ts: now() });
      const sig = hex(ed25519.sign(Buffer.from(text, 'utf8'), new Uint8Array(sk)));
      await client.postNotServedReport(r.id, { text, sig });
      edit(nonce, (l) => { l.filedHours = [...(l.filedHours || []), h.h].slice(-48); });
      filed.push(h.h);
    }
    store.flush();
    return { filed: filed.length };
  }

  return {
    requestContract,
    onContractEvent,
    contractCall,
    queryContract,
    pauseContract,
    switchDue,
    postPausesDue,
    pauseResolution,
    endContract,
    withdrawDispute,
    topUp,
    settlePayment,
    renewContract,
    fileNotServed,
    checkDisputesDue,
    rateContract,
    sendReviewsDue,
    /** Resume every unfinished process (I11), top-up report and renewal switch. */
    start() {
      stopped = false;
      for (const r of store.list()) {
        if (!mine(r)) continue;
        // 2B final fix wave (I3): queries that were out when the last run ended were sent, and their receipts are lost.
        if (!started && r.ledger && r.ledger.out > 0) edit(r.nonce, (L) => { L.unreceipted += L.out; L.out = 0; });
        // Fix round 3: a run that was killed may have left calls at the seller, as a lost connection does.
        if (!started && r.ledger && r.ledger.open) edit(r.nonce, (L) => { L.lostAt = now(); });
        if (STEPS[r.step]) launch(r.nonce);
        resumeTopups(r);
        if (r.state === 'ended' && r.step === 'done' && r.outcome === 'active' && !r.settledAt) closeOut(r.nonce);
      }
      started = true;
      rereadAll().catch((e) => { if (e !== STOP) log(`[contract] contracts not read from Junction41: ${e && e.message}`); });
      switchDue();
    },
    /** Settles once every top-up report this engine is retrying has ended. */
    whenTopupsReported(localId) {
      return topupProcs.get(localId) || Promise.resolve();
    },
    stop() {
      stopped = true;
      // Wiring fix wave (audit 3): a clean stop: nothing was out on these, so the next run starts level.
      for (const nonce of opened) if (store.has(nonce) && !bar.inFlight(nonce)) edit(nonce, (L) => { L.open = false; });
      opened.clear();
      for (const nonce of wakers.keys()) wake(nonce);
      store.flush();
    },
    /** Settles once the contract's closing checkpoint process (review I4) has ended. */
    whenClosed(localId) {
      const c = closing.get(localId);
      return c ? c.done : Promise.resolve();
    },
    /** The process's outcome once it ends (null when stopped). */
    whenDone(localId) {
      return running.get(localId) || Promise.resolve(store.has(localId) ? store.get(localId).outcome : null);
    },
    listContracts() {
      return store.list().filter(mine);
    },
  };
}

/**
 * The payments of a buyer contract record that wait for the owner to settle them: a first payment in pay_unknown,
 * and each top-up whose payment is unknown. `topup` is the index the owner settles it by. Wiring fix wave (audit 5): and a
 * payment that went out (`txid`) and that Junction41 has refused, or not taken after REPORTS_BEFORE_OWNER reports (those go
 * on: `reporting`); `refused` is its last answer.
 */
function unknownPayments(rec) {
  const out = [];
  if (rec && rec.step === 'pay_unknown') {
    const p = rec.payUnknown || {};
    out.push({ kind: 'initial', amount: p.amount || null, to: p.to || rec.pay || null, at: p.at ?? null, refused: p.refused || null, ...(p.txid ? { txid: p.txid } : {}) });
  }
  ((rec && rec.topups) || []).forEach((tu, i) => {
    if (tu.unknown && !tu.reported && !tu.failed) {
      out.push({ kind: 'topup', topup: i, amount: tu.amount, fee: tu.fee || null, to: rec.pay || null, at: tu.at ?? null, refused: tu.ownerRefused || null, ...(tu.refusedTxid ? { txid: tu.refusedTxid } : {}) });
    }
  });
  for (const { answer, attempts, ...p } of unreportedPayments(rec)) if (attempts >= REPORTS_BEFORE_OWNER) out.push({ ...p, refused: answer, reporting: true });
  return out;
}
/**
 * Wiring fix wave (audit 5): the payments that went out and that Junction41 has not taken yet, each still being reported:
 * the transaction, how often it was reported, and Junction41's last answer (null: none yet).
 */
function unreportedPayments(rec) {
  const out = [];
  if (rec && rec.step === 'paid' && rec.txid) {
    out.push({ kind: 'initial', txid: rec.txid, amount: rec.price || null, fee: rec.fee || null, to: rec.pay || null, at: rec.paidAt ?? null, attempts: rec.reportAttempts || 0, answer: rec.reportError || null });
  }
  ((rec && rec.topups) || []).forEach((tu, i) => {
    if (topupOpen(tu)) {
      out.push({ kind: 'topup', topup: i, txid: tu.txid, amount: tu.amount, fee: tu.fee || null, to: rec.pay || null, at: tu.at ?? null, attempts: tu.reportAttempts || 0, answer: tu.reportError || null });
    }
  });
  return out;
}

module.exports = {
  createBuyerEngine, createCheckpointBarrier, signsUnlessStopped, dataCeiling, spendUnreceipted, QUIET_WAIT_MS, feeOf, effectiveEnd, switchAt, unknownPayments, unreportedPayments, KIND_OF_SERVICE, SWITCH_DRAIN_S, RESOLUTIONS, DISPUTABLE, sellerCountGap,
  freshMeasure, measureCall, measureSummary, RATING_WINDOW_MS, neverConnected,
};
