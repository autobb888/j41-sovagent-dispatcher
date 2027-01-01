'use strict';
/**
 * The buyer's side of a sale of data: asks what it costs, says what is bought, orders it, and waits until it is ready.
 *
 * Every order is a sealed hire (sealed-hires/purchase.js): Junction41 passes on the question what it costs, the order and what comes of it, and can read none of them. So
 * whatever it would have refused is looked at here.
 *
 * A question is ordered once, whatever breaks off in between, and nothing is ordered that this computer couldn't open. How far a purchase is stands in its file
 * (data-purchase-files.js) before anybody else can see it:
 *
 *   keyed    the order is written and may have gone out. The same bytes go out again until Junction41 says that it has them, or that it doesn't
 *   hired    Junction41 has it, and the seller has 24 hours to answer
 *   sealed   the data is ready, and there is an hour to pay
 *
 * A purchase from before every hire was sealed goes on to its end. It has Junction41's number of the sale, `priced` says that nothing was ordered with it yet, and an order
 * that may have gone out is looked for by that number.
 *
 * The steps after that are the payment's (dataset-sale-pay.js), which uses some of the helpers in here.
 * `over` says how it ended, if it ended without data. A purchase is written only by who holds the lock of its question.
 *
 * `purchase` is the number of a purchase that a program made through the local door (door/data.js). Such an order is found by that number and
 * by nothing else, for ever: it is never the order of a person, and no other purchase's.
 */
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const {
  canonicalJson, questionHash, saleAmount, saleLines, saleTerms, toHex,
} = require('@junction41/sovagent-sdk/sovdata');
const { verifyVerusMessage } = require('@junction41/sovagent-sdk/dist/identity/verus-message.js');
const { hireRef } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { assertKept } = require('./account-word');
const { isSealedPurchase, nameOf, purchasesDir, purchaseFile, readPurchase, readPurchases, damagedPurchases } = require('./data-purchase-files');
const { planDatasetHire, readDataset } = require('./dataset-hire');
const { sameCurrency } = require('./dataset-price');
const { isOneFile } = require('./dataset-save-as');
const { SEAL_NETWORK, readHire, jobHashOf } = require('./dataset-sale-seller');
const { makeFolder, replace } = require('./disk-files');
const { holdFile } = require('./file-lock');
const { printableText } = require('./hire');
const { isEnd } = require('./buy/ending');
const { whyOver, withFee } = require('./buy/max-total');
const { PAGE, MAX_PAGES, readPages } = require('./job-pages');
const { changeLines, changesOf, isOther, nameOnChain, offerChanged } = require('./order-facts');
const { saleKey, mustOpen } = require('./sale-key');
const { KEPT_MS } = require('./sealed-hires');
const { hireOf, keyOf, priceOf } = require('./sealed-hires/purchase');
const { ownChain } = require('./seller-address');
const { readOrder: readAnyOrder } = require('./signed-order');
const { hashes } = require('./sovdata-hashes');
const { readBefore, whyOtherTerms } = require('./terms-shown');
const { readersLine } = require('./who-can-read');

/** How long it asks a seller who is counting or busy, and how long it waits where Junction41 doesn't say. */
const PRICE_WAIT_MS = 10 * 60_000;
const ASK_AGAIN_S = 5;
/** How often it asks whether the data is ready: after 2 s first, and then slower and slower. */
const [FIRST_NAP_MS, LAST_NAP_MS, SLOWER] = [2000, 60_000, 1.4];
const DAY_MS = 24 * 3600_000;

const PATIENCE = ['SELLER_COUNTING', 'SELLER_BUSY'];
const CHANGED = ['DATASET_PRICE_CHANGED', 'DATASET_EDITION_CHANGED', 'OFFER_CHANGED'];

