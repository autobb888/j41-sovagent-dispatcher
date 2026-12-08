'use strict';
/**
 * Buyer deposit rail — plan, resolve /j41/deposit/report, sign, POST, --wait.
 * CLI is the impure rind (broadcast, keys, prompts). Never derive the report
 * origin from a NVIDIA grant; listing hints go through resolveListingDispatcherBase
 * (required /j41/health), not a minted-path tautology.
 */
const crypto = require('crypto');
const { planHirePayment } = require('./hire-pay');
const { parseVrscAmount, txConfirmations } = require('./wallet');
const { listingPublicUrlHint } = require('./buyer-access');
const {
  depositReportUrl,
  isDispatcherProxyBase,
  resolveListingDispatcherBase,
} = require('./buyer-proxy-url');

const DEPOSIT_WAIT_TIMEOUT_MS = 180000;
const DEPOSIT_POLL_INTERVAL_MS = 5000;

function depositNoPublicUrlMessage(buyer, seller) {
  const b = buyer || '<buyer>';
  const s = seller || '<seller>';
  return `No dispatcher /j41/deposit/report URL. Poll-only sellers cannot credit CLI deposits. ` +
    `Run: j41-dispatcher access ${b} ${s} — seller must set publicUrl / --webhook-url.`;
}

function parseDepositAmount(amountStr) {
  if (typeof amountStr !== 'string') {
    return { ok: false, code: 'BAD_AMOUNT', reason: '--amount is required (positive decimal string)' };
  }
  const parsed = parseVrscAmount(amountStr);
  if (!parsed.ok) return { ok: false, code: 'BAD_AMOUNT', reason: parsed.error };
  return { ok: true, amount: amountStr.trim(), sats: parsed.sats };
}

function resolveDepositDestination({ payInfo, listing, topupAddress } = {}) {
  const iAddress = payInfo && (payInfo.iAddress || payInfo.iaddress);
  if (!iAddress || typeof iAddress !== 'string') {
    return {
      ok: false,
      code: 'DEPOSIT_NOT_SELLER',
      reason: 'seller i-address is required; refusing R-address or 402 topupAddress as the spend destination',
    };
  }
  const expectedRecipients = [iAddress];
  const listingPay = listing && listing.payaddress;
  if (listingPay && listingPay === iAddress && !expectedRecipients.includes(listingPay)) {
    expectedRecipients.push(listingPay);
  }
  if (topupAddress && topupAddress === iAddress && !expectedRecipients.includes(topupAddress)) {
    expectedRecipients.push(topupAddress);
  }
  return { ok: true, toAddress: iAddress, iAddress, expectedRecipients };
}

function planBuyerDeposit({
  pending, now, force, backstopMs, toAddress, iAddress, sellerRAddress,
} = {}) {
  if (toAddress && iAddress && toAddress !== iAddress) {
    return {
      ok: false,
      code: 'DEPOSIT_NOT_SELLER',
      reason: 'deposit toAddress must be the seller i-address, not an R-address or 402 topupAddress',
    };
  }
  if (toAddress && sellerRAddress && toAddress === sellerRAddress && (!iAddress || toAddress !== iAddress)) {
    return {
      ok: false,
      code: 'DEPOSIT_NOT_SELLER',
      reason: 'deposit toAddress must be the seller i-address, not the R-address',
    };
  }
  return planHirePayment({ pending, now, force, backstopMs });
}

async function resolveDepositReportUrl({
  grant, listing, publicUrlHint, fetchImpl, buyerId, seller,
} = {}) {
  if (grant && grant.endpointUrl && isDispatcherProxyBase(grant.endpointUrl)) {
    try {
      return { ok: true, url: depositReportUrl(grant.endpointUrl), source: 'grant' };
    } catch {
      return { ok: false, code: 'DEPOSIT_NO_PUBLIC_URL', message: depositNoPublicUrlMessage(buyerId, seller) };
    }
  }
  const hint = publicUrlHint || listingPublicUrlHint(listing);
  if (!hint) {
    return { ok: false, code: 'DEPOSIT_NO_PUBLIC_URL', message: depositNoPublicUrlMessage(buyerId, seller) };
  }
  try {
    const minted = await resolveListingDispatcherBase(hint, {
      grant,
      fetchImpl,
      failCode: 'DEPOSIT_NO_PUBLIC_URL',
    });
    return { ok: true, url: depositReportUrl(minted), source: 'listing' };
  } catch (e) {
    return {
      ok: false,
      code: e.code || 'DEPOSIT_NO_PUBLIC_URL',
      message: e.message || depositNoPublicUrlMessage(buyerId, seller),
    };
  }
}

