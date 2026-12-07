#!/usr/bin/env node
/**
 * Payment backfill — pay each job's agent (+ platform fee) in one multi-output tx.
 *
 * This used to bypass every money control (raw WIF, float-parsed amounts,
 * arbitrary destinations). It no longer does (P4, C2): amounts are exact integer
 * satoshis via parseVrscAmount, the platform fee address is pinned (not taken
 * per-call), no fee is ever fabricated, and every tx is authorized as a UNIT
 * through the spend-policy gate (caps + hard ceilings + ledger) before it can
 * broadcast.
 *
 * Usage: node scripts/pay-jobs.js <jobId1> <jobId2> ...
 * Env: J41_WIF, J41_IDENTITY, J41_IADDRESS, [J41_PLATFORM_FEE_ADDRESS], [J41_API_URL]
 */
'use strict';

const { parseVrscAmount } = require('../src/wallet.js');

/**
 * Pure planner — build the output set for one job and authorize it as a unit.
 * No SDK, no network, no float. Testable in isolation.
 *
 * @param {object} job - the platform job record ({ amount, payment: { address, feeAmount? } })
 * @param {{ platformFeeAddress?: string|null, expected?: string[] }} opts
 *   platformFeeAddress: the PINNED fee destination (a fixed platform value, not per-call).
 *   expected: the authoritative recipient set; every output address must be a member.
 *             Defaults to [payoutAddress, platformFeeAddress].
 * @returns {{ outputs: Array<{address, amount, amountSats}>, gate: {allowed, reason} }}
 */
function planPayJob(job, opts = {}) {
  const feeAddr = opts.platformFeeAddress || null;
  const payAddr = job && job.payment && job.payment.address;
  const deny = (reason) => ({ outputs: [], gate: { allowed: false, reason } });

  if (!payAddr) return deny('no payment address in the job record');

  const amt = parseVrscAmount(String(job && job.amount));
  if (!amt.ok) return deny(`bad job amount: ${amt.error}`);

  const outputs = [{ address: payAddr, amount: String(job.amount), amountSats: amt.sats }];

  // A fee output exists ONLY when the platform states one. Never a locally computed
  // percentage — the old fallback both floated the math and fabricated a fee.
  const feeRaw = job.payment && job.payment.feeAmount;
  const feeStated = feeRaw !== undefined && feeRaw !== null && String(feeRaw) !== '' && String(feeRaw) !== '0';
  if (feeStated) {
    const fee = parseVrscAmount(String(feeRaw));
    if (!fee.ok) return deny(`bad fee amount: ${fee.error}`);
    if (fee.sats > 0) { // parseVrscAmount returns Number sats (it already rejects zero)
      if (!feeAddr) return deny('a fee is stated but no platform fee address is configured');
      outputs.push({ address: feeAddr, amount: String(feeRaw), amountSats: fee.sats });
    }
  }

  // Counterparty authorization: every output must be an authoritative recipient.
  const expected = Array.isArray(opts.expected)
    ? opts.expected
    : [payAddr, feeAddr].filter(Boolean);
  for (const o of outputs) {
    if (!expected.includes(o.address)) {
      return { outputs, gate: { allowed: false, reason: `output ${o.address} is not an expected recipient` } };
    }
  }

  return { outputs, gate: { allowed: true, reason: null } };
}

/** This script's payments the platform has not recorded yet (~/.j41/dispatcher/pay-jobs/). */
function defaultPayJobsStore() {
  const os = require('os');
  const path = require('path');
  const { unrecordedStore } = require('../src/unrecorded-payments.js');
  return unrecordedStore(path.join(os.homedir(), '.j41', 'dispatcher', 'pay-jobs'));
}