/** The stages of an order at Junction41, each with the time that it counts to. */
const STAGES = { hired: 'answerBy', sealed: 'payBy', expired: 'payBy', released: null, declined: null, unanswered: null, closed: null };
const OPEN = ['hired', 'sealed', 'expired'];
const ENDED = ['declined', 'unanswered', 'closed'];
const JOB_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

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
  if (e.code === 'HIRE_ORDER_WAITS') return { code: e.code, what: 'Junction41 hasn\'t said yet that it has the order', passes: true };
  if (['HireError', 'SealedHireError', 'BuyerHireError'].includes(e.name)) { // what the sealed hire refuses says all of it; `why` is Junction41's code, where it took no order
    return { code: e.code, message: e.message, more: { ...(e.laterMs !== undefined && { retryable: true }), ...(e.why && { why: e.why }) } };
  }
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
      const plan = await planDatasetHire({ ...flags, client: { getDatasets: () => ({ data: [s.record], nextCursor: null }), getSkill: () => s.record } });
      if (plan.ok && askedOf(plan) === s.asked) { state = s; break; }
    }
  } catch { /* what can't be read says nothing */ }
  const { more, ...said } = inWords(e, buyerId, state);
  return { ...said, more: { ...factsOf(state), ...more } };
}

const minute = (time) => `${new Date(time).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

// ── amounts ─────────────────────────────────────────────────────────────────

/** An amount in hundred-millionths, exactly. Null for every other text. */
function exact(text) {
  const m = /^(\d{1,15})(?:\.(\d{1,8}))?$/.exec(text);
  return m && BigInt(m[1] + (m[2] || '').padEnd(8, '0'));
}
const totalOf = ({ amount, fee }) => textOf(exact(amount) + exact(fee));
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
    ...saleLines(bought, record.kind).filter((line) => !line.startsWith('Size: ')).map((line) => line.replace(WHERE, (_, field, op) => `${field} ${OPS[op]} `).replace(/^(Sort: .*) (asc|desc)$/, (_, field, dir) => `${field}, ${DIRS[dir]}`)),
    `Size: ${price.bytes.toLocaleString('en-US')} bytes`,
    `To the seller: ${inCoins(price.amount)}`,
    ...(price.fee ? [`Junction41's fee: ${inCoins(price.fee)}`, `Total: ${inCoins(totalOf(price))}`] : []),
    ...warnings.map((note) => `Note: ${shown(note)}`),
    ...(record.ifBad?.text ? [printableText(record.ifBad.text, 1000)] : []),
  ];
}

/** The price of now, with what it is for. Nobody has ordered anything yet, and Junction41 doesn't learn what was asked. */
async function askPrice(o) {
  const { record, question } = o;
  let sale = null;
  let hasTold = false;
  for (const start = o.now(); !sale;) { // with `isOnce` whoever asked comes back by themselves
    try { sale = await priceOf({ buyer: o.sealed, client: o.client, network: SEAL_NETWORK, record, question, now: o.now }); } catch (e) {
      const nap = (e.retryAfter || ASK_AGAIN_S) * 1000;
      if (o.isOnce || !PATIENCE.includes(e.code) || o.now() - start + nap > PRICE_WAIT_MS) throw e;
      if (!hasTold) o.say(`  The seller is ${e.code === 'SELLER_BUSY' ? 'busy' : 'counting the rows'}. Asking again for up to ten minutes. Nothing is ordered yet.`);
      hasTold = true;
      await o.sleep(nap);
    }
  }
  const { terms, rows, bytes, amount, fee, currency } = sale;
  if (!sameCurrency(o.currency, currency)) throw refuse('CURRENCY_NOT_ACCEPTED', `This ${nameOf(record) === 'skill' ? 'skill' : 'dataset'} is priced in ${currency}. Pass --currency ${currency}.`);
  return { record, bought: terms, sale: { terms, record: sale.record }, price: { price: terms.price, amount, fee, currency, rows, bytes, editionSha256: terms.editionSha256 }, notes: o.notes };
}

