'use strict';
// The buyer's side of a sale of data as it was before every hire was sealed, as it was then: what it leaves on the disk is what today's program goes on with. Nothing here is changed but the ways to the other files.
/**
 * The buyer's side of a sale of data: asks what it costs, says what is bought, orders it, and waits until it is ready.
 *
 * A question is ordered once, whatever breaks off in between, and nothing is ordered that this computer couldn't open. Each
 * order has a number, and its key is made from that (sale-key.js). How far a purchase is stands in its file
 * (data-purchase-files.js) before anybody else can see it:
 *
 *   priced   it has a number, and nothing is ordered
 *   keyed    the order is written and may have gone out: whether Junction41 has it is asked by the number
 *   hired    Junction41 has it, and the seller has 24 hours to answer
 *   sealed   the data is ready, and there is an hour to pay
 *
 * The steps after that are the payment's (dataset-sale-pay.js), which uses some of the helpers in here.
 * `over` says how it ended, if it ended without data. A purchase is written only by who holds the lock of its question.
 *
 * `purchase` is the number of a purchase that a program made through the local door (door/data.js). Such an order is found by that number and
 * by nothing else, for ever: it is never the order of a person, and no other purchase's.
 */
const fs = require('node:fs');
const path = require('node:path');
const {
  canonicalJson, questionHash, saleAmount, saleLines, saleTerms, toHex, units,
} = require('@junction41/sovagent-sdk/sovdata');
const { newOrder, READS_HIRE } = require('@junction41/sovagent-sdk/dist/hires/order.js');
const { verifyVerusMessage } = require('@junction41/sovagent-sdk/dist/identity/verus-message.js');
const { hireFee, hireRef } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { assertKept } = require('../../../src/account-word');
const { nameOf, purchasesDir, purchaseFile, readPurchase, readPurchases, damagedPurchases } = require('../../../src/data-purchase-files');
const { hasSovguard, hireLine, planDatasetHire, readDataset } = require('./dataset-hire');
const { sameCurrency } = require('../../../src/dataset-price');
const { isOneFile } = require('../../../src/dataset-save-as');
const { SEAL_NETWORK, readHire, jobHashOf } = require('../../../src/dataset-sale-seller');
const { create } = require('../../../src/disk-create');
const { makeFolder, replace } = require('../../../src/disk-files');
const { holdFile } = require('../../../src/file-lock');
const { printableText } = require('../../../src/hire');
const { whyOver, withFee } = require('../../../src/buy/max-total');
const { PAGE, MAX_PAGES, readPages } = require('../../../src/job-pages');
const { changeLines, changesOf, isOther, offerChanged } = require('../../../src/order-facts');
const { factsFor } = require('./facts-for');
const { saleKey, mustOpen } = require('../../../src/sale-key');
const { ownChain } = require('../../../src/seller-address');
const { readOrder: readAnyOrder } = require('../../../src/signed-order');
const { hashes } = require('../../../src/sovdata-hashes');
const { readBefore, whyOtherTerms } = require('../../../src/terms-shown');

/** How long it asks a seller who is counting or busy, and how long it waits where Junction41 doesn't say. */
const PRICE_WAIT_MS = 10 * 60_000;
const ASK_AGAIN_S = 5;
/** How often it asks whether the data is ready: after 2 s first, and then slower and slower. */
const [FIRST_NAP_MS, LAST_NAP_MS, SLOWER] = [2000, 60_000, 1.4];
const DAY_MS = 24 * 3600_000;

const PATIENCE = ['SELLER_COUNTING', 'SELLER_BUSY'];
const CHANGED = ['DATASET_PRICE_CHANGED', 'DATASET_EDITION_CHANGED', 'OFFER_CHANGED'];
const NUMBER_GONE = ['SALE_NUMBER_UNKNOWN', 'SALE_NUMBER_USED'];

/** The stages of an order at Junction41, each with the time that it counts to. */
const STAGES = { hired: 'answerBy', sealed: 'payBy', expired: 'payBy', released: null, declined: null, unanswered: null, closed: null };
const OPEN = ['hired', 'sealed', 'expired'];
const ENDED = ['declined', 'unanswered', 'closed'];
const JOB_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/** What a hire of data always says, beside what is bought. */
const CONDITIONS = {
  payment: 'prepay', retain: 'none', train: 'no', thirdParty: 'no', deletionProof: 'yes', deadline: 'None', agreesTo: 'pay upfront before work begins',
};
/** The fee in that text is rounded to four decimals. */
const FEE_ROUNDED = 10_000n;

const refuse = (code, message, more) => Object.assign(new Error(message), { code, more });
/** Something isn't as it should be, and may be in a few minutes. `reason` is all that it says: what that means depends on who asked. */
const fault = (code, reason) => Object.assign(new Error(reason), { code, isFault: true });
/** Did Junction41 say no? Every other failure leaves open what it has done, also 408, which the SDK says itself when an answer is too slow. */
const isNo = (e) => e.statusCode >= 400 && e.statusCode < 500 && e.statusCode !== 408;

/** Once a payment has begun, the same `hire` could order a newer edition. What to do instead: {words, next}, or null. */
function afterPayment(buyerId, state) {
  const { step, jobId, terms } = state || {};
  if (['released', 'opened'].includes(step)) {
    return {
      words: `You have bought edition ${terms.edition} of this already (job ${jobId}). The same command again orders a newer edition, if there is one. Open what you have with`,
      next: `j41-dispatcher data-open ${buyerId} ${jobId}`,
    };
  }
  return ['paying', 'paid'].includes(step) ? {
    words: 'A payment for this order may be on its way. Don\'t pay for it in another way, and don\'t order it again. Go on with',
    next: `j41-dispatcher pay ${buyerId} ${jobId}`,
  } : null;
}

