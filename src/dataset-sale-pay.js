'use strict';
/**
 * Pays for an order of data, and waits until the data is the buyer's. It is one loop: look how the order stands, do what
 * comes next, wait. So a run that was cut off anywhere is finished by the next one.
 *
 * Before any money moves, and before a payment that was cut off is sent again, everything is looked at anew (`check`): the
 * order stands, this computer can open its data, what the seller stored is what was ordered and the seller signed for it,
 * and Junction41 asks for no more than what was agreed to. The seller is paid, whichever address it names: who that is, says the
 * Verus node that this computer asks. What was ordered and agreed to is in the purchase's own file (dataset-sale-buyer.js). Neither is
 * ever taken from an answer of Junction41. In a sealed hire Junction41 can read neither the order nor what the seller signed for, so nobody but this program can
 * see before the payment that they fit (sealed-hires/buyer-read.js, `saleDelivery`). The payment is payJobOnce's (hire-payment.js): both parts in one transaction.
 * The purchase's file gets these steps:
 *
 *   paying     a payment may have gone out. `signedFor` is the hash of the list that the seller had signed for by then
 *   paid       Junction41 has it on record
 *   released   it is confirmed, and the data can be fetched
 */
const { checkManifest, manifestHash } = require('@junction41/sovagent-sdk/sovdata');
const { buildDeliverMessage } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { verifyIdentitySig } = require('./access-contract-keycheck');
const { lookAt } = require('./chain-rpc');
const { isSealedPurchase, nameOf, purchasesDir, purchaseFile, readPurchase, readPurchases, damagedPurchases } = require('./data-purchase-files');
const {
  FIRST_NAP_MS, LAST_NAP_MS, SLOWER, DAY_MS, paymentDied, canOpen, costOf, exact, factsOf, isNo, jobById, locked, minute, refuse, save, totalOf,
} = require('./dataset-sale-buyer');
const { sameCurrency } = require('./dataset-price');
const { printableText } = require('./hire');
const { whyNotPayable } = require('./hire-pay');
const { payJobOnce, resumeJobPayment, adoptPayment, settlePayment, attemptsOf, othersOf } = require('./hire-payment');
const { isOwnFault, saidOf } = require('./own-fault');
const { partsOf } = require('./sealed-hires/junction41');
const { hireOf, namedBy } = require('./sealed-hires/purchase');
const { isFeeTooHigh, feeAddressProblem } = require('./platform-fee');
const { isIAddress } = require('./job-parties');
const { payableAddresses } = require('./seller-address');
const { hashes } = require('./sovdata-hashes');
const { networkCurrency } = require('./wallet');

/** A payment of this purchase may have gone out. */
const hasBegun = ({ step }) => ['paying', 'paid'].includes(step);
/** Junction41 knows of a payment of this job, or of a part of one. */
const isOnRecord = ({ payment, paymentsSeen }) => Boolean(payment.txid || payment.platformFeeTxid || paymentsSeen?.length > 0);
const payAgainWith = ({ buyerId, state }) => `j41-dispatcher pay ${buyerId} ${state.jobId}`;
/** A number of coins in hundred-millionths; null if it is none. */
const coins = (n) => exact(Number(n).toFixed(8));

/** A refusal in words of its own. `why` is its first sentence, and true also for somebody who has paid. */
const no = (code, why, then) => Object.assign(refuse(code, `${why} ${then}`), { why });
/** Why something didn't work, as a sentence. */
const reasonOf = (e) => (e.why ?? (e.passes && !isNo(e) && !e.isFault ? `Junction41 doesn't answer (${e.message})` : saidOf(e))).replace(/\.?$/, '.');

/** Asks somebody. An answer that doesn't come, a session that is over, a payment that isn't confirmed yet: that passes by itself. */
async function ask(call) {
  try { return await call(); } catch (e) {
    if (isOwnFault(e)) throw e;
    if (['HireError', 'SealedHireError'].includes(e.name)) { // what a sealed hire refuses says all of it, and whether it passes
      if (e.laterMs === undefined) e.why = e.message;
      else e.passes = true;
      throw e;
    }
    if (!isNo(e) || [401, 429].includes(e.statusCode) || e.code === 'LEG_SEEN') e.passes = true;
    throw e;
  }
}

// ── before money moves ──────────────────────────────────────────────────────

/** How many changes of an identity are looked at for an older key. What a seller offers is in there too, so each change of that counts. */
const EARLIER_STATES = 10;