function buildSignedDepositReport({
  buyerVerusId, sellerVerusId, txid, amount, nonce, timestamp,
  wif, network, signMessage: signFn, buildMessage,
} = {}) {
  const n = nonce || crypto.randomBytes(16).toString('hex');
  const ts = timestamp != null ? timestamp : Math.floor(Date.now() / 1000);
  const build = buildMessage || ((params) => {
    const { buildDepositReportMessage } = require('@junction41/sovagent-sdk/dist/index.js');
    return buildDepositReportMessage(params);
  });
  const message = build({ buyerVerusId, sellerVerusId, txid, amount, nonce: n, timestamp: ts });
  let signature;
  if (typeof signFn === 'function') {
    signature = signFn(wif, message, network);
  } else {
    const { signMessage } = require('@junction41/sovagent-sdk/dist/index.js');
    signature = signMessage(wif, message, network);
  }
  return { buyerVerusId, sellerVerusId, txid, amount, nonce: n, timestamp: ts, signature, message };
}

function classifyDepositReport({ status, body } = {}) {
  const b = body && typeof body === 'object' ? body : {};
  const code = b.code || null;
  const message = String(b.message || b.error || '');
  if (b.credited === true) {
    return { kind: 'credited', accepted: true, credited: true, code, message, status, body: b };
  }
  if (/already processed/i.test(message)) {
    return { kind: 'already_processed', accepted: true, credited: true, code, message, status, body: b };
  }
  const replay = status === 409 || code === 'REPLAY' || /\bREPLAY\b/i.test(message);
  if (replay) {
    return { kind: 'replay', accepted: false, credited: false, code: code || 'REPLAY', message, status, body: b };
  }
  if (status === 200 && code !== 'BAD_SIGNATURE') {
    return { kind: 'pending', accepted: true, credited: false, code, message, status, body: b };
  }
  return {
    kind: 'error',
    accepted: false,
    credited: false,
    code: code || 'DEPOSIT_REPORT_FAILED',
    message,
    status,
    body: b,
  };
}

function asClassified(result) {
  if (result && typeof result.kind === 'string') return result;
  return classifyDepositReport(result);
}

async function postDepositReport(url, report, fetchImpl) {
  const doFetch = fetchImpl || globalThis.fetch;
  const res = await doFetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      buyerVerusId: report.buyerVerusId,
      sellerVerusId: report.sellerVerusId,
      txid: report.txid,
      amount: report.amount,
      nonce: report.nonce,
      timestamp: report.timestamp,
      signature: report.signature,
    }),
  });
  let body = {};
  try { body = await res.json(); } catch { body = {}; }
  return classifyDepositReport({ status: res.status, body });
}