/**
 * What failed. A refusal, Junction41's or ours, has all its words already: {code, message, more}. Every other failure is about
 * the line, the disk or the program: {code, what, passes}. What that means for the money, and what to do, depends on who asked.
 */
function readFailure(e) {
  const code = e.code || 'HIRE_FAILED';
  if ('more' in e || isNo(e) || /^(?:SEAL_SEED|SELLER_|LOGIN_REQUEST_REFUSED$|ORDER_FACTS_WRONG$)/.test(code)) return { code, message: e.message, more: e.more };
  const isAway = e.statusCode !== undefined || e.cause !== undefined;
  const what = e.isFault ? e.message : isAway ? `Junction41 doesn't answer right now (${e.cause?.code || code})`
    : e.syscall ? `This computer can't use ${e.path || 'its disk'} (${e.message.split(',')[0]}). Put that right first`
      : `Something went wrong (${e.message})`;
  return { code, what, passes: Boolean(e.isFault || isAway || e.syscall) };
}

/**
 * A failure of an order in words for whoever pays: {code, message, more}.
 * @param {string} buyerId - the buyer's name on this computer
 * @param {object|null} [state] - the purchase, as far as it had come: null if there is none, undefined where nobody looked
 */
function inWords(e, buyerId, state) {
  const { code, message, more, what, passes } = readFailure(e);
  const isUnordered = state === null || state?.step === 'priced';
  if (!what) return { code, message: `${/^SEAL_SEED/.test(code) && isUnordered ? 'Nothing was ordered. ' : ''}${message}`, more };
  const begun = afterPayment(buyerId, state);
  if (begun) return { code, message: `${what}. ${begun.words}: ${begun.next}`, more: { next: begun.next } };
  const then = state?.jobId ? `Your order stays as it is (job ${state.jobId}). Run the same command again: it goes on from there.`
    : state?.step === 'keyed' ? 'Nobody can say yet whether the order arrived. Run the same command again: it looks for it first, and doesn\'t order twice.'
      : `${isUnordered ? 'Nothing was ordered.' : 'This run ordered nothing. If you have ordered this already, that order stays as it is.'} Run the same command again in a few minutes.`;
  return { code, message: `${what}. ${then}`, more: passes && { retryable: true } };
}

/**
 * The same where Junction41 hasn't even said what is sold. Then the files here name the order from before, if there is one for
 * what was typed: that is read by the fields that the dataset had when it was ordered.
 * @param {object} flags - as for planDatasetHire, with the seller's i-address if it is known
 */
async function inWordsBefore(e, buyerId, agentDir, flags) {
  let state;
  try {
    for (const s of byNewest(readPurchases(agentDir)).filter(({ record }) => record?.datasetId === flags.dataset)) {
      const plan = await planDatasetHire({ ...flags, client: { getDataset: () => s.record, getSkill: () => s.record } });
      if (plan.ok && askedOf(plan) === s.asked) { state = s; break; }
    }
  } catch { /* what can't be read says nothing */ }
  const { more, ...said } = inWords(e, buyerId, state);
  return { ...said, more: { ...factsOf(state), ...more } };
}

const minute = (time) => `${new Date(time).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

// ── amounts ─────────────────────────────────────────────────────────────────

/** An amount in hundred-millionths, exactly. Null for every other text: the fee has six decimals, a price four. */
function exact(text) {
  const m = /^(\d{1,15})(?:\.(\d{1,8}))?$/.exec(text);
  return m && BigInt(m[1] + (m[2] || '').padEnd(8, '0'));
}
const totalOf = ({ amount, fee }) => textOf(exact(amount) + exact(fee));
/** Is `text` this amount with four decimals? */
const isRounded = (text, amount) => exact(text) !== null && exact(text) <= exact(amount) + FEE_ROUNDED && exact(amount) <= exact(text) + FEE_ROUNDED;
const textOf = (n) => `${n / 100000000n}.${(n % 100000000n).toString().padStart(8, '0')}`.replace(/\.?0+$/, '');

// ── what is bought ──────────────────────────────────────────────────────────

const OPS = { eq: 'is', in: 'is one of', gte: 'is at least', lte: 'is at most', contains: 'contains' };
const DIRS = { asc: 'ascending', desc: 'descending' };
/** A line of saleLines for a condition: a field's name, as a word or as JSON, the operator, the value. */
const WHERE = /^(Where: (?:[\w.-]+|"(?:[^"\\]|\\.)*")) ([a-z]+) /;

/** What the buyer agrees to: what is bought, for how much, and what speaks against it. */
function wordsFor({ record, bought, price, notes }) {
  const shown = (text) => printableText(text, 120);
  const inCoins = (amount) => `${amount} ${price.currency}`;
  const warnings = [...notes];
  if (bought.buy === 'rows' && !record.edition.rowsRoot) warnings.push('This edition has no fingerprint of its rows, so nobody can prove later that these rows were in it.');
  return [
    `Seller: ${record.sellerName ? `${shown(record.sellerName)} (${record.seller})` : record.seller}`,
    `Title: ${shown(record.title)}`,
    ...(isOneFile(record) ? [`File: ${shown(record.fileName)}`] : []),
    ...saleLines(bought, record.kind).map((line) => line.replace(WHERE, (_, field, op) => `${field} ${OPS[op]} `).replace(/^(Sort: .*) (asc|desc)$/, (_, field, dir) => `${field}, ${DIRS[dir]}`)),
    `Size: ${price.bytes.toLocaleString('en-US')} bytes`,
    `To the seller: ${inCoins(price.amount)}`,
    ...(price.fee ? [`Junction41's fee: ${inCoins(price.fee)}`, `Total: ${inCoins(totalOf(price))}`] : []),
    ...warnings.map((note) => `Note: ${shown(note)}`),
    ...(record.ifBad?.text ? [printableText(record.ifBad.text, 1000)] : []),
  ];
}