/** What the seller stored is what was ordered here, by its manifest, and the seller signed for that one: { text, signature, hash }, their line and what it names. */
async function deliveryOf(o, { wrong }) {
  const { state: { jobId, jobHash, terms, termsHash, price }, client } = o;
  const { manifest, signature, signedAt, parts } = await ask(() => client.getSealedDelivery(jobId));
  const checked = checkManifest(manifest, { jobHash, termsHash, terms, rows: price.rows, bytes: price.bytes });
  if (!checked.ok) throw wrong(checked.message.replace(/\.$/, ''));
  const promised = checked.manifest.parts;
  if (parts.length !== promised.length || parts.some((p, i) => p.bytes !== promised[i].bytes || p.sha256 !== promised[i].sha256)) throw wrong(OTHER_PARTS);
  const hash = manifestHash(checked.manifest, hashes);
  return { text: buildDeliverMessage({ jobHash, deliveryHash: hash, timestamp: signedAt }), signature, hash };
}
/** The same in a sealed hire, with the seller's answer to the order, by the keys that are here. */
async function sealedDeliveryOf(o, { wrong, notChecked }) {
  const { sealed, client, state } = o;
  const hire = hireOf(sealed, state);
  const job = await ask(() => sealed.payable(hire));
  const { parts } = await ask(() => client.getSealedDelivery(state.jobId));
  try {
    const { hash } = await ask(() => sealed.saleDelivery(hire, job, parts));
    return { ...partsOf(job).delivery, hash };
  } catch (e) {
    if (e.code === 'HIRE_SALE_PARTS') throw wrong(OTHER_PARTS);
    if (e.code === 'DELIVERY_UNPROVEN') throw wrong(NOT_SIGNED);
    if (e.code === 'DELIVERY_UNCHECKED') throw notChecked('who signed it');
    if (e.name === 'SealedHireError') throw wrong('what they signed for doesn\'t fit your order');
    throw e;
  }
}
const OTHER_PARTS = 'the parts that Junction41 has aren\'t those that the seller signed for';
const NOT_SIGNED = 'it isn\'t signed by the seller';

/** Everything about what the seller stored, before it is paid. Gives the seller's identity as it is now. */
async function checkDelivery(o) {
  const { state: { seller }, checker, network } = o;
  const endsOn = minute(Date.parse(o.payBy) + DAY_MS);
  const wrong = (what) => no('PAY_MANIFEST_WRONG', `What the seller stored isn't what you ordered: ${what}.`,
    `Nothing was paid. Don't pay for this order in another way either: it ends by itself on ${endsOn}. Tell support, and order from another seller.`);
  const notChecked = (reason) => Object.assign(no('PAY_NOT_CHECKED', `Whether the seller signed for what is stored couldn't be checked, because the Verus node that this computer asks didn't give a usable answer (${reason}).`,
    `Nothing was paid. Run this again in a few minutes: ${payAgainWith(o)}. If it stays like this, ${checker.lookAt ?? lookAt()}.`), { passes: true });
  const { text, signature, hash } = await (isSealedPurchase(o.state) ? sealedDeliveryOf : deliveryOf)(o, { wrong, notChecked });
  const who = await ask(() => checker.checkIdentity(seller));
  if (!who.ok && who.reason !== 'revoked') throw notChecked(who.reason);
  const isSignedBy = (state) => verifyIdentitySig(state, text, signature, 'signmessage', { signerIAddress: seller, network });
  let was = who.state;
  for (let i = 0; was && !isSignedBy(was); i++) {
    try { was = i < EARLIER_STATES ? await checker.stateBefore(seller, was.height) : null; } catch (e) { throw notChecked(e.code); }
  }
  if (!was) throw wrong(NOT_SIGNED);
  // When they signed is only their own word, so a key that they don't have any more could be anybody's by now.
  if (!who.ok) throw no('PAY_SELLER_CHANGED', `The seller has revoked their identity since they signed for your ${nameOf(o.state.record)}.`, `Nothing was paid. This order ends by itself on ${endsOn}. Order from another seller.`);
  if (was !== who.state) throw no('PAY_SELLER_CHANGED', `The seller's identity has changed since they signed for your ${nameOf(o.state.record)}.`, `Nothing was paid. This order ends by itself on ${endsOn}, and you can order again after that.`);
  // Whoever runs it for its owner has its keys. This program buys no data from such a one, so nobody is paid for it.
  const own = await ask(() => checker.checkOwnPay(seller));
  if (!own.ok && own.reason !== 'hosted') throw notChecked(own.reason);
  if (!own.ok) throw no('HOSTED_NOT_HERE', `Somebody runs this seller for its owner by now, and this program buys no ${nameOf(o.state.record)} from such a seller.`, `Nothing was paid. This order ends by itself on ${endsOn}. Order from another seller.`);
  o.signedFor = hash; // whose doing the data is, can be told by it later, whatever the chain says then
  return who.state;
}

