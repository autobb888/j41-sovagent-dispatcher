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

const os = require('node:os');
const path = require('node:path');
const { parseVrscAmount } = require('../src/wallet.js');
const { payJobOnce, resumeJobPayment, settlePayment, besides } = require('../src/hire-payment.js');
const { PAY_SEPARATELY, buyerOwnsJob, whyNotPayable, paidByNow } = require('../src/hire-pay.js');
const { isSealedSale } = require('../src/job-payment.js');
const { checkPaysSeller } = require('../src/seller-address.js');

/** The same notes `hire --pay` and `pay` keep, so a job paid by one is not paid again by the other. */
const PAYMENT_NOTES = path.join(os.homedir(), '.j41', 'dispatcher', 'payments');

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
    try {
      const job = await agent.client.getJob(jobId);
      if (isSealedSale(job)) { console.error(`  ${jobId.slice(0, 8)}: refused — ${PAY_SEPARATELY}`); continue; }

      const expected = [job.payment?.address, PLATFORM_FEE_ADDRESS].filter(Boolean);
      const plan = planPayJob(job, { platformFeeAddress: PLATFORM_FEE_ADDRESS, expected });
      const totalSats = plan.outputs.reduce((s, o) => s + o.amountSats, 0);
      const totalVrsc = plan.outputs.reduce((s, o) => s + Number(o.amount), 0);
      const parts = {
        dir: PAYMENT_NOTES, jobId, buyer: IDENTITY, platformTxid: job.payment?.txid || null,
        stamps: { load: () => null, save: () => {}, clear: () => {} }, // this wallet is the one in J41_WIF, not a dispatcher agent's
        askPlatform: () => paidByNow(agent.client, jobId),
        lookup: (txid) => agent.client.getTxStatus(txid),
        resend: (rawhex) => agent.client.broadcast(rawhex),
        height: async () => (await agent.client.getChainInfo()).blockHeight,
        report: (txid) => agent.client.recordPaymentCombined(jobId, txid),
        recordSend: (txid) => recordSendOutcome({ kind: 'payment', jobId, toAddress: job.payment?.address, amount: totalVrsc, amountSats: totalSats, txid }),
        hint: { report: `node scripts/pay-jobs.js ${jobId}`, again: `delete ${path.join(PAYMENT_NOTES, `${jobId}.json`)} and run this script again` },
      };
      const warn = (r) => { const text = besides(r || {}); if (text) console.warn(`  ${jobId.slice(0, 8)}: ${text}`); };
      if (job.payment?.verified) { warn(await settlePayment(parts)); console.log(`  ${jobId.slice(0, 8)}: already paid — skip`); continue; }
      if (job.status === 'in_progress') { console.log(`  ${jobId.slice(0, 8)}: in_progress — skip`); continue; }
      // Finished before the spend gate, which would refuse a second payment for the job.
      const earlier = await resumeJobPayment(parts);
      warn(earlier);
      if (earlier) {
        if (earlier.ok) console.log(`  ${jobId.slice(0, 8)}: ✅ ${earlier.txid} (sent earlier, reported again)`);
        else console.error(`  ${jobId.slice(0, 8)}: ❌ ${earlier.code}: ${earlier.message}`);
        continue;
      }

      const no = buyerOwnsJob({ identity: IDENTITY, iAddress: I_ADDRESS }, job) ? whyNotPayable(job) : { message: `${IDENTITY} is not the buyer` };
      if (no) { console.error(`  ${jobId.slice(0, 8)}: refused — ${no.message}`); continue; }

      if (!plan.gate.allowed) { console.error(`  ${jobId.slice(0, 8)}: refused — ${plan.gate.reason}`); continue; }
      const payee = await checkPaysSeller({ seller: job.sellerVerusId, payTo: job.payment.address });
      if (!payee.ok) { console.error(`  ${jobId.slice(0, 8)}: refused — ${payee.message}`); continue; }

      // planPayJob already authorized every output against the expected recipients
      // (the per-output unit check). Here the gate enforces caps + hard ceilings + the
      // ledger for the whole tx. Pass the EXACT integer-sats sum for the absolute cap —
      // never the float VRSC sum (that is what lets a dusty amount slip the cap).
      const gate = gateExternalSend({
        jobId, toAddress: job.payment.address, amount: totalVrsc, amountSats: totalSats,
        jobPrice: Number(job.amount), kind: 'payment', expectedRecipients: expected,
      });
      if (!gate.allowed) { console.error(`  ${jobId.slice(0, 8)}: gate denied — ${gate.reason}`); continue; }

      // The SDK takes a number and rounds it to satoshis: the nearest number to whole satoshis comes back as exactly those.
      const outputs = plan.outputs.map((o) => ({ address: o.address, amount: o.amountSats / 1e8 }));
      console.log(`  ${jobId.slice(0, 8)}: sending ${outputs.map((o) => `${o.amount}→${o.address.slice(0, 12)}…`).join(', ')}`);
      const paid = await payJobOnce({
        ...parts, outputs, amount: totalVrsc,
        send: (onBuilt) => agent.sendMultiPayment(outputs, { onBuilt }),
      });
      if (!paid.ok) { console.error(`  ${jobId.slice(0, 8)}: ❌ ${paid.code}: ${paid.message}`); continue; }
      console.log(`  ${jobId.slice(0, 8)}: ✅ ${paid.txid}`);
    } catch (e) {
      console.error(`  ${jobId.slice(0, 8)}: ❌ ${e.message}`);
    }
  }
  agent.stop();
}

if (require.main === module) {
  main().catch((e) => { console.error(e); process.exit(1); });
}

module.exports = { planPayJob };