/** The price of now, with what it is for. Nobody has ordered anything yet. */
async function askPrice(o) {
  const { record, question } = o;
  const { number, sha256 } = record.edition;
  let price = null;
  let hasTold = false;
  for (const start = o.now(); !price;) { // with `isOnce` whoever asked comes back by themselves
    try { price = await o.client.getDatasetPrice(record.seller, record.datasetId, { edition: number, question }); } catch (e) {
      const nap = (e.retryAfter || ASK_AGAIN_S) * 1000;
      if (o.isOnce || !PATIENCE.includes(e.code) || o.now() - start + nap > PRICE_WAIT_MS) throw e;
      if (!hasTold) o.say(`  The seller is ${e.code === 'SELLER_BUSY' ? 'busy' : 'counting the rows'}. Asking again for up to ten minutes. Nothing is ordered yet.`);
      hasTold = true;
      await o.sleep(nap);
    }
  }
  const bought = { dataset: record.datasetId, edition: number, editionSha256: sha256, ...question, ...(question.buy === 'rows' && { rows: price.rows }), price: price.price };
  const fits = price.editionSha256 === sha256 && price.questionHash === questionHash(record.datasetId, number, question, hashes)
    && units(price.price) !== null && saleAmount(bought) === price.amount && exact(price.fee) !== null && exact(price.fee) <= exact(price.amount);
  if (!fits) throw refuse('PRICE_DIFFERS', 'The price that Junction41 named isn\'t one for what was asked, so nothing was ordered. Try again later. If it happens again, tell support.');
  if (!sameCurrency(o.currency, price.currency)) throw refuse('CURRENCY_NOT_ACCEPTED', `This dataset is priced in ${price.currency}. Pass --currency ${price.currency}.`);
  return { record, bought, price, notes: o.notes };
}

/** The price of now, for somebody who orders nothing yet: as Junction41 gives it, checked. Throws at once where there is none. */
const priceNow = async (o) => (await askPrice({ ...o, isOnce: true, say: () => {}, notes: [] })).price;

/**
 * `--amount` is there for a program that knows what it wants to pay: it is this, or nothing is ordered.
 * @param {object} [open] - the job, where this is the price of an order that is open
 */
function checkAmount(o, { amount, currency }, open) {
  if (o.amount == null || exact(String(o.amount).trim()) === exact(amount)) return;
  throw refuse('AMOUNT_NOT_PRICE', open ? `You have an open order for this at ${amount} ${currency}, and not at ${o.amount}. To go on with it, pass --amount ${amount} or leave it out. To order at another price, ${endIt(o, open)}`
    : `This costs ${amount} ${currency}, and not ${o.amount}. Pass --amount ${amount}, or leave it out.`, { amount, currency });
}

/** The buyer's own limit, with the fee: above it nothing is ordered, and an order that is open isn't gone on with. */
function checkMost(o, { amount, fee, currency }) {
  const over = whyOver(fee === undefined ? withFee(amount) : exact(amount) + exact(fee), o.maxTotal, currency);
  if (over) throw refuse(over.code, `${over.message} This run ordered nothing.`, { total: over.total });
}

// ── the purchase's file ─────────────────────────────────────────────────────

function save(o, state) {
  replace(purchaseFile(o.agentDir, state), JSON.stringify(state));
  o.state = state;
  return state;
}
const forget = (o, state) => fs.rmSync(purchaseFile(o.agentDir, state), { force: true });

/** What a purchase costs. An order from before may have another price than the one that was shown, and nobody named its fee. */
function costOf({ terms, price }) {
  const amount = saleAmount(terms);
  return { currency: price.currency, bytes: price.bytes, amount, fee: amount === price.amount ? price.fee : undefined };
}

/** What names a question to a seller in the files here. */
const askedOf = ({ record: { seller, datasetId }, question, purchase }) => toHex(hashes.sha256(Buffer.from(canonicalJson({ seller, dataset: datasetId, question, ...(purchase && { purchase }) }))));
/** The purchases that haven't ended. */
const byNewest = (states) => states.filter((s) => s && !s.over).sort((a, b) => b.sale - a.sale);
const newest = (o) => byNewest(readPurchases(o.agentDir)).find((s) => s.asked === o.asked);

/** One program at a time works on the order for this question, or on its payment. Where another one does, `o.state` is what its file says now. */
async function locked(o, work) {
  makeFolder(purchasesDir(o.agentDir));
  const unlock = await holdFile(path.join(purchasesDir(o.agentDir), `${o.asked}.lock`), { timeoutMs: o.lockWaitMs, staleMs: 50 });
  if (!unlock) {
    if (!o.state?.jobId) o.state = newest(o);
    throw fault('ORDER_IN_PROGRESS', 'Another program is working on this order just now');
  }
  try { return await work(); } finally { unlock(); }
}