/** One part of the payment is on record, and the other is missing. This program only sends both at once. */
function partMissing(o, { payment }) {
  const [there, missing] = payment.txid ? ['your payment to the seller', 'its own fee'] : ['its fee', 'the payment to the seller'];
  return Object.assign(no('PAY_PART_MISSING', `Junction41 has ${there} for this order on record, but not ${missing}.`,
    `${o.reportSaid ? `${o.reportSaid} ` : ''}Nothing was sent now. Pay the missing part on the website: this command pays both parts at once, and would pay the other one twice.`), { isForPayers: true });
}

/** Junction41 asks for what was agreed to, and the money goes to an address of the seller, whose identity this is, whichever it names. */
async function checkInvoice(o, job, identity) {
  const { state: { seller, price }, client } = o;
  let invoice;
  try { invoice = await ask(() => client.getPaymentQr(job.id, 'combined')); } catch (e) {
    if (e.code === 'SALE_NOT_SEALED') throw no('PAY_TOO_LATE', e.message, 'Nothing was paid now.');
    if (e.code === 'LEG_ALREADY_RECORDED') throw partMissing(o, job);
    throw e;
  }
  const { agentPayment: toSeller, feePayment: fee, currency } = invoice;
  const asksForMore = coins(toSeller?.amount) !== exact(costOf(o.state).amount) || !(coins(fee?.amount) > 0n) || coins(fee.amount) > exact(price.fee) || !sameCurrency(currency, price.currency);
  if (asksForMore) throw no('PAY_INVOICE_DIFFERS', 'Junction41 asks for something else than what you agreed to when you ordered.', 'Nothing was paid. Don\'t pay it in another way either, and tell support.');
  const badFee = isFeeTooHigh(fee.amount, toSeller.amount) ? 'Junction41 asks for a higher fee than its own.' : feeAddressProblem(fee.address);
  if (badFee) throw no('PAY_FEE_ADDRESS', badFee, 'Nothing was paid. Don\'t pay it in another way either, and tell support.');
  const dontPay = (why) => no('PAY_ADDRESS_MISMATCH', why, 'Nothing was paid. Don\'t pay there in another way either, and ask support.');
  if (toSeller.address !== job.payment.address || fee.address !== job.payment.platformFeeAddress) throw dontPay('Junction41 names two addresses for the same payment.');
  // The address of the day of the order may be that of a key which the seller has changed since. Their identity's own is always theirs. Another identity is no such key.
  if (job.runBy) throw no('PAY_NOT_CHECKED', 'Junction41 says that somebody runs this seller for its owner, and the Verus node doesn\'t say so, so whom to pay isn\'t sure.', `Nothing was paid. Run this again in a few minutes: ${payAgainWith(o)}`);
  if (isIAddress(toSeller.address) && toSeller.address !== seller) throw dontPay('Junction41 names another identity to pay than the seller.');
  const recipients = payableAddresses(seller, identity);
  const address = recipients.includes(toSeller.address) ? toSeller.address : seller;
  if (address !== toSeller.address && !o.isOtherSaid) {
    o.isOtherSaid = true;
    o.say(`  The address that Junction41 names isn't the seller's, or not any more. The payment goes to their identity's own address instead: ${seller}.`);
  }
  return { recipients, outputs: [{ address, amount: toSeller.amount }, { address: fee.address, amount: fee.amount }] };
}

/** The job, if it has a payment by now or takes one. */
async function openJob(o) {
  const job = await ask(() => jobById(o, o.state.jobId));
  const why = job.payment.txid ? null : whyNotPayable(job, o.state.record);
  if (why) throw no(why.code, why.message, `Nothing was paid now. ${why.then}`);
  return job;
}

