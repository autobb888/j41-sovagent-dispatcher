'use strict';
/**
 * Pays for a job that is there, once: the command `pay`, and the local door. A run that was cut off is finished by the next one, and
 * nothing is paid a second time (hire-payment.js).
 */
const path = require('node:path');
const { planHirePayment, buyerOwnsJob, jobAlreadyPaid, paymentSeen, whyNotPayable } = require('../hire-pay');
const { sellerPicks, takenByNow } = require('../seller-picks');
const { payJobOnce, resumeJobPayment, adoptPayment, settlePayment, seenAlready, attemptsOf, besides, othersOf } = require('../hire-payment');
const { isSealedSale } = require('../job-payment');
const { saidOf } = require('../own-fault');
const { isTxid } = require('../money-outcome');
const { payeeOf } = require('../seller-address');
const { permitFor } = require('../signer/permits');
const { gateExternalSend } = require('../spend-policy');
const { end, ending, isUnwatched } = require('./ending');
const { sumOf, whyOver, withItsFee } = require('./max-total');

const LOOK_AGAIN_MS = 5000;

/** Pays for an order of data, and says what came of it (dataset-sale-pay.js). A payment ends here, and one with `opens` fetches the data then. */
async function payDataOrder({ tools, agent, keys, buyerAgentId, jobId, options, agreed = false, isTold = false, opens = false, isOnce = false, say, ask, warn, fail }) {
  const { paySale } = require('../dataset-sale-pay');
  const { client } = agent;
  const about = tools.warnings.aboutSeller(isTold ? () => {} : say); // who ordered just now has read it
  const autonomous = isUnwatched(options);
  const { ok, code, message, ...more } = await paySale({
    client, sealed: tools.sealedBuyerOf(buyerAgentId, agent).buyer, keys, buyerId: buyerAgentId, agentDir: path.join(tools.agentsDir, buyerAgentId), network: tools.network, jobId, say, isOnce,
    send: (outputs, onBuilt, how) => agent.sendMultiPayment(outputs, { onBuilt, ...how }), permit: (p) => permitFor(agent, p),
    checker: tools.keyCheckerFor(client),
    parts: (job, amount) => tools.jobPaymentParts(client, buyerAgentId, job, amount, { ledger: autonomous, say }),
    freeWallet: () => tools.resolveWalletPending(client, buyerAgentId, tools.loadWalletPending(buyerAgentId)),
    gate: autonomous ? gateExternalSend : null, tellOf: about.tell,
    confirm: options.yes || agreed ? null : (amountText) => ask({ amountText, pay: true, undone: 'nothing was paid' }),
    txid: options.txid, payAgain: !!options.payAgain, mayPayTwice: !!options.riskPayingTwice, force: !!options.force,
  });
  const others = besides(more);
  if (others) warn(`⚠️  ${others}`);
  if (!ok) fail(code, message, more);
  if (opens && code === 'PAID') {
    const { nameOf, readPurchases } = require('../data-purchase-files');
    const { record } = readPurchases(path.join(tools.agentsDir, buyerAgentId)).find((s) => s?.jobId === jobId) ?? {};
    const paid = [`It is paid for, and the ${nameOf(record)} is yours.`, ...(more.notes || [])].join(' ');
    say(`✅ ${paid}`);
    const opened = await tools.openDataOrder({ signIn: async () => client, agent, keys, buyerAgentId, jobId, wishes: { out: options.out }, say });
    // `retryable` means the same command, and the same `hire` could order a newer edition by now. `next` goes on with this one.
    const all = { ...opened, retryable: undefined, txid: more.txid, notes: more.notes, ...about.fields() };
    if (options.json && !opened.ok) all.message = `${paid} ${opened.message}`;
    if (!opened.ok) fail(opened.code, all.message, all);
    say(`✅ ${opened.message}`);
    return all;
  }
  say(`${code === 'PAID' ? '✅ ' : ''}${message}`);
  return { ok, code, message, ...more, ...about.fields() };
}

/**
 * @param {object} o - `tools`, `buyerAgentId`, `say`, `ask`, `warn` and `hasTerminal` as for runHire (hire-run.js)
 * @param {string} o.jobId
 * @param {object} o.options - as the command's; also `maxTotal`, the most that it may cost with the fee
 * @param {boolean} [o.isOnce] - an order for data: it doesn't wait for the network, and says `retryable`
 * @returns {Promise<object>} never throws: {ok, code, message | txid, …}
 */
function runPay(o) {
  const at = {};
  return ending('PAY_FAILED', at, () => pay({ ...o, at }));
}

