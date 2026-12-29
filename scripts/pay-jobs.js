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
 * Usage: node scripts/pay-jobs.js [--seller <name or i-address>] [--amount <coins>] [--pay-again [--risk-paying-twice]] <jobId1> <jobId2> ...
 *   --seller: whom you ordered these jobs from. Needed for a job that wasn't ordered on this computer: nobody is asked here,
 *   and who the seller is, isn't taken from Junction41.
 *   --amount: what you agreed to pay for each, without the fee. Needed for the same jobs: one that costs more isn't paid.
 * Env: J41_WIF, J41_IDENTITY, J41_IADDRESS, [J41_PLATFORM_FEE_ADDRESS], [J41_API_URL]
 */
'use strict';

const os = require('node:os');
const path = require('node:path');
const { parseVrscAmount } = require('../src/wallet.js');
const { payJobOnce, resumeJobPayment, settlePayment, attemptsOf, besides } = require('../src/hire-payment.js');
const { PAY_SEALED, PAY_SEPARATELY, buyerOwnsJob, whyNotPayable, paidByNow } = require('../src/hire-pay.js');
const { isSealedSale } = require('../src/job-payment.js');
const { payeeOf, ownNode } = require('../src/seller-address.js');
const { oneSpelling, spellAnswers } = require('../src/job-id.js');
const { isFeeTooHigh } = require('../src/platform-fee.js');
const { foldersOf } = require('../src/older-payments.js');
const { APP } = require('../src/app-id.js');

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
      if (isFeeTooHigh(feeRaw, job.amount)) return deny('the fee that Junction41 names is higher than its own');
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

/**
 * Pay one job, or finish the payment that this machine started for it. Says how it went, and returns { ok: true, txid } or
 * { ok: false, code, reason }.
 */
async function payOneJob({
  client, send, jobId, identity, iAddress, platformFeeAddress = null, gateExternalSend, recordSendOutcome, sendHistoryReadable,
  giveBackSend = () => {}, seller, most, payAgain = false, mayPayTwice = false, notesDir = PAYMENT_NOTES, chain, log = console.log, logError = console.error,
}) {
  const short = String(jobId).slice(0, 8);
  const no = (code, reason, line = `refused — ${reason}`) => { logError(`  ${short}: ${line}`); return { ok: false, code, reason }; };
  const skip = (reason) => { log(`  ${short}: ${reason} — skip`); return { ok: false, code: 'SKIPPED', reason }; };
  const failed = (r) => ({ ...no(r.code, r.message, `❌ ${r.code}: ${r.message}`), txid: r.txid || null });
  try {
    let job = await client.getJob(jobId);
    if (isSealedSale(job)) return no('PAY_SEPARATELY', PAY_SEPARATELY);
    if (job.sealed) return no('PAY_SEALED', PAY_SEALED);

    let expected = [job.payment?.address, platformFeeAddress].filter(Boolean);
    let plan = planPayJob(job, { platformFeeAddress, expected });
    const totalSats = plan.outputs.reduce((s, o) => s + o.amountSats, 0);
    const totalVrsc = plan.outputs.reduce((s, o) => s + Number(o.amount), 0);
    const parts = {
      dir: notesDir, jobId, buyer: identity, platformTxid: job.payment?.txid || null,
      olderIn: foldersOf(path.dirname(notesDir), iAddress),
      stamps: { load: () => null, save: () => {}, clear: () => {} }, // this wallet is the one in J41_WIF, not a dispatcher agent's
      askPlatform: () => paidByNow(client, jobId),
      lookup: (txid) => client.getTxStatus(txid),
      resend: (rawhex) => client.broadcast(rawhex),
      node: ownNode(client, chain),
      report: (txid) => client.recordPaymentCombined(jobId, txid),
      recordSend: (txid) => recordSendOutcome({ kind: 'payment', jobId, toAddress: job.payment?.address, amount: totalVrsc, amountSats: totalSats, txid }),
      unsent: () => giveBackSend({ kind: 'payment', jobId }),
      hint: { report: `node scripts/pay-jobs.js ${jobId}`, again: `node scripts/pay-jobs.js ${jobId} --pay-again` },
    };
    const warn = (r) => { const text = besides(r || {}); if (text) logError(`  ${short}: ${text}`); };
    if (job.payment?.verified) { warn(await settlePayment(parts)); return skip('already paid'); }
    if (job.status === 'in_progress') return skip('in_progress');
    // Finished before the spend gate, which would refuse a second payment for the job.
    const earlier = await resumeJobPayment(parts);
    warn(earlier);
    const replaces = Boolean(earlier && payAgain && earlier.mayPayAgain);
    if (earlier && !replaces) {
      if (!earlier.ok) return failed(earlier);
      log(`  ${short}: ✅ ${earlier.txid} (sent earlier, reported again)`);
      return { ok: true, txid: earlier.txid, resumed: true };
    }

    const closed = buyerOwnsJob({ identity, iAddress }, job) ? whyNotPayable(job) : { code: 'PAY_NOT_BUYER', message: `${identity} is not the buyer` };
    if (closed) return no(closed.code, closed.message);
    if (!plan.gate.allowed) return no('REFUSED', plan.gate.reason);
    // Without it the limit of payments for one job can't be applied, and that is the other thing that stops a second one.
    const history = sendHistoryReadable();
    if (!history.ok) return no('REFUSED', `the record of what was sent can't be read (${history.error}), so its limits can't be applied`);
    const payee = await payeeOf({ dir: path.dirname(notesDir), jobId, job, named: seller, most, isWhole: true, height: async () => (await client.getChainInfo()).blockHeight, ...(chain && { chain }) });
    if (!payee.ok) return no(payee.code, payee.message);
    if (payee.note) log(`  ${short}: ${payee.note}`);
    ({ job } = payee);
    expected = [payee.address, platformFeeAddress].filter(Boolean);
    plan = planPayJob(job, { platformFeeAddress, expected });
    if (!plan.gate.allowed) return no('REFUSED', plan.gate.reason);
    payee.keep();

    // planPayJob already authorized every output against the expected recipients
    // (the per-output unit check). Here the gate enforces caps + hard ceilings + the
    // ledger for the whole tx. Pass the EXACT integer-sats sum for the absolute cap —
    // never the float VRSC sum (that is what lets a dusty amount slip the cap).
    const gate = gateExternalSend({
      jobId, toAddress: job.payment.address, amount: totalVrsc, amountSats: totalSats,
      // The ledger counts a payment that may have gone out; the one that replaces it needs room beside it.
      jobPrice: Number(job.amount) * (replaces ? 1 + attemptsOf(notesDir, jobId) : 1), kind: 'payment', expectedRecipients: expected,
    });
    if (!gate.allowed) return no('DENIED', gate.reason, `gate denied — ${gate.reason}`);

    // The SDK takes a number and rounds it to satoshis: the nearest number to whole satoshis comes back as exactly those.
    const outputs = plan.outputs.map((o) => ({ address: o.address, amount: o.amountSats / 1e8 }));
    log(`  ${short}: sending ${outputs.map((o) => `${o.amount}→${o.address.slice(0, 12)}…`).join(', ')}`);
    const paid = await payJobOnce({ ...parts, outputs, amount: totalVrsc, again: replaces, mayPayTwice, send: (onBuilt, more) => send(outputs, onBuilt, more) });
    if (!paid.ok) return failed(paid);
    log(`  ${short}: ✅ ${paid.txid}`);
    return { ok: true, txid: paid.txid };
  } catch (e) {
    return no('ERROR', e.message, `❌ ${e.message}`);
  }
}