/** Everything that must be right before money moves: {txid} if Junction41 has a payment by now, else what to pay. */
async function check(o) {
  const job = await openJob(o);
  if (job.payment.txid) return { txid: job.payment.txid };
  await canOpen(o);
  return checkInvoice(o, job, await checkDelivery(o));
}

// ── the payment ─────────────────────────────────────────────────────────────

/** Writes to the purchase's file, as it is now. */
const keep = (o, change) => locked(o, () => save(o, { ...readPurchase(purchaseFile(o.agentDir, o.state)) ?? o.state, ...change }));

/** What payJobOnce needs for this job. Nothing of it moves money without `check`. */
function partsFor(o, job) {
  const parts = o.parts(job, Number(costOf(o.state).amount));
  return { ...parts, askPlatform: async () => (await check(o)).txid, report: async (txid) => { o.reportSaid = (await parts.report(txid))?.meta?.message; } };
}

/** A payment from before: the owner's, if they name one, or one that was begun here. Null if there is none. */
const finishEarlier = (o, job) => locked(o, () => {
  const parts = partsFor(o, job);
  const state = readPurchase(purchaseFile(o.agentDir, o.state)) ?? o.state;
  // A run that was stopped after the payment's note had no time for the purchase's step.
  if (['hired', 'sealed'].includes(state.step) && attemptsOf(parts.dir, job.id) > 0) save(o, { ...state, step: 'paying' });
  return o.txid ? adoptPayment({ ...parts, txid: o.txid }) : resumeJobPayment(parts);
});

/** A new payment, as payJobOnce ends it. Throws only when nothing was sent. */
function payNow(o, job) {
  return locked(o, async () => {
    o.state = readPurchase(purchaseFile(o.agentDir, o.state)) ?? o.state;
    const before = o.state;
    await o.freeWallet();
    const found = await check(o); // it may take long, and other payments may leave the wallet meanwhile
    if (found.txid) return {};
    const [{ address, amount }] = found.outputs;
    const parts = partsFor(o, { ...job, payment: { ...job.payment, address } });
    /** The ledger counts a payment that may have gone out; the one that replaces it needs room beside it. */
    const askLimits = (more) => {
      const gate = o.gate?.({ jobId: job.id, toAddress: address, amount, jobPrice: amount * (1 + attemptsOf(parts.dir, job.id)), kind: 'payment', expectedRecipients: found.recipients, ...more });
      if (gate && !gate.allowed) throw Object.assign(no('SPEND_DENIED', gate.reason, 'Nothing was paid.'), { isLater: Boolean(gate.retryable) });
      return gate;
    };
    askLimits({ isOnlyAsked: true }); // before money is brought over for it, and once more right before it goes
    try {
      return await payJobOnce({
        ...parts, outputs: found.outputs, again: o.payAgain, mayPayTwice: o.mayPayTwice, force: o.force,
        askPlatform: async () => (await openJob(o)).payment.txid,
        send: async (onBuilt, more) => {
          const gate = askLimits();
          // First the payment's own note, so that there is one for every purchase that says `paying`.
          const takeBack = o.permit({ by: gate ? 'gate' : 'typed', purpose: 'order', outputs: found.outputs });
          try {
            return await o.send(found.outputs, (...built) => { onBuilt(...built); save(o, { ...o.state, step: 'paying', signedFor: o.signedFor }); }, more);
          } finally { takeBack(); }
        },
      });
    } catch (e) {
      if (o.state !== before) save(o, before);
      throw e;
    }
  });
}

// ── what came of it ─────────────────────────────────────────────────────────