// ── the order ───────────────────────────────────────────────────────────────

/** Is the time there that this stage counts to? A stage that nobody knows here has none. */
const hasItsTime = (sale) => !STAGES[sale.stage] || Date.parse(sale[STAGES[sale.stage]]) > 0;
const isUnsaid = () => fault('RESPONSE_INVALID', 'Junction41 didn\'t say how this order stands');

/** The job of an order, as Junction41 has it now. A refusal that stays one has a `statusCode`; what may be gone in a minute has none. */
async function jobById(o, id) {
  let job;
  try { job = await o.client.getJob(id); } catch (e) {
    if (e.statusCode !== 404 || !o.state) throw e;
    const why = `Junction41 doesn't know this order any more (job ${id}).`;
    throw Object.assign(refuse('ORDER_UNKNOWN', `${why} If you haven't paid for it, move ${purchaseFile(o.agentDir, o.state)} away, and order again. If you have, keep it, and tell support.`), { why, statusCode: e.statusCode });
  }
  if (!job?.sale?.stage || job.id !== id || !hasItsTime(job.sale)) throw isUnsaid();
  return job;
}

/** A job whose stage is known here. Its id goes into commands, and its times into sentences. */
function checkJob(job) {
  const sale = job?.sale || {};
  if (!Object.hasOwn(STAGES, sale.stage) || !hasItsTime(sale) || !JOB_ID.test(job.id)) throw isUnsaid();
  return job;
}

/** How an order can be ended that stands in the way. */
const endIt = ({ buyerId }, { id, sale }) => (sale.stage === 'hired' ? `cancel it first: j41-dispatcher cancel ${buyerId} ${id}`
  : `wait until it ends: without a payment it ends by itself on ${minute(Date.parse(sale.payBy) + DAY_MS)}`);

/**
 * The order that Junction41 has for this question, by the text that this buyer signed for it: what the purchase's file has to
 * say of it. Throws if it is another order, or a dearer one, or its data couldn't be opened here.
 * @param {{record: object, price: object, message?: string}} agreed - what the buyer agreed to, and the text signed for it
 */
async function readOrder(o, job, { record, price, message }) {
  const { number, sha256 } = record.edition;
  const seller = record.seller;
  const differs = refuse('ORDER_DIFFERS', 'What Junction41 has isn\'t the order that was made here. Don\'t pay for it, and tell support.', { jobId: job.id });
  let sent;
  try { sent = JSON.parse(job.datasetTerms.canonical); } catch { throw differs; }
  const { ok, terms, hash } = saleTerms(sent, record, hashes);
  if (!ok || terms.editionSha256 !== sha256) throw differs;
  if (questionHash(terms.dataset, terms.edition, terms, hashes) !== questionHash(record.datasetId, number, o.question, hashes)) throw differs;
  // One that has ended is in nobody's way, and nothing is opened of it.
  const isOver = ENDED.includes(job.sale.stage);
  const isElsewhere = !isOver && (await saleKey(o.agentDir, { buyer: o.keys.iAddress, seller, sale: terms.sale })).addressHex !== terms.sealTo;
  if (isElsewhere) {
    throw refuse('ORDERED_ELSEWHERE', `You have ordered this already, with a key that this computer doesn't have (job ${job.id}): on a phone, on another computer, or with a seal-seed.json that is gone. The ${nameOf(record)} opens only with that key, so go on with it there. To order it here, ${endIt(o, job)}`, { jobId: job.id });
  }
  // Nobody else can sign with this buyer's key. A text of another time is from an order before this one, or from an earlier try.
  const { text, signature } = job.sale.hire ?? job.hire ?? {};
  const isSigned = text === message || verifyVerusMessage(text, o.keys.address, signature);
  const hire = isSigned && readSigned(text);
  const jobHash = hire && (hire.isNew ? hireRef(text) : jobHashOf(o.keys.iAddress, seller, hire));
  if (!hire || hire.to !== seller || hire.termsHash !== hash || exact(hire.amount) !== exact(saleAmount(terms)) || jobHash !== job.jobHash) throw differs;
  if (!isOver) checkNotDearer(o, { amount: saleAmount(terms), currency: hire.currency }, job, price);
  return { sale: terms.sale, terms, termsHash: hash, message: text, jobId: job.id, jobHash };
}

/** What an order of either form says. A whole one names the listing's terms too: here they are those of the sale. */
function readSigned(text) {
  const order = readAnyOrder(text);
  return order?.isNew ? { ...order, termsHash: order.saleTermsHash } : readHire(text);
}

/** The buyer agreed to the price that was shown, and not to more. */
function checkNotDearer(o, { amount, currency }, job, price) {
  if (sameCurrency(currency, price.currency) && exact(amount) <= exact(price.amount)) return;
  throw refuse('OPEN_ORDER_COSTS_MORE', `You have ordered this already, for ${amount} ${currency}, and now it costs ${price.amount} ${price.currency}. To order it at the new price, ${endIt(o, job)}`, { jobId: job.id });
}

/** The job of a purchase, or null if it was never ordered. */
async function jobOf(o, state) {
  if (state.jobId) return checkJob(await jobById(o, state.jobId));
  if (state.step !== 'keyed') return null;
  const { jobs } = await readPages(async (page) => (await o.client.getMyJobs({ role: 'buyer', ...page })).data, { pageSize: PAGE, maxPages: MAX_PAGES });
  const job = jobs.find((j) => j.sellerVerusId === state.seller && j.sale?.sale === state.sale);
  return job ? checkJob(job) : null;
}