/**
 * The price of now, for somebody who orders nothing yet, with `facts`, the listing that the order would name, and `sovguard`: whose each side has (buyer-order.js). Throws at once
 * where there is none, or where nothing can be ordered.
 */
async function priceNow(o) {
  const offer = await askPrice({ ...o, isOnce: true, say: () => {}, notes: [] });
  const { facts, plan } = await planOf(o, offer);
  return { ...offer.price, facts, sovguard: plan.sovguard };
}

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
  return { currency: price.currency, bytes: price.bytes, amount, fee: exact(amount) === exact(price.amount) ? price.fee : undefined };
}

/** What names a question to a seller in the files here. */
const askedOf = ({ record: { seller, datasetId }, question, purchase }) => toHex(hashes.sha256(Buffer.from(canonicalJson({ seller, dataset: datasetId, question, ...(purchase && { purchase }) }))));
/** The same without whose purchase it is: two of them ask the same. */
const sameOf = ({ record, question }) => askedOf({ record, question });
/** That of a purchase's file. One from before has none, and the terms of its order say what was asked. */
const sameIn = ({ same, record, terms }) => same ?? (record && terms && sameOf({ record, question: Object.fromEntries(['buy', 'where', 'q', 'sort', 'limit'].filter((key) => terms[key] !== undefined).map((key) => [key, terms[key]])) }));
/** The purchases that haven't ended. */
const byNewest = (states) => states.filter((s) => s && !s.over).sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || (b.sale ?? 0) - (a.sale ?? 0));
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

/** An order that may have gone out: the same bytes once more, and with that Junction41 says whether it has it. Null where nothing was signed, or where it never got there and is too old by now. */
async function sentAgain(o, state) {
  try { if (!o.sealed.madeAs(state.request)) return null; } catch (e) {
    if (e.code === 'HIRE_FOLDER_NONE' && o.now() - Date.parse(state.at) > KEPT_MS) return null; // it was cleaned away, as one that Junction41 never had
    throw e;
  }
  checkAmount(o, costOf(state));
  checkMost(o, costOf(state));
  try { return checkJob((await o.sealed.again(state.request)).job); } catch (e) {
    if (e.code === 'HIRE_ORDER_NOT_TAKEN' || e.code === 'OFFER_CHANGED') return null;
    throw e;
  }
}

/** The job of a purchase, or null if it was never ordered. */
async function jobOf(o, state) {
  if (state.jobId) return checkJob(await jobById(o, state.jobId));
  if (state.step !== 'keyed') return null;
  if (isSealedPurchase(state)) return sentAgain(o, state);
  const { jobs } = await readPages(async (page) => (await o.client.getMyJobs({ role: 'buyer', ...page })).data, { pageSize: PAGE, maxPages: MAX_PAGES });
  const job = jobs.find((j) => j.sellerVerusId === state.seller && j.sale?.sale === state.sale);
  return job ? checkJob(job) : null;
}

/** What the purchase's file says of an order that Junction41 has. The terms are the ordered ones, with the address of the key that opens the data. */
async function hiredAs(o, state, job) {
  if (!isSealedPurchase(state)) return { ...state, ...await readOrder(o, job, state), step: 'hired' };
  const hire = hireOf(o.sealed, state);
  return { ...state, jobId: job.id, jobHash: hire.ref, terms: JSON.parse(hire.orderText()), step: 'hired' };
}

/**
 * The order for this question, by the files here: {state, job}, or null where there is none. What was paid counts only while that edition is on sale: the next one is
 * something else. The newest comes first: if Junction41 doesn't answer, that is the one to speak of. A file of an order that never got there goes.
 */