/** Money that comes back, or that somebody has who shouldn't: how much, who has it, and Junction41's own words. */
function moneyBack({ payment, currency }) {
  const owed = ({ amount, status, message }) => (status === 'refunded' ? message : `The seller owes you ${amount} ${currency}. ${message}`);
  return [
    payment.sellerRefund && owed(payment.sellerRefund),
    payment.platformFeeReturnNote,
    ...(payment.paidTwice ?? []).map((p) => `You paid twice (transaction ${p.txid}). ${p.part === 'seller' ? owed(p) : `${p.amount} ${currency} of it are Junction41's fee. ${p.message}`}`),
    ...(payment.overpaid ?? []).map((p) => p.message),
  ].filter(Boolean);
}

/** An order that takes no payment: why, what becomes of the money, and what to do. */
async function ended(o, job, why) {
  const { payment, sale } = job;
  if (why.isOver) await keep(o, { over: { stage: sale.stage, ...(sale.declineReason && { reason: sale.declineReason }) } });
  const back = moneyBack(job);
  if (back.length === 0 && why.isOver) back.push(hasBegun(o.state) || isOnRecord(job) ? 'What arrived of your payment is owed back to you.' : 'You owe nothing.');
  return { ok: false, code: why.code, message: [why.message, ...back, why.then].join(' '), ...(payment.txid && { txid: payment.txid }) };
}

async function isYours(o, job) {
  if (['hired', 'sealed', 'paying', 'paid'].includes(o.state.step)) await keep(o, { step: 'released', partsExpireAt: job.sale.partsExpireAt });
  const settled = await settlePayment(partsFor(o, job)).catch(() => null); // the data is theirs, whatever the disk says
  if (settled?.ok) o.sent = { ...o.sent, otherTxid: undefined, openTxid: undefined, ...othersOf(settled) };
  const next = `j41-dispatcher data-open ${o.buyerId} ${job.id}`;
  const notes = moneyBack(job);
  return { ok: true, code: 'PAID', message: [`It is paid for, and the ${nameOf(o.state.record)} is yours.`, ...notes, `Open it with: ${next}`].join(' '), next, txid: job.payment.txid, ...(notes.length > 0 && { notes }) };
}

/** Says what is paid for, and asks whether to. */
async function agree(o, { sale }) {
  const { record, price } = o.state;
  const { amount, fee } = costOf(o.state);
  const atMost = fee ? '' : 'at most ';
  o.say(`  ${printableText(record.title, 120)}: ${amount} ${price.currency} to the seller, and ${atMost}${price.fee} ${price.currency} for Junction41.`);
  await o.tellOf?.(o.state.seller);
  if (sale.stage === 'released') o.say(`  ${paymentDied(record)}.`);
  else if (Date.parse(o.payBy) <= o.now()) o.say(`  The hour to pay is over, but you can still complete this order until ${minute(Date.parse(o.payBy) + DAY_MS)}.`);
  return !o.confirm || o.confirm(`${atMost}${totalOf({ amount, fee: price.fee })} ${price.currency}`);
}

/** Looks how the order stands, and does what comes next. Null: wait, and look again. */
async function goOn(o, tell) {
  const job = await ask(() => jobById(o, o.state.jobId));
  const { payment, sale, paymentsSeen = [] } = job;
  const why = whyNotPayable(job, o.state.record);
  o.payBy = sale.payBy;
  let earlier = null;
  if (!payment.txid || !o.hasLooked) {
    earlier = await finishEarlier(o, job);
    o.hasLooked = true;
    if (earlier?.ok) o.sent = earlier;
    if (earlier?.otherTxid) {
      // Ours went out, and another one is on record. Once Junction41 knows of ours too, it is owed back.
      await o.client.recordPaymentCombined(job.id, earlier.otherTxid).catch(() => { /* the person reads of both, and the next run tells it again */ });
      return null;
    }
    // One that can never arrive any more makes room for a new one if the owner says so, or for the end of the order.
    if (earlier && !earlier.ok && earlier.code !== 'PAY_ALREADY_SENT' && !(earlier.mayPayAgain && (o.payAgain || why))) return earlier;
  }
  if (payment.txid) {
    // `failed`: the payment for data that was handed over didn't arrive, and this is the one in its place.
    if (sale.stage === 'released' && job.status !== 'failed') return isYours(o, job);
    if (why) return ended(o, job, why);
    if (!payment.platformFeeTxid && !paymentsSeen.some((p) => p.side === 'fee')) throw partMissing(o, job);
    if (o.state.step !== 'paid') await keep(o, { step: 'paid' });
    const [coming] = paymentsSeen;
    tell(`Your payment is on its way (transaction ${payment.txid})${coming ? `: it has ${coming.confirmations} of ${coming.required} confirmations` : ''}. Each takes about a minute, and then the ${nameOf(o.state.record)} is yours. You can stop this and run it again later: ${payAgainWith(o)}`);
    return null;
  }
  if (earlier?.ok) return null;
  if (why) return ended(o, job, why);
  if (hasBegun(o.state) && !earlier && !o.payAgain) {
    throw Object.assign(no('PAY_UNKNOWN', 'A payment for this order was begun here, and the note about it is gone, so nobody can say what became of it.',
      `Nothing was sent now. Look at your wallet's transactions. If it is there: ${payAgainWith(o)} --txid <id>. If it never went out: ${payAgainWith(o)} --pay-again`), { isForPayers: true });
  }
  if (!sameCurrency(networkCurrency(o.network), o.state.price.currency)) {
    throw no('PAY_CURRENCY', `This ${nameOf(o.state.record)} is priced in ${o.state.price.currency}, and this program only pays in ${networkCurrency(o.network)}.`, 'Nothing was paid. Pay for it on the website, with your wallet.');
  }
  if (!o.mayPay && o.confirm && (await check(o)).txid) return null; // what stands in the way is said before anybody is asked, and looked at once more after their yes
  o.mayPay ||= await agree(o, job);
  if (!o.mayPay) return { ok: true, code: 'NOT_PAID', message: 'Nothing was paid.' };
  const sent = await payNow(o, job);
  if (sent.retryable) throw Object.assign(no(sent.code, sent.why ?? sent.message, `Nothing was paid now. Go on with: ${payAgainWith(o)}`), { passes: true });
  if (sent.ok) {
    o.sent = sent;
    tell(`Payment sent (transaction ${sent.txid}).`);
  }
  if (sent.code === 'PAY_COINS_SPENT') return sent; // looking again changes nothing: this one is for the person to decide
  return null; // if not, the next look finds out what became of it, or who has paid meanwhile
}

// ── the program ─────────────────────────────────────────────────────────────

/**
 * What became of a payment whose purchase isn't known here any more. Its note is enough to look for it and to report it.
 * Nothing is sent, not even the same one again: what it would pay for can't be looked at. Returns if the note says nothing.
 */
async function findPayment(o, job, why) {
  const parts = { ...o.parts(job, job.amount), askPlatform: async () => { throw no('PURCHASE_FILE_DAMAGED', 'What it was for isn\'t known here any more.', ''); } };
  const found = await (o.txid ? adoptPayment({ ...parts, txid: o.txid }) : resumeJobPayment(parts));
  if (!found) return;
  throw Object.assign(no(found.ok ? 'PURCHASE_FILE_DAMAGED' : found.code, why, found.ok
    ? `Your payment for it went out (transaction ${found.txid}), and Junction41 has it on record. Don't pay again, and don't order the same again. Put the file back from a backup, and run this again: what you bought is opened with it. Without a backup, tell support.`
    : `${found.message} Put the file back from a backup first. Without one, tell support.`), { txid: found.txid });
}

/** The purchase that this job is. What was ordered elsewhere can't be checked here, and can't be opened here either. */
async function purchaseOf(o) {
  const all = readPurchases(o.agentDir);
  const state = all.find((s) => s?.jobId === o.jobId);
  if (state) return state;
  const job = await jobById(o, o.jobId);
  const { sellerVerusId } = job;
  const its = await namedBy(o.sealed, job);
  if (its && all.some((s) => s?.step === 'keyed' && s.seller === sellerVerusId && s.sale === its.sale && s.request === its.request)) {
    throw no('PAY_ORDER_UNFINISHED', 'This order was made here, but this computer doesn\'t know yet that it arrived.', 'Nothing was paid now. Run the same `hire` command again: it finds the order, and names the command to pay.');
  }
  const file = its && purchaseFile(o.agentDir, its);
  const isDamaged = damagedPurchases(o.agentDir, sellerVerusId).includes(file);
  const wasPaidHere = attemptsOf(o.parts(job, 0).dir, job.id) > 0;
  if (isDamaged || wasPaidHere) {
    const why = `${file ?? `The file of this order in ${purchasesDir(o.agentDir)}`} ${isDamaged ? 'can\'t be read' : 'is gone'}, so this computer doesn't know any more what you ordered.`;
    if (wasPaidHere) await findPayment(o, job, why);
    throw no('PURCHASE_FILE_DAMAGED', why, wasPaidHere || isOnRecord(job)
      ? 'A payment for this order may be on its way, so don\'t pay in another way, and don\'t order the same again. Put the file back from a backup, and run this again: it finds out what became of the payment. Without a backup, tell support.'
      : 'Nothing was paid here, as far as this computer can see. Don\'t pay in another way either: it opens only with this computer\'s key. Put the file back from a backup, and run this again. Without one, move it away, and run the same `hire` command again: it goes on with this order if that is still open.');
  }
  throw no('PAY_ORDERED_ELSEWHERE', `This computer has no file of this order in ${purchasesDir(o.agentDir)}: it was made on the website, with a phone or on another computer.`,
    'Nothing was paid now, because only there can be checked what the seller stored, and only there can it be opened. Go on with it there.');
}

/** Until when it waits for what passes by itself: the hour to pay. The extra day, if that hour was over before, or if a payment has begun. */
const waitsUntil = ({ state, payBy, start }) => Date.parse(payBy) + (start < Date.parse(payBy) && !hasBegun(state) ? 0 : DAY_MS);

/**
 * @param {object} o
 * @param {object} o.client - signed in as the buyer
 * @param {object} o.sealed - its sealed hires (createBuyer in sealed-hires/buyer.js)
 * @param {{iAddress: string}} o.keys
 * @param {string} o.buyerId - the buyer's name on this computer, for the commands to go on with
 * @param {string} o.jobId
 * @param {{checkIdentity: Function}} o.checker - createKeyChecker
 * @param {(job: object, amount: number) => object} o.parts - jobPaymentParts of cli.js
 * @param {(outputs: object[], onBuilt: Function, more: object) => Promise<string>} o.send
 * @param {(permit: object) => Function} o.permit - permitFor (signer/permits.js) with the session that pays
 * @param {() => Promise<void>} o.freeWallet - looks whether the wallet's last payment has arrived
 * @param {Function|null} o.gate - gateExternalSend, where nobody watches
 * @param {((total: string) => Promise<boolean>)|null} o.confirm - asks a person; null where nobody is there, or they have agreed already
 * @param {(line: string) => void} o.say
 * @param {(seller: string) => Promise<void>} [o.tellOf] - says what Junction41 notes about the seller, before anybody is asked or anything is paid
 * @param {boolean} [o.isOnce] - does what can be done now, and ends with `retryable` where it would wait
 * @param {string} [o.txid] - the owner found the payment in their wallet
 * @param {boolean} [o.payAgain], [o.mayPayTwice], [o.force] - as for payJobOnce
 * @returns {Promise<object>} never throws: {ok, code, message, step, ..., txid?, next?}
 */
async function paySale({ now = Date.now, sleep = (ms) => new Promise((r) => { setTimeout(r, ms); }), lockWaitMs = 120_000, ...options }) {
  const o = { ...options, now, sleep, lockWaitMs, start: now() };
  const end = ({ ok, code, message, txid, next, notes, retryable }) => ({
    ok, code, message: printableText(message, 1500), ...(retryable && { retryable }), ...factsOf(o.state), ...(txid && { txid }), ...(next && { next }), ...(notes && { notes: notes.map((note) => printableText(note, 1500)) }),
    ...(o.sent?.resumed && { resumed: true }), ...othersOf(o.sent),
  });
  let told = null;
  const tell = (line) => { if (line !== told) o.say(`  ${printableText(line, 1500)}`); told = line; };
  try {
    o.state = await purchaseOf(o);
    Object.assign(o, { asked: o.state.asked, payBy: o.state.payBy });
    for (let nap = FIRST_NAP_MS; ; nap = Math.min(nap * SLOWER, LAST_NAP_MS)) {
      try {
        const done = await goOn(o, tell);
        if (done) return end(done);
        if (o.isOnce) return end({ ok: false, code: 'PAY_WAITS', message: told ?? 'The payment isn\'t confirmed yet.', retryable: true });
      } catch (e) {
        if (!e.passes || !(o.now() + nap <= waitsUntil(o))) throw e;
        if (o.isOnce) return end({ ok: false, code: e.code || 'PAY_WAITS', message: reasonOf(e), retryable: true });
        tell(`${reasonOf(e)} It is tried again.`);
      }
      await o.sleep(nap);
    }
  } catch (e) {
    const goOnWith = o.state ? ` Go on with: ${payAgainWith(o)}` : '';
    let { message } = e;
    // A refusal is for somebody who hasn't paid, unless it says otherwise.
    if (hasBegun(o.state ?? {}) && !e.isForPayers) message = `${reasonOf(e)} A payment for this order may be on its way, so don't pay in another way.${goOnWith}`;
    else if (!e.why) message = `Nothing was sent now. ${reasonOf(e)}${goOnWith}`;
    return end({ ok: false, code: e.code || 'PAY_FAILED', message, txid: e.txid, retryable: e.isLater });
  }
}

module.exports = { paySale };