/**
 * The order for this question, by the files here: {state, job}. Without a job, `state` has a number that can still be
 * used, or there is none. What was paid counts only while that edition is on sale: the next one is something else.
 * The newest comes first: if Junction41 doesn't answer, that is the one to speak of.
 */
async function findOrder(o) {
  let unused = null;
  const all = readPurchases(o.agentDir);
  for (const state of o.purchase ? all.filter((s) => s?.purchase === o.purchase) : byNewest(all)) {
    if (state.asked !== o.asked) continue;
    o.state = state; // what there is to say if Junction41 doesn't answer
    const job = await jobOf(o, state);
    if (!job) unused = state;
    else if (!state.jobId) return { job, state: save(o, { ...state, ...await readOrder(o, job, state), step: 'hired' }) };
    else if (o.purchase || job.sale.stage !== 'released' || state.terms.edition === o.record.edition.number) return { job, state };
    o.state = unused;
  }
  return { state: unused, job: null };
}

/** A whole order (signed-order.js), built here: it names the listing as it was read, the price, the seller's address, and the terms of this sale. */
function wholeOrder(o, facts, { price: { amount, fee, currency }, description }, saleTermsHash) {
  if (exact(fee) !== exact(hireFee(amount))) throw refuse('PRICE_DIFFERS', 'The fee that Junction41 named isn\'t the one of an order at this price, so nothing was ordered. Try again later. If it happens again, tell support.');
  const timestamp = Math.floor(o.now() / 1000);
  const { line } = newOrder({ from: o.keys.iAddress, facts, words: description, amount, currency, sovguardToBuyer: null, now: timestamp, saleTermsHash });
  return { timestamp, message: line };
}

/** Junction41's SovGuard never looks into what is bought here, so an account that asks for it on its VerusID buys none (account-word.js). What is ordered already goes on. */
async function keepsToAccount(o) {
  try { await assertKept({ iAddress: o.keys.iAddress, network: o.key.network, client: o.client, node: o.node ?? ownChain() }, nameOf(o.record) === 'skill' ? 'a skill' : 'data'); } catch (e) {
    if (e.name !== 'HireError') throw e;
    if (!(await locked(o, () => findOrder(o))).job) throw refuse(e.code, e.message, e.laterMs && { retryable: true });
  }
}

/** The listing that the order will name, `facts`, or null where it goes in the form of before; and what its buyer reads of it (terms-shown.js). */
async function listingOf(o, record) {
  const { serviceId, seller } = record;
  if (!o.client.reads?.includes(READS_HIRE)) return { facts: null, before: null };
  const service = await o.client.getService(serviceId);
  const facts = await factsFor(o.client, service, seller);
  return { facts, before: readBefore({ service, facts, warning: service?.warning, isData: true, isSkill: nameOf(record) === 'skill' }) };
}

/** Orders what was offered, unless it is ordered already. */
async function placeOrder(o, offer) {
  const { record, bought, price, facts } = offer;
  const seller = record.seller;
  const found = await findOrder(o);
  if (found.job) {
    checkNotDearer(o, costOf(found.state), found.job, price);
    return found;
  }
  let { state } = found;
  const sovguardEnabled = !facts && await hasSovguard(o.client, record.serviceId);
  for (let isFirst = true; ; isFirst = false) {
    if (!state) {
      const { sale } = await o.client.newSaleNumber(seller);
      state = { v: 1, step: 'priced', at: new Date(o.now()).toISOString(), asked: o.asked, ...(o.purchase && { purchase: o.purchase }), seller, sale };
      const file = purchaseFile(o.agentDir, state);
      if (!create(file, JSON.stringify(state))) {
        throw refuse('SALE_NUMBER_USED', `Junction41 gave this order a number that another purchase has already (${file}). Nothing was ordered. Run the same command again: it gets another number.`, { retryable: true });
      }
      o.state = state;
    }
    const { addressHex } = await saleKey(o.agentDir, { buyer: o.keys.iAddress, seller, sale: state.sale });
    const made = saleTerms({ v: 2, ...bought, sale: state.sale, sealTo: addressHex }, record, hashes);
    if (!made.ok) throw refuse('VALIDATION_ERROR', made.message);
    const order = { sellerVerusId: seller, description: o.description || (nameOf(record) === 'skill' ? 'Skill hire' : 'Dataset hire'), amount: Number(price.amount), currency: price.currency, sovguardEnabled };
    const { timestamp, message } = facts ? wholeOrder(o, facts, { price, description: order.description }, made.hash) : await hireLine({ client: o.client, ...order }, made.hash, o.now);
    const says = facts ? null : readHire(message);
    const isOurs = facts || says && says.to === seller && says.description === order.description && exact(says.amount) === exact(price.amount)
      && says.currency === order.currency && says.termsHash === made.hash && says.timestamp === String(timestamp)
      && says.feeCurrency === order.currency && isRounded(says.fee, price.fee) && says.sovGuard === (sovguardEnabled ? 'yes' : 'no') && Object.keys(CONDITIONS).every((name) => says[name] === CONDITIONS[name]);
    if (!isOurs) throw refuse('HIRE_TEXT_DIFFERS', 'The text that Junction41 gave to sign isn\'t the one for this order, so nothing was signed. Try again later. If it happens again, tell support.');
    const signature = await o.key.signMessage(message);
    const before = state;
    state = save(o, { ...state, step: 'keyed', record, price, terms: made.terms, termsHash: made.hash, message });
    let job;
    try {
      job = await (facts ? o.client.createHireV1({ line: message, words: order.description, signature, datasetTerms: made.terms })
        : o.client.createJob({ ...order, serviceId: record.serviceId, timestamp, signature, datasetTerms: made.terms }));
    } catch (e) {
      if (isFirst && NUMBER_GONE.includes(e.code)) {
        forget(o, state);
        state = null;
        continue;
      }
      if (isNo(e)) save(o, before); // this one didn't arrive
      throw e;
    }
    checkJob(job);
    // It may be one from before, with another number and price: the question was open already.
    const there = await readOrder(o, job, state);
    if (there.sale !== state.sale) {
      forget(o, state);
      const its = readPurchase(purchaseFile(o.agentDir, { seller, sale: there.sale }));
      if (its && its.asked !== o.asked) {
        o.state = null;
        throw refuse('ORDER_OPEN_ALREADY', `The same is ordered already ${its.purchase ? `by a program of yours (purchase ${its.purchase})` : 'by a command'}, and that order isn't paid yet (job ${job.id}). Nothing new was ordered. It can be ordered again once that one is paid or over.`);
      }
    }
    return { job, state: save(o, { ...state, ...there, step: 'hired' }) };
  }
}