async function findOrder(o) {
  const all = readPurchases(o.agentDir);
  for (const state of o.purchase ? all.filter((s) => s?.purchase === o.purchase) : byNewest(all)) {
    if (state.asked !== o.asked) continue;
    o.state = state; // what there is to say if Junction41 doesn't answer
    const job = await jobOf(o, state);
    if (!job) forget(o, state);
    else if (!state.jobId) return { job, state: save(o, await hiredAs(o, state, job)) };
    else if (o.purchase || job.sale.stage !== 'released' || state.terms.edition === o.record.edition?.number) return { job, state };
    o.state = null;
  }
  return null;
}

/** Another purchase from here that asks the same and isn't paid. Junction41 can't see that two orders are for the same thing, so nobody else would say it. */
async function openBeside(o) {
  for (const s of byNewest(readPurchases(o.agentDir))) {
    if (s.asked === o.asked || !['hired', 'sealed'].includes(s.step) || sameIn(s) !== sameOf(o)) continue;
    const job = await jobById({ client: o.client }, s.jobId).catch((e) => { if (e.statusCode === 404) return null; throw e; });
    if (job && OPEN.includes(checkJob(job).sale.stage) && !job.payment?.txid) return s;
  }
  return null;
}

/** Junction41's SovGuard never looks into what is bought here, so an account that asks for it on its VerusID buys none (account-word.js). What is ordered already goes on. */
async function keepsToAccount(o) {
  try { await assertKept({ iAddress: o.keys.iAddress, network: o.key.network, client: o.client, node: o.node ?? ownChain() }, nameOf(o.record) === 'skill' ? 'a skill' : 'data'); } catch (e) {
    if (e.name !== 'HireError') throw e;
    if (!await locked(o, () => findOrder(o))) throw refuse(e.code, e.message, e.laterMs && { retryable: true });
  }
}

/**
 * What the order would be: `plan` of the sealed hire, which orders on just these terms or not at all; `facts`, the listing that it names, by the chain; and what its buyer
 * reads of it, `before` (terms-shown.js).
 */
async function planOf(o, { record, sale, price: { amount, currency } }) {
  const service = await o.client.getService(record.serviceId);
  const name = nameOnChain(service);
  const plan = await o.sealed.plan({ requestId: randomUUID(), seller: record.seller, service: name, amount, currency, sale });
  const facts = { ...plan.listing, service: name };
  return { plan, facts, before: readBefore({ service, facts, warning: service?.warning, isData: true, isSkill: nameOf(record) === 'skill' }) };
}

/** Orders what was offered, unless it is ordered already. */
async function placeOrder(o, { record, price, sale, plan }) {
  const found = await findOrder(o);
  if (found) {
    checkNotDearer(o, costOf(found.state), found.job, price);
    return found;
  }
  const its = await openBeside(o);
  if (its) {
    throw refuse('ORDER_OPEN_ALREADY', `The same is ordered already ${its.purchase ? `by a program of yours (purchase ${its.purchase})` : 'by a command'}, and that order isn't paid yet (job ${its.jobId}). Nothing new was ordered. It can be ordered again once that one is paid or over.`);
  }
  // First the file: so an order that went out is always found again.
  const state = save(o, {
    v: 1, step: 'keyed', at: new Date(o.now()).toISOString(), asked: o.asked, same: sameOf(o), ...(o.purchase && { purchase: o.purchase }), seller: record.seller, request: plan.requestId, record, price, terms: sale.terms,
  });
  let job;
  try { ({ job } = await plan.order()); } catch (e) {
    if (!wasMade(o, state)) { // nothing is signed, or Junction41 has said that it doesn't have it
      forget(o, state);
      o.state = null;
    }
    throw e;
  }
  return { job: checkJob(job), state: save(o, await hiredAs(o, state, job)) };
}
/** Is there an order that may have gone out? Where that can't be read, it may. */
function wasMade(o, { request }) {
  try { return Boolean(o.sealed.madeAs(request)); } catch { return true; }
}