async function pay({ at, tools, buyerAgentId, jobId, options, isOnce = false, say, ask, warn = () => {}, hasTerminal = false, now = Date.now, sleep = (ms) => new Promise((r) => { setTimeout(r, ms); }) }) {
  const { dir, isMainnet } = tools;
  const fail = (code, message, extra = {}) => end({ ok: false, code, message, ...extra });
  const tellOfOthers = (r) => { const text = besides(r); if (text) warn(`⚠️  ${text}`); };
  if (options.txid !== undefined && !isTxid(options.txid)) fail('BAD_TXID', '--txid must be a transaction id (64 hex characters).');
  const mayPay = options.txid === undefined || Boolean(options.payAgain);
  if (options.json && !options.yes && mayPay) fail('JSON_REQUIRES_YES', '--json requires --yes.');
  const headlessMainnetPay = process.env.J41_HEADLESS_MAINNET_PAY === '1';
  if (mayPay && isMainnet && options.yes && !hasTerminal && !headlessMainnetPay) {
    fail('MAINNET_TTY_REQUIRED',
      '--yes cannot skip payment confirmation on mainnet without a TTY. Set J41_HEADLESS_MAINNET_PAY=1.');
  }
  const { keys, agent } = await tools.openBuyer(buyerAgentId, fail);
  let job = await agent.client.getJob(jobId);
  if (!job || !job.id) fail('PAY_NOT_PAYABLE', `Job ${jobId} not found.`);
  at.jobId = job.id;
  if (!buyerOwnsJob(keys, job)) fail('PAY_NOT_BUYER', 'This identity is not the buyer on that job.');
  const autonomous = isUnwatched(options);
  if (isSealedSale(job) || tools.isBoughtHere(buyerAgentId, job.id)) {
    return payDataOrder({ tools, agent, keys, buyerAgentId, jobId: job.id, options, isOnce, say, ask, warn, fail });
  }
  // A sealed hire is paid once the seller's answer and every number of it were checked, and they are looked at again right before the money goes.
  const sealed = await tools.sealedBuy(buyerAgentId, agent, jobId, { job });
  const open = sealed ? null : tools.orderOpenHere(buyerAgentId, agent, job.id);
  if (open) fail('PAY_ORDER_OPEN', open, { jobId: job.id });
  const client = sealed ? sealed.buyer.paying(tools.needKeys(sealed)) : agent.client;
  if (sealed) job = await client.getJob(job.id);
  const parts = tools.jobPaymentParts(client, buyerAgentId, job, job.amount, { ledger: autonomous, say });
  if (jobAlreadyPaid(job)) {
    const before = await settlePayment(parts).catch(() => null) || {};
    tellOfOthers(before);
    fail('PAY_ALREADY_PAID', 'Job is already paid.', { jobId: job.id, ...othersOf(before) });
  }
  const fromBefore = (txid) => `✅ The payment that was started before (${String(txid).substring(0, 16)}…) has gone out and is reported. No second one was sent.`;
  // A payment this machine already started for the job is finished first: reported, and before that the same one sent again
  // if the network doesn't know it. Before the status check: a hire cancelled meanwhile still takes the report, and Junction41 files it as owed back.
  const earlier = options.txid ? await adoptPayment({ ...parts, txid: options.txid }) : await resumeJobPayment(parts);
  if (earlier && earlier.ok) {
    say(fromBefore(earlier.txid));
    tellOfOthers(earlier);
    return { ok: true, code: 'PAID', jobId: job.id, txid: earlier.txid, resumed: true, ...othersOf(earlier) };
  }
  const replaces = Boolean(earlier && options.payAgain && earlier.mayPayAgain);
  if (earlier && !replaces) {
    if (earlier.code === 'PAY_ALREADY_SENT' && job.declined) fail('PAY_DECLINED', whyNotPayable(job).message, { jobId: job.id, txid: earlier.txid }); // its fee isn't asked for either
    const feeMissing = earlier.code === 'PAY_ALREADY_SENT' && !(job.payment && job.payment.platformFeeTxid);
    fail(earlier.code, feeMissing ? `${earlier.message} Its platform fee is not recorded: pay that on the website.` : earlier.message,
      { jobId: job.id, txid: earlier.txid });
  }
  const no = whyNotPayable(job);
  if (no) fail(no.code, no.message, { jobId: job.id, status: job.status });
  const seen = paymentSeen(job, `hire:${job.id}`); // said before anybody is asked, and looked at again right before the money goes
  if (seen) { const is = seenAlready(parts, seen); fail(is.code, is.message, { jobId: job.id, txid: is.txid, retryable: is.retryable }); }
  if (!sealed && job.status === 'requested' && sellerPicks(await agent.client.getAgent(job.sellerVerusId))) {
    await takenByNow({ job }).catch((e) => fail(e.code, `${e.message} Pay it once the seller has taken it.`, { jobId: job.id, retryable: true }));
  }
  // The stamp of the payment that --pay-again replaces does not hold it up; any other one does.
  const pendingNow = () => { const p = tools.loadWalletPending(buyerAgentId); return replaces && p && p.jobId === job.id ? null : p; };
  if (!options.force && pendingNow()) await tools.resolveWalletPending(agent.client, buyerAgentId, tools.loadWalletPending(buyerAgentId));
  if (options.wait && !options.force) {
    const deadline = now() + 180000;
    while (now() < deadline) {
      if (planHirePayment({ pending: pendingNow(), now: now(), force: false }).ok) break;
      await sleep(process.env.NODE_ENV === 'test' ? 0 : LOOK_AGAIN_MS);
      await tools.resolveWalletPending(agent.client, buyerAgentId, tools.loadWalletPending(buyerAgentId));
    }
  }
  const pendingPlan = planHirePayment({ pending: pendingNow(), now: now(), force: !!options.force });
  if (!pendingPlan.ok) fail(pendingPlan.code, pendingPlan.reason, { jobId: job.id });
  const amount = job.amount;
  const { paymentOutputs, assertPaysJobAddress, loadSellerRecipientSet } = require('../hire.js');
  const payee = await payeeOf({
    dir, jobId, job, named: options.seller, most: options.amount, mayAsk: !options.yes, isWhole: true, height: tools.chainHeightBy(agent.client),
  });
  if (!payee.ok) fail(payee.code, payee.message, { jobId: job.id, retryable: payee.retryable });
  if (payee.note) say(payee.note);
  job = payee.job;
  const outputs = paymentOutputs(job, amount);
  const asksMore = whyOver(sumOf(outputs), options.maxTotal, job.currency);
  if (asksMore) fail(asksMore.code, `${asksMore.message} Nothing was paid.`, { jobId: job.id, total: asksMore.total });
  const about = tools.warnings.aboutSeller(say);
  await about.tell(payee.who, undefined, payee.runBy);
  if (!options.yes) {
    const ok = await ask({ amountText: withItsFee(outputs), pay: true, to: payee.text, undone: 'nothing was paid' });
    if (!ok) return { ok: false, code: 'CANCELLED', message: 'Cancelled.' };
  }
  payee.keep();
  try {
    assertPaysJobAddress(outputs, job);
  } catch (e) {
    fail('PAY_ADDRESS_MISMATCH', e.message || String(e), { jobId: job.id });
  }
  let takeBack = () => {};
  if (!autonomous) takeBack = permitFor(agent, { by: 'typed', purpose: 'hire', outputs });
  else {
    const sellerId = job.sellerVerusId || job.seller;
    let payInfo = null;
    try { payInfo = payee.isOwner ? null : await agent.client.getAgentPaymentAddress(sellerId); }
    catch (e) { fail('RECIPIENT_UNRESOLVED', `Cannot resolve seller address: ${e.message}`, { jobId: job.id }); }
    const fallback = [payee.who, payInfo && payInfo.address, payInfo && payInfo.iAddress];
    const expected = payee.isOwner ? [payee.address] : await loadSellerRecipientSet(agent.client, sellerId, fallback);
    if (!expected.length) fail('RECIPIENT_UNRESOLVED', 'No on-chain address for the seller.', { jobId: job.id });
    const g = gateExternalSend({
      jobId: job.id, toAddress: job.payment && job.payment.address, amount,
      // The ledger counts a payment that may have gone out; the one that replaces it needs room beside it.
      jobPrice: replaces ? Number(amount) * (1 + attemptsOf(path.join(dir, 'payments'), job.id)) : amount,
      kind: 'payment', expectedRecipients: expected,
    });
    if (!g.allowed) fail('SPEND_DENIED', g.reason, { jobId: job.id, retryable: !!g.retryable });
    takeBack = permitFor(agent, { by: 'gate', purpose: 'hire', outputs });
  }
  let sent;
  try {
    sent = await payJobOnce({
      ...parts,
      outputs,
      send: (onBuilt, more) => {
        assertPaysJobAddress(outputs, job); // once more, right before the money leaves
        return agent.sendMultiPayment(outputs, { onBuilt, ...more });
      },
      again: replaces,
      mayPayTwice: !!options.riskPayingTwice,
      force: !!options.force,
    });
  } catch (e) {
    fail('PAY_FAILED', `Nothing was sent: ${saidOf(e)}`, { jobId: job.id });
  } finally { takeBack(); }
  if (!sent.ok) fail(sent.code, sent.message, { jobId: job.id, txid: sent.txid, recorded: sent.recorded, ...(sent.retryable ? { retryable: true } : {}) });
  const { txid } = sent;
  at.txid = txid;
  say(sent.resumed ? fromBefore(txid)
    : `✅ Payment broadcast ${String(txid).substring(0, 16)}…`);
  tellOfOthers(sent);
  let stillPending = false;
  if (options.wait) {
    const waited = await tools.waitWalletPendingUnlink(agent.client, buyerAgentId, {
      intervalMs: process.env.NODE_ENV === 'test' ? 0 : LOOK_AGAIN_MS,
    });
    stillPending = !waited.cleared;
    if (stillPending) {
      warn('PAY_WAIT_TIMEOUT: payment broadcast but wallet-pending.json still in flight.');
    }
  } else {
    say('   The next payment from this wallet goes out once this one has arrived: a minute or two.');
  }
  return {
    ok: true,
    code: 'PAID',
    jobId: job.id,
    ...(sealed ? { sealed: true } : {}),
    txid,
    outputs,
    ...(sent.resumed ? { resumed: true } : {}),
    ...othersOf(sent),
    ...(options.wait ? { pending: stillPending } : {}),
    ...about.fields(),
  };
}

module.exports = { runPay, payDataOrder };