/** A file that says nothing may be of an order for the same data. Whoever is there decides; without anybody nothing is ordered. */
function checkDamaged(o) {
  const [file] = damagedPurchases(o.agentDir, o.record.seller);
  if (!file) return;
  if (o.confirm) o.say(`  Note: ${file} can't be read. It may be of an order for the same ${nameOf(o.record)}: look under your jobs at Junction41 whether you have bought this already.`);
  else {
    o.state = undefined; // it may be ordered
    throw refuse('PURCHASE_FILE_DAMAGED', `${file} can't be read. It may be of an order for the same ${nameOf(o.record)}, so nothing was ordered. Put it back from a backup. Without one, look under your jobs at Junction41 whether you have bought this already, then move the file away and run this again.`);
  }
}

/** Shows the price, asks whether to order, and orders. One that changes in between is shown and asked about again, once. */
async function order(o) {
  checkDamaged(o);
  let offer = null;
  for (let hasChanged = false; ; hasChanged = true) {
    try {
      const next = await askPrice(o);
      checkAmount(o, next.price);
      checkMost(o, next.price);
      if (offer && !o.confirm && exact(totalOf(next.price)) > exact(totalOf(offer.price))) {
        throw refuse('DATASET_PRICE_CHANGED', `The price has changed just now: it is ${totalOf(next.price)} ${next.price.currency} in all, and was ${totalOf(offer.price)}. Nothing was ordered. To order at the new price, run this again.`, { amount: next.price.amount });
      }
      Object.assign(next, await listingOf(o, o.record));
      o.before = next.before;
      if (next.facts || !await hasSovguard(o.client, o.record.serviceId)) await keepsToAccount(o);
      const other = whyOtherTerms(o.terms, next.facts);
      if (other) throw refuse(other.code, other.message, next.before && { terms: next.before.terms });
      const read = offer ? offer.facts : o.listing;
      if (isOther(read, next.facts)) {
        const changes = changesOf(read.value, next.facts.value);
        if (!o.confirm) throw offerChanged(changes);
        o.say('  The listing has changed just now, and nothing was ordered. What is different:');
        for (const line of changeLines(changes)) o.say(`    ${line}`);
      }
      offer = next;
      for (const line of wordsFor(offer)) o.say(`  ${line}`);
      for (const line of offer.before?.lines ?? []) o.say(line);
      if (o.confirm && !(await o.confirm(`${totalOf(offer.price)} ${offer.price.currency}`))) return null;
      return await locked(o, () => placeOrder(o, offer));
    } catch (e) {
      if (hasChanged || o.purchase || !CHANGED.includes(e.code)) throw e;
      o.say(`  The ${nameOf(o.record) === 'skill' ? 'skill' : 'dataset'} has changed just now. Asking for its price again.`);
      const read = await readDataset(o.client, o.record.seller, o.record.datasetId, { isSkill: o.record.kind === 'package' });
      if (!read.ok) throw refuse(read.code, read.message);
      o.record = read.record;
    }
  }
}

// ── how it ends ─────────────────────────────────────────────────────────────