async function waitForDepositCredit({
  txid,
  amount,
  wait = false,
  timeoutMs = DEPOSIT_WAIT_TIMEOUT_MS,
  intervalMs = DEPOSIT_POLL_INTERVAL_MS,
  now = () => Date.now(),
  sleep = (ms) => new Promise((r) => setTimeout(r, ms)),
  requiredConfirmations: reqConf,
  txConfirmations: txConf,
  getTxStatus,
  postReport,
  buildReport,
} = {}) {
  if (typeof reqConf !== 'function') {
    reqConf = require('./deposit-watcher').requiredConfirmations;
  }
  if (typeof txConf !== 'function') {
    txConf = txConfirmations;
  }

  let first;
  try { first = asClassified(await postReport(await buildReport())); }
  catch (e) {
    return { ok: false, code: 'DEPOSIT_REPORT_FAILED', credited: false, pending: false, message: e.message };
  }
  if (first.kind === 'replay') {
    return { ok: false, code: 'DEPOSIT_REPLAY', credited: false, pending: false, message: first.message };
  }
  if (first.kind === 'error') {
    return {
      ok: false,
      code: first.code || 'DEPOSIT_REPORT_FAILED',
      credited: false,
      pending: false,
      message: first.message,
    };
  }
  if (first.kind === 'credited' || first.kind === 'already_processed') {
    return { ok: true, code: null, credited: true, pending: false, report: first };
  }
  if (!wait) {
    return { ok: true, code: null, credited: false, pending: true, report: first };
  }

  const required = reqConf(Number(amount));
  const deadline = now() + timeoutMs;
  while (now() < deadline) {
    let confs = 0;
    if (typeof getTxStatus === 'function') {
      try { confs = txConf(await getTxStatus(txid)); } catch { confs = 0; }
    }
    if (confs >= required) break;
    const remaining = deadline - now();
    if (remaining <= 0) break;
    await sleep(Math.min(intervalMs, remaining));
  }

  let second;
  try { second = asClassified(await postReport(await buildReport())); }
  catch {
    return {
      ok: true,
      code: 'DEPOSIT_WAIT_TIMEOUT',
      credited: false,
      pending: true,
      message: 'DEPOSIT_WAIT_TIMEOUT: seller has not credited the deposit yet.',
    };
  }
  if (second.kind === 'credited' || second.kind === 'already_processed') {
    return { ok: true, code: null, credited: true, pending: false, report: second };
  }
  if (second.kind === 'replay') {
    // Spec: success (exit 0, do not re-spend) after an accepted report this
    // invocation — not a claim that the meter credited. First POST may have
    // been only pending / waiting-for-confs.
    return {
      ok: true,
      code: null,
      credited: false,
      pending: false,
      alreadyReported: true,
      report: second,
    };
  }
  // Seller hard refuse (SENDER_MISMATCH / BAD_SIGNATURE / …) must not look like
  // a soft wait timeout — money moved, credit will not land from re-POSTing.
  if (second.kind === 'error') {
    return {
      ok: false,
      code: second.code || 'DEPOSIT_REPORT_FAILED',
      credited: false,
      pending: false,
      message: second.message,
      report: second,
    };
  }
  return {
    ok: true,
    code: 'DEPOSIT_WAIT_TIMEOUT',
    credited: false,
    pending: true,
    message: 'DEPOSIT_WAIT_TIMEOUT: seller has not credited the deposit yet.',
    report: second,
  };
}

// ── Final review I4: a deposit sends with the discipline of a job payment ──
//
// `deposit` awaited sendMultiPayment bare: a throw left no intent, no spend-ledger line and no
// stamp (the next SDK's err.txid of an ambiguous broadcast was dropped), a 2xx without a txid was
// saved as a txid (JSON.stringify(body)), and an autonomous caller that reran after a timeout sent
// a second deposit. Now, like buyer-pay.payJobAndRecord:
//  - an intent is written to the buyer's unrecorded-payments store BEFORE the send, exclusively
//    per seller (key dep:<seller's resolved i-address>, the deposit destination; hire-duration
//    Task 2, carried N2: it was the seller as typed, so `seller@` and its i-address were not
//    exclusive): a kill during the send leaves it, and two concurrent deposits to one seller make
//    one send;
//  - a send that threw is judged by money-outcome.sendFailure: nothing left (the intent goes) or
//    ambiguous (kept, with err.txid when the SDK knows it); a non-txid return is ambiguous;
//  - the store, wallet-pending and the spend ledger are each written whatever happens to the
//    others, the spend line in every mode (an uncertain send counts against the caps);
//  - the entry is dropped only once the seller ACCEPTED the report of that txid. Otherwise it stays
//    and blocks the next deposit to that seller: `report-deposit --txid` reports it again (and drops
//    it once accepted), `deposit --clear-unreported` removes it by hand at a terminal.
// Deposits are repeat-by-design (402 top-ups): one reported deposit never blocks the next.

const { isTxid, sendFailure } = require('./money-outcome');
const { ownerRunning, FILENAME: UNRECORDED_FILENAME } = require('./unrecorded-payments');

/**
 * The unrecorded-payments key of a deposit to the seller at `sellerAddress` (one open deposit per
 * seller). Pass the seller's RESOLVED i-address (resolveDepositDestination's iAddress, which is
 * the deposit destination), never the seller as typed: a name and an i-address for one seller
 * must name one entry (carried N2).
 */