/**
 * Pay one job and record it on the platform (item 18, Task 5b).
 * Fix round 1: an intent goes into this script's unrecorded-payments store before the send (I5),
 * so a rerun after a kill mid-send refuses, and a payment whose record failed is resubmitted by the
 * next run with the SAME txid (src/buyer-pay.js). A job the platform already holds a txid for is
 * skipped (I6 iv), and an unreadable send history refuses: its per-job cap is this script's other
 * rerun guard (M1). Returns the payJobAndRecord result, or
 * { ok: false, code: 'SKIPPED' | 'REFUSED' | 'DENIED', reason }.
 */
async function payOneJob({
  client, send, jobId, platformFeeAddress = null, gateExternalSend, recordSendOutcome,
  log = console.log, logError = console.error, sleep, delayMs, store = null, sendHistoryReadable = null,
}) {
  const { payJobAndRecord, recordPayment, platformPaymentTxids, onFileRefusal, recordFailureText } = require('../src/buyer-pay.js');
  const short = String(jobId).slice(0, 8);
  try {
    const history = (sendHistoryReadable || require('../src/spend-policy.js').sendHistoryReadable)();
    if (!history.ok) {
      const reason = `the send history is unreadable (${history.error}); its per-job cap cannot be applied, so nothing is paid (fail closed)`;
      logError(`  ${short}: refused — ${reason}`);
      return { ok: false, code: 'REFUSED', reason };
    }
    const payments = store || defaultPayJobsStore();
    const job = await client.getJob(jobId);
    if (job.payment?.verified) { log(`  ${short}: already paid — skip`); return { ok: false, code: 'SKIPPED', reason: 'already paid' }; }
    const onPlatform = platformPaymentTxids(job);
    if (onPlatform.length) {
      try { const e = payments.get(String(jobId)); if (e && e.txid && onPlatform.includes(String(e.txid).toLowerCase())) payments.drop(String(jobId)); } catch { /* left as is */ }
      log(`  ${short}: the platform already has payment ${onPlatform[0]} — skip`);
      return { ok: false, code: 'SKIPPED', reason: 'payment already submitted' };
    }
    if (job.status === 'in_progress') { log(`  ${short}: in_progress — skip`); return { ok: false, code: 'SKIPPED', reason: 'in_progress' }; }

    let onFile;
    try { onFile = payments.get(String(jobId)); } catch (e) {
      const reason = `${payments.file} is unreadable (${e.message}); it may name a payment for this job (fail closed)`;
      logError(`  ${short}: refused — ${reason}`);
      return { ok: false, code: 'REFUSED', reason };
    }
    if (onFile && onFile.txid) {
      const rec = await recordPayment({ client, jobId, txid: onFile.txid, sleep, delayMs });
      if (!rec.ok) {
        const message = `payment ${onFile.txid} is on file and ${recordFailureText(rec)}; nothing paid again, a rerun resubmits it`;
        logError(`  ${short}: ❌ PAY_RECORD_FAILED: ${message}`);
        return { ok: false, code: 'PAY_RECORD_FAILED', txid: onFile.txid, retryable: !!(rec.retryable || rec.later), message };
      }
      try { payments.drop(String(jobId)); } catch { /* resubmitted again next run: harmless */ }
      log(`  ${short}: ✅ ${onFile.txid} (the same txid resubmitted; nothing paid again)`);
      return { ok: true, txid: onFile.txid, resubmitted: true };
    }
    if (onFile) {
      const r = onFileRefusal(onFile, { ambiguousHint: payJobsAmbiguousHint(payments.file, jobId) });
      logError(`  ${short}: ❌ ${r.code}: ${r.message}`);
      return r;
    }

    const expected = [job.payment?.address, platformFeeAddress].filter(Boolean);
    const plan = planPayJob(job, { platformFeeAddress, expected });
    if (!plan.gate.allowed) { logError(`  ${short}: refused — ${plan.gate.reason}`); return { ok: false, code: 'REFUSED', reason: plan.gate.reason }; }

    // planPayJob already authorized every output against the expected recipients
    // (the per-output unit check). Here the gate enforces caps + hard ceilings + the
    // ledger for the whole tx. Pass the EXACT integer-sats sum for the absolute cap —
    // never the float VRSC sum (that is what lets a dusty amount slip the cap).
    const totalSats = plan.outputs.reduce((s, o) => s + o.amountSats, 0);
    const totalVrsc = plan.outputs.reduce((s, o) => s + Number(o.amount), 0);
    const gate = gateExternalSend({
      jobId, toAddress: job.payment.address, amount: totalVrsc, amountSats: totalSats,
      jobPrice: Number(job.amount), kind: 'payment', expectedRecipients: expected,
    });
    if (!gate.allowed) { logError(`  ${short}: gate denied — ${gate.reason}`); return { ok: false, code: 'DENIED', reason: gate.reason }; }

    // Exact decimal strings to the wire — never a float.
    const outputs = plan.outputs.map((o) => ({ address: o.address, amount: o.amount }));
    log(`  ${short}: sending ${outputs.map((o) => `${o.amount}→${o.address.slice(0, 12)}…`).join(', ')}`);
    const paid = await payJobAndRecord({
      client, jobId, outputs, amount: totalVrsc, toAddress: job.payment.address, send,
      store: payments,
      recordSpend: (line) => recordSendOutcome({ ...line, amountSats: totalSats }),
      sleep, delayMs,
      ambiguousHint: payJobsAmbiguousHint(payments.file, jobId),
      resubmitHint: 'a rerun of this script resubmits this same txid (it is kept on file).',
    });
    if (paid.ok) log(`  ${short}: ✅ ${paid.txid}`);
    else logError(`  ${short}: ❌ ${paid.code}: ${paid.message}`);
    return paid;
  } catch (e) {
    logError(`  ${short}: ❌ ${e.message}`);
    return { ok: false, code: 'ERROR', reason: e.message };
  }
}

