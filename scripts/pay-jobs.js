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
 *        node scripts/pay-jobs.js --clear-refused <jobId>   (a payment the platform refused; asks at a terminal)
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
function defaultPayJobsStore(home = require('os').homedir()) {
  const path = require('path');
  const { unrecordedStore } = require('../src/unrecorded-payments.js');
  return unrecordedStore(path.join(home, '.j41', 'dispatcher', 'pay-jobs'));
}

/**
 * Fix round 2 (minor): the store this script uses when it pays as `iAddress`. When that identity
 * is a local dispatcher agent, its own store (~/.j41/dispatcher/agents/<id>/), the one `pay` and
 * `extend` use: one identity, one store, so neither can slip past the other's payment on file.
 * Otherwise this script's own store (which `pay` also checks). With the command that clears a
 * refused payment from that store.
 */
function payJobsStoreFor(iAddress, { home = require('os').homedir() } = {}) {
  const fs = require('fs');
  const path = require('path');
  const { unrecordedStore } = require('../src/unrecorded-payments.js');
  const agentsDir = path.join(home, '.j41', 'dispatcher', 'agents');
  if (iAddress) {
    let ids = [];
    try { ids = fs.readdirSync(agentsDir); } catch { ids = []; }
    for (const id of ids.sort()) {
      let keys = null;
      try { keys = JSON.parse(fs.readFileSync(path.join(agentsDir, id, 'keys.json'), 'utf8')); } catch { keys = null; }
      if (keys && keys.iAddress === iAddress) {
        return { store: unrecordedStore(path.join(agentsDir, id)), clearHint: (jobId) => `j41-dispatcher pay ${id} ${jobId} --clear-refused` };
      }
    }
  }
  return { store: defaultPayJobsStore(home), clearHint: (jobId) => `node scripts/pay-jobs.js --clear-refused ${jobId}` };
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
  clearHint = `node scripts/pay-jobs.js --clear-refused ${jobId}`,
}) {
  const {
    payJobAndRecord, recordPayment, platformPaymentTxids, onFileRefusal, recordFailureText, markRefused, refusedText, refusalOf,
    judgeRefusal, notYetText,
  } = require('../src/buyer-pay.js');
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
      // Fix round 3, N-R2-1: refused only once the platform cannot record it (or a definite answer).
      const judged = rec.ok ? { refused: false, notYet: false } : await judgeRefusal({ client, kind: 'payment', jobId, rec });
      if (judged.notYet) {
        const message = `nothing paid again. ${notYetText(onFile.txid, rec, judged.reason)}`;
        logError(`  ${short}: ❌ PAY_RECORD_FAILED: ${message}`);
        return { ok: false, code: 'PAY_RECORD_FAILED', txid: onFile.txid, retryable: true, later: true, notYet: true, message };
      }
      if (judged.refused) {
        // Fix round 2, N1 (c): refused for good. Kept as refused (txid kept); never paid again by
        // this script, until its clear command removes it.
        let note = '';
        try { markRefused(payments, String(jobId), onFile.txid, rec); } catch (e) { note = ` (${payments.file} could not mark it refused: ${e.message})`; }
        const message = `nothing paid again. ${refusedText(onFile.txid, refusalOf(rec), clearHint)}${note}`;
        logError(`  ${short}: ❌ PAY_REFUSED: ${message}`);
        return { ok: false, code: 'PAY_REFUSED', txid: onFile.txid, retryable: false, refused: true, message };
      }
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
      const r = onFileRefusal(onFile, { ambiguousHint: payJobsAmbiguousHint(payments.file, jobId), clearHint });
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
      clearHint,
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

/**
 * N1 (c): `--clear-refused <jobId>`: remove a payment the platform refused from this script's
 * store. Sends nothing. Fix round 3: refused before anything else under --yes or without a terminal
 * (minor); then the platform is read again (`client`), and a txid it could still record is not
 * cleared (N-R2-1); then `confirm` asks at the terminal. Returns the exit code.
 */
function clearRefusedPreflight(argv, { isTTY = !!process.stdin.isTTY } = {}) {
  const rest = argv.filter((a) => a !== '--clear-refused' && a !== '--yes');
  if (rest.length !== 1) return { ok: false, message: 'Usage: node scripts/pay-jobs.js --clear-refused <jobId>   (at a terminal)' };
  if (argv.includes('--yes')) return { ok: false, message: 'CLEAR_NEEDS_TTY: --yes is not accepted for --clear-refused: clearing lets a later run pay again, so confirm it at a terminal. Nothing was cleared.' };
  if (!isTTY) return { ok: false, message: 'CLEAR_NEEDS_TTY: --clear-refused needs a terminal to confirm (stdin is not a TTY). Nothing was cleared.' };
  return { ok: true, jobId: rest[0] };
}

async function clearRefusedMain(argv, { iAddress = process.env.J41_IADDRESS || null, client, confirm, isTTY, home } = {}) {
  const pre = clearRefusedPreflight(argv, isTTY === undefined ? {} : { isTTY });
  if (!pre.ok) { console.error(`❌ ${pre.message}`); return 1; }
  const { store } = payJobsStoreFor(iAddress, home ? { home } : {});
  const ask = confirm || (async (entry, st) => {
    console.log(`\nRefused payment for job ${pre.jobId}: ${entry.txid} (${entry.refusedCode || '?'})`);
    console.log(`Platform: ${st.reason}`);
    console.log(`Clearing lets a later run send a NEW payment for this job. Check the wallet first: if ${entry.txid} reached the seller, do not clear it.`);
    return new Promise((resolve) => {
      let answered = false;
      const rl = require('readline').createInterface({ input: process.stdin, output: process.stdout });
      rl.on('close', () => { if (!answered) resolve(false); });
      rl.question('Type "yes" to clear it: ', (a) => { answered = true; rl.close(); resolve(String(a).trim() === 'yes'); });
    });
  });
  const r = await require('../src/buyer-pay.js').clearRefused({
    store, key: String(pre.jobId), client, kind: 'payment', jobId: pre.jobId, what: 'payment', confirm: ask,
    payAgain: `\`node scripts/pay-jobs.js ${pre.jobId}\``,
  });
  if (!r.ok) {
    console.error(`❌ ${r.code}: ${r.message}`);
    return 1;
  }
  console.log(`✅ ${r.message}`);
  return 0;
}

async function main() {
  const clearing = process.argv.includes('--clear-refused');
  if (clearing) {
    const pre = clearRefusedPreflight(process.argv.slice(2));
    if (!pre.ok) { console.error(`❌ ${pre.message}`); process.exitCode = 1; return; }
  }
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
  if (!clearing && jobIds.length === 0) {
    console.log('Usage: node scripts/pay-jobs.js <jobId1> [jobId2] ...');
    process.exit(1);
  }

  const agent = new J41Agent({ apiUrl: API_URL, wif: WIF, identityName: IDENTITY, iAddress: I_ADDRESS });
  await agent.authenticate();
  console.log(`✅ Authenticated as ${IDENTITY}`);
  if (clearing) {
    // Fix round 3, N-R2-1: the clear reads the platform again before it clears anything.
    process.exitCode = await clearRefusedMain(process.argv.slice(2), { iAddress: I_ADDRESS, client: agent.client });
    agent.stop();
    return;
  }

  const { store, clearHint } = payJobsStoreFor(I_ADDRESS);
  for (const jobId of jobIds) {
    await payOneJob({
      client: agent.client,
      send: (outputs) => agent.sendMultiPayment(outputs),
      jobId,
      platformFeeAddress: PLATFORM_FEE_ADDRESS,
      gateExternalSend,
      recordSendOutcome,
      store,
      clearHint: clearHint(jobId),
    });
  }
  agent.stop();
}

if (require.main === module) {
  main().catch((e) => { console.error(e); process.exit(1); });
}

module.exports = { planPayJob, payOneJob, payJobsStoreFor, defaultPayJobsStore, clearRefusedMain, clearRefusedPreflight };