async function main() {
  const { J41Agent } = require('@junction41/sovagent-sdk');
  const { gateExternalSend, recordSendOutcome, giveBackSend, sendHistoryReadable } = require('../src/spend-policy.js');

  const WIF = process.env.J41_WIF;
  const API_URL = process.env.J41_API_URL || 'https://api.junction41.io';
  const IDENTITY = process.env.J41_IDENTITY;
  const I_ADDRESS = process.env.J41_IADDRESS;
  const PLATFORM_FEE_ADDRESS = process.env.J41_PLATFORM_FEE_ADDRESS || null;
  if (!WIF || !IDENTITY || !I_ADDRESS) {
    console.error('Missing required env vars: J41_WIF, J41_IDENTITY, J41_IADDRESS');
    process.exit(1);
  }
  const { values: { seller, amount: most, 'pay-again': payAgain, 'risk-paying-twice': mayPayTwice }, positionals: jobIds } = require('node:util').parseArgs({
    options: { seller: { type: 'string' }, amount: { type: 'string' }, 'pay-again': { type: 'boolean' }, 'risk-paying-twice': { type: 'boolean' } }, allowPositionals: true,
  });
  if (jobIds.length === 0) {
    console.log('Usage: node scripts/pay-jobs.js [--seller <name or i-address>] [--amount <coins>] [--pay-again [--risk-paying-twice]] <jobId1> [jobId2] ...');
    process.exit(1);
  }

  // It signs with the key that it was handed, and that is our own code: where that isn't here, or a Verus node signs, nothing is asked or paid.
  try { require('../src/signer/light-package.js').openLight(); } catch (e) { console.error(`❌ ${e.message}`); process.exit(1); }
  const agent = new J41Agent({ app: APP, apiUrl: API_URL, wif: WIF, identityName: IDENTITY, iAddress: I_ADDRESS });
  await agent.authenticate();
  spellAnswers(agent.client);
  console.log(`✅ Authenticated as ${IDENTITY}`);

  for (const jobId of jobIds.map(oneSpelling)) {
    await payOneJob({
      client: agent.client,
      send: (outputs, onBuilt, more) => agent.sendMultiPayment(outputs, { onBuilt, ...more }),
      jobId,
      seller,
      most,
      payAgain,
      mayPayTwice,
      identity: IDENTITY,
      iAddress: I_ADDRESS,
      platformFeeAddress: PLATFORM_FEE_ADDRESS,
      gateExternalSend,
      recordSendOutcome,
      giveBackSend,
      sendHistoryReadable,
    });
  }
  agent.stop();
}

if (require.main === module) {
  require('../src/signer/sdk-closed.js').closeSdkSigning();
  main().catch((e) => { console.error(e); process.exit(1); });
}

module.exports = { planPayJob, payOneJob };