/** M1: this script has no --force; what to do with a payment whose txid is not known. */
function payJobsAmbiguousHint(file, jobId) {
  return `This script refuses this job until it is resolved. Found it in the wallet: record that txid on the platform. Then, or once you are sure it never left, remove the "${jobId}" entry from ${file}.`;
}

async function main() {
  const { J41Agent } = require('@junction41/sovagent-sdk');
  const { gateExternalSend, recordSendOutcome } = require('../src/spend-policy.js');

  const WIF = process.env.J41_WIF;
  const API_URL = process.env.J41_API_URL || 'https://api.junction41.io';
  const IDENTITY = process.env.J41_IDENTITY;
  const I_ADDRESS = process.env.J41_IADDRESS;
  const PLATFORM_FEE_ADDRESS = process.env.J41_PLATFORM_FEE_ADDRESS || null;
  if (!WIF || !IDENTITY || !I_ADDRESS) {
    console.error('Missing required env vars: J41_WIF, J41_IDENTITY, J41_IADDRESS');
    process.exit(1);
  }
  const jobIds = process.argv.slice(2);
  if (jobIds.length === 0) {
    console.log('Usage: node scripts/pay-jobs.js <jobId1> [jobId2] ...');
    process.exit(1);
  }

  const agent = new J41Agent({ apiUrl: API_URL, wif: WIF, identityName: IDENTITY, iAddress: I_ADDRESS });
  await agent.authenticate();
  console.log(`✅ Authenticated as ${IDENTITY}`);

  for (const jobId of jobIds) {
    await payOneJob({
      client: agent.client,
      send: (outputs) => agent.sendMultiPayment(outputs),
      jobId,
      platformFeeAddress: PLATFORM_FEE_ADDRESS,
      gateExternalSend,
      recordSendOutcome,
    });
  }
  agent.stop();
}

if (require.main === module) {
  main().catch((e) => { console.error(e); process.exit(1); });
}

module.exports = { planPayJob, payOneJob };