/** Why the seller declined, and what to do now: in Junction41's own words. */
const DECLINED = {
  terms_invalid: ['The seller\'s program couldn\'t read the terms of your order.', 'Order again. If it happens again, tell support.'],
  signature_invalid: ['The seller\'s program couldn\'t confirm that you signed this order.', 'Order again. If it happens again, tell support.'],
  edition_gone: ['The seller doesn\'t have the edition that you ordered any more.', 'Look at the dataset again in a few minutes, and order its current edition.'],
  count_differs: ['The seller found another number of rows than the one your price was made for.', 'Ask for the price again, and order at the new one.'],
  address_unusable: ['The seller\'s program couldn\'t use the address you gave for the data.', 'Order again: every order gets a new address.'],
  too_large: ['What you ordered is larger than the seller can deliver in one order.', 'Ask for fewer rows, or look for another seller.'],
  seller_cannot_sell: ['The seller can\'t sell this at the moment.', 'Try again later, or look for another seller.'],
  invite_only: ['The seller picks who can order this, and didn\'t say yes to you.', 'Look for another seller.'],
  no_time: ['The seller has no time for this now.', 'Try again later, or look for another seller.'],
  not_mine: ['The seller doesn\'t do what you asked for.', 'Look for another seller.'],
  other: ['The seller said no.', 'Look for another seller.'],
};
const DECLINED_WHOLE = {
  ...DECLINED,
  count_differs: ['The seller\'s data doesn\'t have the size that it was offered with.', 'Look at the dataset again in a few minutes. If it happens again, tell support.'],
  too_large: [DECLINED.too_large[0], 'Order only the rows that you need, if the dataset is sold by the row too, or look for another seller.'],
};
const DECLINED_SKILL = {
  ...DECLINED,
  edition_gone: [DECLINED.edition_gone[0], 'Look at the skill again in a few minutes, and order its current edition.'],
  count_differs: ['The seller\'s package doesn\'t have the size that it was offered with.', 'Look at the skill again in a few minutes. If it happens again, tell support.'],
  address_unusable: ['The seller\'s program couldn\'t use the address you gave for the skill.', DECLINED.address_unusable[1]],
  too_large: [DECLINED.too_large[0], 'Look for another seller.'],
};