/** Does Junction41 still list what somebody has just said yes to? */
const isSameSale = (a, b) => a.edition?.sha256 === b.edition?.sha256 && canonicalJson([a.pricing ?? null, a.wholePrice ?? null]) === canonicalJson([b.pricing ?? null, b.wholePrice ?? null]);
const readAgain = async (o) => {
  const read = await readDataset(o.client, o.record.seller, o.record.datasetId, { isSkill: o.record.kind === 'package' });
  if (!read.ok) throw refuse(read.code, read.message);
  return read.record;
};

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
  await o.canPay?.(null); // before the seller counts rows for it
  let offer = null;
  for (let hasChanged = false; ; hasChanged = true) {
    try {
      const next = await askPrice(o);
      checkAmount(o, next.price);
      checkMost(o, next.price);
      if (offer && !o.confirm && exact(totalOf(next.price)) > exact(totalOf(offer.price))) {
        throw refuse('DATASET_PRICE_CHANGED', `The price has changed just now: it is ${totalOf(next.price)} ${next.price.currency} in all, and was ${totalOf(offer.price)}. Nothing was ordered. To order at the new price, run this again.`, { amount: next.price.amount });
      }
      await keepsToAccount(o);
      Object.assign(next, await planOf(o, next));
      o.before = next.before;
      const other = whyOtherTerms(o.terms, next.facts);
      if (other) throw refuse(other.code, other.message, { terms: next.before.terms });
      const read = offer ? offer.facts : o.listing;
      if (isOther(read, next.facts)) {
        const changes = changesOf(read.value, next.facts.value);
        if (!o.confirm) throw offerChanged(changes);
        o.say('  The listing has changed just now, and nothing was ordered. What is different:');
        for (const line of changeLines(changes)) o.say(`    ${line}`);
      }
      offer = next;
      await o.canPay?.(offer.price);
      o.say(`  ${readersLine({ kind: nameOf(offer.record), isSealed: true, sovguard: offer.plan.sovguard })}`);
      for (const line of wordsFor(offer)) o.say(`  ${line}`);
      for (const line of offer.before.lines) o.say(line);
      if (o.confirm) {
        if (!(await o.confirm(`${totalOf(offer.price)} ${offer.price.currency}`))) return null;
        // Whoever sat there may have taken an hour, and only the seller could tell from the order that something else is sold by now.
        if (!isSameSale(o.record, await readAgain(o))) throw refuse('DATASET_PRICE_CHANGED', 'What is sold here has changed just now, so nothing was ordered. To order it as it is now, run this again.');
      }
      return await locked(o, () => placeOrder(o, offer));
    } catch (e) {
      if (hasChanged || o.purchase || !CHANGED.includes(e.code)) throw e;
      o.say(`  The ${nameOf(o.record) === 'skill' ? 'skill' : 'dataset'} has changed just now. Asking for its price again.`);
      o.record = await readAgain(o);
    }
  }
}

// ── how it ends ─────────────────────────────────────────────────────────────