function depKey(sellerAddress) {
  return `dep:${String(sellerAddress == null ? '' : sellerAddress).trim().toLowerCase()}`;
}

/** A deposit to this seller is on file: the refusal that says what it is. */
function depositOnFileRefusal(entry, { seller = '<seller>', buyer = '<buyer>' } = {}) {
  const amount = entry && entry.amount != null ? entry.amount : '<amount>';
  const clear = `\`j41-dispatcher deposit ${buyer} ${seller} --clear-unreported\` at a terminal`;
  if (entry && isTxid(entry.txid)) {
    return {
      ok: false, code: 'DEPOSIT_UNREPORTED', txid: entry.txid, retryable: true, broadcast: false,
      message: `Deposit ${entry.txid} to ${seller} is on file and the seller has not accepted its report. Not depositing again: run \`j41-dispatcher report-deposit ${buyer} ${seller} --txid ${entry.txid} --amount ${amount}\` (it clears this once the seller accepts it). If the seller will never accept it, check the wallet, then remove it with ${clear}.`,
    };
  }
  if (ownerRunning(entry)) {
    const pid = String(entry.owner).split(':')[0];
    return {
      ok: false, code: 'DEPOSIT_IN_PROGRESS', txid: null, retryable: true, broadcast: false,
      message: `Another deposit to ${seller} is being sent right now (process ${pid}). Not depositing again.`,
    };
  }
  return {
    ok: false, code: 'DEPOSIT_AMBIGUOUS', txid: null, broadcast: false,
    message: `A deposit to ${seller} may already have been broadcast, and its txid is not known. Not depositing again: check the buyer wallet for it. Found it: \`j41-dispatcher report-deposit ${buyer} ${seller} --txid <txid> --amount ${amount}\` reports it (and clears this once accepted). Sure it never left: run deposit with --force.`,
  };
}

/**
 * Send a deposit and report it. Returns
 *  { ok: true, txid, report }                          sent, and the seller accepted the report
 *  { ok: false, code: 'DEPOSIT_PENDING', broadcast: false }        the store cannot be used: nothing sent
 *  { ok: false, code: 'DEPOSIT_UNREPORTED'|'DEPOSIT_IN_PROGRESS'|'DEPOSIT_AMBIGUOUS', broadcast: false }
 *                                                      a deposit to this seller is on file: nothing sent
 *  { ok: false, code: 'DEPOSIT_FAILED', broadcast: false }         nothing left (a pre-broadcast failure)
 *  { ok: false, code: 'DEPOSIT_AMBIGUOUS', txid: null }            may have left, txid unknown (kept)
 *  { ok: false, code: <report code>, txid, report }                left; the seller did not accept the report (kept)
 *  { ok: false, code: 'DEPOSIT_LOCAL_WRITE_FAILED', txid, reported } left; a local record of it failed
 * `report(txid)` resolves a waitForDepositCredit result ({ ok, code, credited, pending, message }).
 */