/** Why the seller declined, and what to do now. What that means for the money is said in between: the buyer may have paid already. */
function declinedWords({ buy, declineReason, declineNote }, record) {
  const isSkill = nameOf(record) === 'skill';
  const [what, then] = (isSkill ? DECLINED_SKILL : buy === 'whole' ? DECLINED_WHOLE : DECLINED)[declineReason]
    || ['The seller declined the order.', `Look at the ${isSkill ? 'skill' : 'dataset'} again, or look for another seller.`];
  return [what, `${then}${declineNote ? ` The seller's note: "${declineNote}"` : ''}`];
}

/** The data was handed over, and then its payment didn't arrive: the job is `failed`, and its sale stays `released`. */
const paymentDied = (record) => `Your payment before didn't arrive, and it can't any more. You have the ${nameOf(record)} already, so please pay for it now`;

/** What an order that doesn't wait for the seller any more has come to. `over`: it ended without data. */
function outcome({ buyerId, now, state }, { id, sale, status }) {
  const payIt = `j41-dispatcher pay ${buyerId} ${id}`;
  const name = nameOf(state.record);
  const ready = (next, code, words) => ({ ok: true, code, message: `${words}: ${next}`, next });
  const over = (code, message) => ({ ok: false, code, message, over: { stage: sale.stage, ...(sale.declineReason && { reason: sale.declineReason }) } });
  // What became of a payment is for `pay` to find out. Until then nobody reads that nothing is owed, or that they may order again.
  if (['paying', 'paid'].includes(state.step) && sale.stage !== 'released') {
    const { words, next } = afterPayment(buyerId, state);
    return ready(next, 'PAYMENT_BEGUN', words);
  }
  switch (sale.stage) {
    // `expired`: the hour to pay is over, and for one more day a payment still completes the order.
    case 'sealed':
    case 'expired': {
      const end = Date.parse(sale.payBy) + DAY_MS;
      if (now() >= end) {
        return { ok: false, code: 'ORDER_EXPIRED', message: `This order wasn't paid in full in time, and it ends now. Don't pay for it any more: what arrives now is owed back to you. To order the ${name} again, run this again in an hour.` };
      }
      const inTime = sale.stage === 'sealed' && Date.parse(sale.payBy) > now();
      return ready(payIt, 'DATA_READY', inTime ? `The ${name} is ready. Pay for it by ${minute(sale.payBy)}`
        : `The ${name} is ready. The hour to pay is over, but you can still complete this order until ${minute(end)}`);
    }
    case 'released': return status === 'failed' ? ready(payIt, 'PAYMENT_MISSING', paymentDied(state.record))
      : ready(`j41-dispatcher data-open ${buyerId} ${id}`, 'ALREADY_PAID', 'You have paid for this already. Open it with');
    case 'declined': return over('SELLER_DECLINED', declinedWords(sale, state.record).join(' You owe nothing. '));
    case 'unanswered': return over('SELLER_DIDNT_ANSWER', 'The seller didn\'t answer within 24 hours, so the order has ended. You owe nothing. Order again later, or look for another seller.');
    default: return sale.payBy ? over('ORDER_EXPIRED', `This order wasn't paid in full in time, so it has ended. You owe nothing, and what arrived of a payment for it is owed back to you. To get the ${name}, order it again.`)
      : over('ORDER_CANCELLED', `This order was cancelled. You owe nothing. To get the ${name}, order it again.`);
  }
}

async function waitForSeller(o, job) {
  let nap = FIRST_NAP_MS;
  let isDown = false;
  while (job.sale.stage === 'hired') {
    await o.sleep(nap);
    nap = Math.min(nap * SLOWER, LAST_NAP_MS);
    try {
      job = checkJob(await jobById(o, job.id));
      isDown = false;
    } catch (e) {
      // A session that is over is begun anew with the next question.
      if (e.isFault || (isNo(e) && ![401, 429].includes(e.statusCode))) throw e;
      if (!isDown) o.say('  Junction41 doesn\'t answer. It is asked again.');
      isDown = true;
    }
  }
  return job;
}

/** What a program needs of a purchase to go on with it. Nothing where nobody looked for one, or none was found to a job. */
function factsOf(state) {
  if (state === undefined) return {};
  if (!state?.terms) return { step: state?.step ?? null };
  const { terms, price } = state;
  const { amount, fee, bytes, currency } = costOf(state);
  return {
    step: state.step, jobId: state.jobId, jobHash: state.jobHash, seller: state.seller, datasetId: terms.dataset, edition: terms.edition, sale: state.sale,
    buy: terms.buy, rows: price.rows, bytes, price: terms.price, amount, fee, total: fee && totalOf({ amount, fee }), currency, payBy: state.payBy,
  };
}

/**
 * @param {object} o
 * @param {object} o.client - signed in as the buyer
 * @param {object} [o.node] - the chain source that is asked what the account says about SovGuard, else the one of config.toml
 * @param {{iAddress: string, address: string}} o.keys
 * @param {object} o.key - the buyer's key handle (src/signer/light.js)
 * @param {string} o.buyerId - the buyer's name on this computer, for the commands to go on with
 * @param {object} o.record - the dataset as Junction41 lists it; with `question` and `notes` from planDatasetHire
 * @param {string} [o.amount] - what the buyer expects to pay to the seller
 * @param {string} [o.maxTotal] - the most that it may cost, with the fee
 * @param {string} o.currency
 * @param {string} [o.description]
 * @param {{termsHash: string, value: string}} [o.listing] - the listing that somebody said yes to before: on other terms nothing is ordered
 * @param {string} [o.terms] - the fingerprint of the listing's terms that the buyer named: on other ones nothing is ordered
 * @param {(line: string) => void} o.say
 * @param {((total: string) => Promise<boolean>)|null} o.confirm - asks a person; null where nobody is there
 * @param {string} [o.purchase] - the number of a purchase of the local door
 * @param {boolean} [o.isOnce] - waits for nobody: where the seller hasn't answered yet, it ends with ORDER_WAITS
 * @param {number} [o.lockWaitMs] - how long another program may be at the same order: longer than one takes whose answers are slow
 * @returns {Promise<object>} never throws: {ok, code, message, step, ..., next?}
 */
async function buyData({ now = Date.now, sleep = (ms) => new Promise((r) => { setTimeout(r, ms); }), lockWaitMs = 120_000, ...options }) {
  const o = { ...options, now, sleep, lockWaitMs, asked: askedOf(options) };
  const end = ({ message, ...more }) => ({ message: printableText(message, 1000), ...more });
  try {
    if (o.key.network !== SEAL_NETWORK) throw refuse('DATA_ONLY_ON_TESTNET', `${nameOf(o.record) === 'skill' ? 'A skill' : 'Data'} is sold on the test network only, for now.`);
    if (!o.keys.iAddress) throw refuse('BUYER_NOT_REGISTERED', `${o.buyerId} has no i-address in its keys.json, and the key for the ${nameOf(o.record)} is made from it.`);
    let found = await locked(o, () => findOrder(o));
    o.state ??= null;
    if (found.job) {
      o.state = found.state;
      const { record, terms, at } = found.state;
      if (OPEN.includes(found.job.sale.stage)) {
        checkAmount(o, costOf(found.state), found.job);
        checkMost(o, costOf(found.state));
      }
      o.say(`  You have ordered this already (${minute(at)}). It goes on from there.`);
      for (const line of wordsFor({ record, bought: terms, price: costOf(found.state), notes: [] })) o.say(`  ${line}`);
    } else found = await order(o);
    if (!found) return { ok: true, code: 'NOT_ORDERED', message: 'Nothing was ordered.' };
    o.state = found.state;
    if (!ENDED.includes(found.job.sale.stage)) await mustOpen(o.agentDir, o.keys.iAddress, o.state);
    o.say(`  Ordered: job ${found.job.id}, for ${costOf(found.state).amount} ${found.state.price.currency} and the fee.`);
    if (found.job.sale.stage === 'hired') {
      o.say(`  The seller has until ${minute(found.job.sale.answerBy)} to get the ${nameOf(o.record)} ready.`);
      o.say('  You can stop this and run the same command again later: it goes on with this order.');
    }
    if (o.isOnce && found.job.sale.stage === 'hired') return end({ ok: false, code: 'ORDER_WAITS', message: 'It is ordered, and the seller hasn\'t answered yet.', retryable: true, ...factsOf(o.state) });
    const job = await waitForSeller(o, found.job);
    const { over, ...ended } = outcome(o, job);
    await locked(o, () => {
      const there = readPurchase(purchaseFile(o.agentDir, o.state));
      // Once a payment has begun, what becomes of the purchase is the payment's to say.
      if (['hired', 'sealed'].includes(there?.step)) save(o, { ...there, ...(over ? { over } : { step: 'sealed', payBy: job.sale.payBy }) });
      else o.state = there || o.state;
    });
    return end({ ...ended, ...factsOf(o.state), ...(o.before && { terms: o.before.terms }) });
  } catch (e) {
    const { code, message, more } = inWords(e, o.buyerId, o.state);
    return end({ ok: false, code, message, ...([401, 429].includes(e.statusCode) && { retryable: true }), ...factsOf(o.state), ...more });
  }
}

module.exports = {
  FIRST_NAP_MS, LAST_NAP_MS, SLOWER, DAY_MS, paymentDied, buyData, priceNow, costOf, declinedWords, exact, factsOf, inWordsBefore, isNo, jobById, locked, minute, readFailure, refuse, save, totalOf,
};