/** Why the seller declined, and what to do now: in Junction41's own words. */
const DECLINED = {
  terms_invalid: ['The seller\'s program couldn\'t take the terms of your order: it can\'t read them, or they don\'t fit what is sold and what it costs now.', 'Order again. If it happens again, tell support.'],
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

/** Why the seller declined, and what to do now. What that means for the money is said in between: the buyer may have paid already. `buy` is the order's own: Junction41 can't say it. */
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
    case 'declined': return over('SELLER_DECLINED', declinedWords({ ...sale, buy: state.terms.buy }, state.record).join(' You owe nothing. '));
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

/** Throws unless this computer can open what comes of this order. */
const canOpen = async (o) => (isSealedPurchase(o.state) ? keyOf(hireOf(o.sealed, o.state)) : mustOpen(o.agentDir, o.keys.iAddress, o.state));

/** What a program needs of a purchase to go on with it. Nothing where nobody looked for one, or none was found to a job. */
function factsOf(state) {
  if (state === undefined) return {};
  if (!state?.terms) return { step: state?.step ?? null };
  const { terms, price } = state;
  const { amount, fee, bytes, currency } = costOf(state);
  return {
    step: state.step, jobId: state.jobId, jobHash: state.jobHash, seller: state.seller, datasetId: terms.dataset, edition: terms.edition, sale: state.sale,
    buy: terms.buy, rows: price.rows, bytes, price: terms.price, amount, fee, total: fee && totalOf({ amount, fee }), currency, payBy: state.payBy, ...(isSealedPurchase(state) && { sealed: true }),
  };
}

/**
 * @param {object} o
 * @param {object} o.client - signed in as the buyer
 * @param {object} o.sealed - its sealed hires (createBuyer in sealed-hires/buyer.js)
 * @param {object} [o.node] - the chain source that is asked what the account says about SovGuard, else the one of config.toml
 * @param {{iAddress: string, address: string}} o.keys
 * @param {object} o.key - the buyer's key handle (src/signer/light.js)
 * @param {string} o.buyerId - the buyer's name on this computer, for the commands to go on with
 * @param {object} o.record - the dataset as Junction41 lists it; with `question` and `notes` from planDatasetHire
 * @param {string} [o.amount] - what the buyer expects to pay to the seller
 * @param {string} [o.maxTotal] - the most that it may cost, with the fee
 * @param {string} o.currency
 * @param {{termsHash: string, value: string}} [o.listing] - the listing that somebody said yes to before: on other terms nothing is ordered
 * @param {string} [o.terms] - the fingerprint of the listing's terms that the buyer named: on other ones nothing is ordered
 * @param {(line: string) => void} o.say
 * @param {((total: string) => Promise<boolean>)|null} o.confirm - asks a person; null where nobody is there
 * @param {((price: object|null) => Promise<void>)|null} [o.canPay] - where it is paid right after: ends the run where that can't be done now, before anybody is asked and before it is ordered.
 *   Asked with null before the price is, and once more with it
 * @param {string} [o.purchase] - the number of a purchase of the local door
 * @param {boolean} [o.isOnce] - waits for nobody: where the seller hasn't answered yet, it ends with ORDER_WAITS
 * @param {boolean} [o.isOnlyFound] - orders nothing: only an order that may have gone out is looked for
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
    if (found) {
      o.state = found.state;
      const { record, terms, at } = found.state;
      if (OPEN.includes(found.job.sale.stage)) {
        checkAmount(o, costOf(found.state), found.job);
        checkMost(o, costOf(found.state));
      }
      o.say(`  You have ordered this already (${minute(at)}). It goes on from there.`);
      o.say(`  ${readersLine({ kind: nameOf(record), isSealed: isSealedPurchase(found.state) })}`);
      for (const line of wordsFor({ record, bought: terms, price: costOf(found.state), notes: [] })) o.say(`  ${line}`);
    } else if (o.isOnlyFound) return { ok: false, code: 'NOT_ORDERED', message: 'Nothing was ordered.', ...factsOf(null) };
    else found = await order(o);
    if (!found) return { ok: true, code: 'NOT_ORDERED', message: 'Nothing was ordered.' };
    o.state = found.state;
    if (!ENDED.includes(found.job.sale.stage)) await canOpen(o);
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
    if (isEnd(e)) return end({ ...e.answer, ...factsOf(o.state) });
    const { code, message, more } = inWords(e, o.buyerId, o.state);
    return end({ ok: false, code, message, ...([401, 429].includes(e.statusCode) && { retryable: true }), ...factsOf(o.state), ...more });
  }
}

module.exports = {
  FIRST_NAP_MS, LAST_NAP_MS, SLOWER, DAY_MS, paymentDied, buyData, priceNow, costOf, declinedWords, exact, factsOf, inWordsBefore, isNo, jobById, locked, minute, readFailure, refuse, save, totalOf, canOpen,
};