async function sendDepositWithIntent({
  store, seller, buyer, amount, toAddress, outputs, send, replace = null, savePending = null,
  recordSpend = null, report, now = Date.now, sdkFlagged,
} = {}) {
  const hints = { seller, buyer };
  if (!store || typeof store.begin !== 'function') {
    return { ok: false, code: 'DEPOSIT_PENDING', broadcast: false, message: 'Nothing was sent: no store for the deposit intent (a deposit is never sent without one).' };
  }
  // Carried N2: keyed on the destination, the seller's resolved i-address. No address, no deposit.
  if (typeof toAddress !== 'string' || !toAddress.trim()) {
    return { ok: false, code: 'DEPOSIT_NOT_SELLER', broadcast: false, message: 'Nothing was sent: the seller i-address is not resolved (a deposit is keyed and sent to it).' };
  }
  const key = depKey(toAddress);
  let claim;
  try {
    claim = store.begin(key, { kind: 'deposit', amount, seller, toAddress, at: now() }, replace);
  } catch (e) {
    return { ok: false, code: 'DEPOSIT_PENDING', broadcast: false, message: `Nothing was sent: ${UNRECORDED_FILENAME} cannot be used (${e.message}). Refusing to deposit (fail closed): it may name a deposit to this seller.` };
  }
  if (!claim.ok) return depositOnFileRefusal(claim.current, hints);

  let txid = null;
  let ambiguous = false;
  let sendError = null;
  try {
    txid = await send(outputs);
  } catch (e) {
    const f = sendFailure(e, sdkFlagged === undefined ? {} : { flagged: sdkFlagged });
    if (!f.ambiguous) {
      let kept = '';
      try { store.drop(key); } catch (de) { kept = ` (its intent stays in ${UNRECORDED_FILENAME}: ${de.message}; once you have checked the wallet, run with --force)`; }
      return { ok: false, code: 'DEPOSIT_FAILED', broadcast: false, message: `${(e && e.message) || String(e)}${kept}` };
    }
    ambiguous = true;
    txid = f.txid;
    sendError = (e && e.message) || String(e);
  }
  // Today's SDK hands back JSON.stringify(body) for a 2xx without a txid: not a txid.
  if (!ambiguous && !isTxid(txid)) { ambiguous = true; txid = null; }

  const writeErrors = [];
  const amb = ambiguous ? { ambiguous: true } : {};
  try { store.update(key, { txid, inflight: false, sentAt: now(), ...amb }); } catch (e) {
    writeErrors.push(`${UNRECORDED_FILENAME} could not be updated (${e.message}); its entry still blocks a second deposit`);
  }
  if (typeof savePending === 'function') {
    try { savePending({ txid, at: now(), kind: 'deposit', amount, ...amb }); } catch (e) { writeErrors.push(`wallet-pending.json could not be written (${e.message})`); }
  }
  if (typeof recordSpend === 'function') {
    // Fix round 1 (I3): keyed on the resolved address (the gate's key), never the seller as typed.
    try { recordSpend({ kind: 'deposit', jobId: toAddress, toAddress, amount, txid }); } catch (e) { writeErrors.push(`the spend ledger could not be written (${e.message})`); }
  }
  const writeNote = writeErrors.length ? ` Also: ${writeErrors.join('; ')}.` : '';
  if (!txid) {
    return {
      ok: false, code: 'DEPOSIT_AMBIGUOUS', txid: null,
      message: `The deposit may have been broadcast${sendError ? ` (${sendError})` : ''}, and its txid is not known. Do NOT deposit again: check the buyer wallet for it. Found it: \`j41-dispatcher report-deposit ${buyer || '<buyer>'} ${seller} --txid <txid> --amount ${amount}\`.${writeNote}`,
    };
  }

  let result;
  try { result = await report(txid); } catch (e) {
    result = { ok: false, code: 'DEPOSIT_REPORT_FAILED', credited: false, pending: false, message: (e && e.message) || String(e) };
  }
  if (result && result.ok) {
    try { store.drop(key); } catch { /* a leftover entry with a txid only makes the next deposit refuse until reported */ }
  }
  const rerun = `Do NOT deposit again: \`j41-dispatcher report-deposit ${buyer || '<buyer>'} ${seller} --txid ${txid} --amount ${amount}\` reports this same txid.`;
  if (writeErrors.length) {
    return {
      ok: false, code: 'DEPOSIT_LOCAL_WRITE_FAILED', txid, ambiguous, reported: !!(result && result.ok), report: result,
      message: `Deposit ${txid} was broadcast${result && result.ok ? ' and reported' : ''}, but ${writeErrors.join('; ')}. Keep this txid.${result && result.ok ? '' : ` ${rerun}`}`,
    };
  }
  if (!result || !result.ok) {
    return {
      ok: false, code: (result && result.code) || 'DEPOSIT_REPORT_FAILED', txid, ambiguous, report: result,
      message: `Deposit ${txid} was broadcast, and the seller has not accepted its report (${(result && result.message) || 'no answer'}). It stays on file. ${rerun}`,
    };
  }
  return { ok: true, txid, ambiguous, report: result };
}

module.exports = {
  depKey,
  depositOnFileRefusal,
  sendDepositWithIntent,
  depositNoPublicUrlMessage,
  parseDepositAmount,
  resolveDepositDestination,
  planBuyerDeposit,
  resolveDepositReportUrl,
  buildSignedDepositReport,
  classifyDepositReport,
  postDepositReport,
  waitForDepositCredit,
  DEPOSIT_WAIT_TIMEOUT_MS,
  DEPOSIT_POLL_INTERVAL_MS,
};
