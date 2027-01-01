'use strict';
/**
 * The steps of a purchase of data: its price, the order, the payment, and the data itself. They are those of the commands `hire`, `pay`
 * and `data-open`, for an order that carries this purchase's own number (`purchase` in its file, data-purchase-files.js): so a purchase
 * orders once for ever, and what a person bought by a command is another one.
 *
 *   buy      orders, and pays once the seller has the data ready. The seller's answer and the network's confirmation are news: it doesn't wait for them
 *   cancel   takes an order back that isn't paid
 *   open     fetches, checks and opens it
 *   follow   looks how it stands afterwards: a dispute, the data sent again, the end
 */
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const { checkQuestion } = require('@junction41/sovagent-sdk/sovdata');
const { KIND_OF_SERVICE } = require('../access-contract-buyer');
const { runPay } = require('../buy/pay-run');
const { disputeBuyerJob } = require('../buyer-dispute');
const { deliveryDir, isSealedPurchase, partsDir, purchaseFile, readPurchases } = require('../data-purchase-files');
const { readDataset } = require('../dataset-hire');
const { buyData, priceNow, refuse } = require('../dataset-sale-buyer');
const { keyToSend, noteDispute } = require('../dataset-sale-dispute');
const { formatsOf } = require('../dataset-save-as');
const { listingRefusal } = require('../harness-approvals');
const { runnerOf } = require('../hosting/who-runs');
const { doorNumber } = require('../junction41-rules');
const { mayOrder } = require('../spend-policy');
const { listingIn } = require('../order-facts');
const { withdrawnOf } = require('../skills/withdrawn');
const { callError, causeOf, isOver, reasonOf } = require('./codes');
const { handsOn, noting } = require('./hands');
const { moneyOf } = require('./money');
const { listOfWithdrawn } = require('./skills');
const { termsOf } = require('./terms');
const { SOON_MS, isAway } = require('./work');

const AGAIN_MS = 20_000;
const HOUR_AGAIN_MS = 5 * 60_000;
const OWNER_AGAIN_MS = 10 * 60_000;
const ROWS = doorNumber('rows');
const ROWS_BYTES = doorNumber('rows-size') * 1_000_000;

/** The seller can't say a price now, or the dataset is being published anew: the same again later. */
const PRICE_LATER = ['SELLER_COUNTING', 'SELLER_BUSY', 'SELLER_UNREACHABLE', 'SELLER_ANSWER_INVALID', 'SELLER_KEY_CHANGED', 'DATASET_EDITION_CHANGED', 'DATASET_PRICE_CHANGED'];
/** Nothing is wrong with the purchase itself: it can be ordered once another one is paid or over. */
const ORDER_LATER = ['ORDER_OPEN_ALREADY', 'TOO_MANY_UNPAID_SALES'];
/** The order is over, and nothing is paid for it any more. */
const PAY_OVER = ['PAY_TOO_LATE', 'PAY_DECLINED'];

/** @param {object} o - as createWork's; also `files` (files.js), `wake(id)` (run.js), and in `tools` `openInTurn`: one after the other, because each may take half a gigabyte of memory */
function createData({ tools, book, move, files, paymentOnFile, wake, now = Date.now, log = () => {} }) {
  const nobody = async () => { throw new Error('Nobody is asked here'); };
  const quiet = { say: () => {}, warn: () => {}, ask: nobody };
  const throws = (code, message) => { throw Object.assign(new Error(message), { code }); };
  const buyerOf = (p) => tools.openBuyer(p.buyerAgent, throws);
  const dirOf = (p) => path.join(tools.agentsDir, p.buyerAgent);
  /** What this computer knows of the order: its file, or undefined. */
  const orderOf = (p) => readPurchases(dirOf(p)).find((s) => s?.purchase === p.id);

  /** The question in the form of the shared rules, checked against the dataset's own fields. */
  function askedOf({ whole, question }, { fields }) {
    const { where = [], q, sort, limit } = question ?? {};
    return checkQuestion(whole ? { buy: 'whole' } : { buy: 'rows', where, ...(q === undefined ? {} : { q }), ...(sort === undefined ? {} : { sort }), ...(limit === undefined ? {} : { limit }) }, fields);
  }

  /** Who buys, with their session and their sealed hires: every order for data is one. */
  async function sealedBuyerOf(p) {
    const { keys, agent } = await buyerOf(p);
    return { keys, client: agent.client, sealed: tools.sealedBuyerOf(p.buyerAgent, agent).buyer };
  }

  async function offer(q, buyerAgent) {
    const { agent } = await tools.openBuyer(buyerAgent, () => throws('no_buyer_agent', 'no_buyer_agent'));
    const { client } = agent;
    const listing = await client.getService(q.listingId).catch((e) => { if (e.statusCode === 404) return null; throw e; });
    if (!listing) return { refuse: 'not_for_sale' };
    const no = listingRefusal(q, listing);
    if (no) return { refuse: no };
    if (KIND_OF_SERVICE[listing.serviceType] !== 'data') return { refuse: 'kind_not_available' };
    // A listing that is sold by dataset can't be hired as such, and this purchase names one: what else would stand in its way, the dataset below says.
    if (listing.hireable === false && listing.hireBlockedReason !== 'SOLD_BY_DATASET') return { refuse: 'seller_unavailable', cause: listing.hireBlockedReason ?? null };
    const { ok, code, record } = await readDataset(client, q.seller, q.datasetId, { isSkill: q.kind === 'skill' });
    if (!ok) return { refuse: reasonOf({ code }), cause: code };
    if (record.serviceId !== q.listingId) return { refuse: 'not_for_sale', cause: 'DATASET_OF_ANOTHER_LISTING' };
    const asked = askedOf(q, record);
    if (!asked.ok) return { refuse: 'invalid_request', cause: 'QUESTION_DOESNT_FIT', wrong: `question: ${asked.message}` };
    // Its files would stay here after the payment (index.js, refuseWithdrawn).
    if (q.kind === 'skill' && withdrawnOf(await listOfWithdrawn(tools, { log, of: q.datasetId }), record.edition.sha256)) return { refuse: 'not_for_sale', cause: 'SKILL_WITHDRAWN' };
    if (!tools.sealedAreOn()) return { refuse: 'not_sealed', cause: 'SEALED_OFF_HERE' };
    let price;
    try { price = await priceNow({ client, sealed: tools.sealedBuyerOf(buyerAgent, agent).buyer, record, question: asked.question, currency: tools.coin, now }); } catch (e) {
      if (PRICE_LATER.includes(e.code)) throw callError('seller_busy', 'The seller can\'t say the price just now. Nothing was kept. Ask again with the same key.', { retryAfter: e.retryAfter || 30, cause: e.code });
      const reason = reasonOf(e);
      if (reason !== 'error') return { refuse: reason === 'price_changed' ? 'not_for_sale' : reason, cause: e.code };
      if (isAway(e)) throw e;
      if (e.name === 'HireError') return { refuse: 'not_sealed', cause: e.code };
      if (e.name === 'BuyerHireError') return { refuse: 'invalid_request', cause: e.code }; // the seller's program, or the shared rules, take no such question
      if (e.statusCode >= 400 && e.statusCode < 500 && ![401, 408, 429].includes(e.statusCode)) return { refuse: 'invalid_request', cause: e.code };
      throw e;
    }
    const runner = await runnerOf(tools, client, q.seller);
    if (runner.refuse) return runner;
    if (runner.runBy) return { refuse: 'kind_not_available', cause: 'HOSTED_NOT_HERE' };
    const { facts, sovguard } = price;
    const hasOwn = sovguard.mine === 'own' || sovguard.theirs === 'own'; // else there is nothing to say of it: Junction41's reads in no such hire
    return {
      listingName: record.title ?? null, sellerName: record.sellerName ?? listing.qualifiedName ?? null, ...moneyOf(price.amount, price.currency, price.fee), sealed: true, isHire: true, sovguard: hasOwn ? sovguard : null,
      terms: termsOf(listing, { isData: true, isSkill: record.kind === 'package', facts }), warning: listing.warning, rows: price.rows, bytes: price.bytes, edition: record.edition.number, ...listingIn(facts),
    };
  }

  // ── the order and its payment ───────────────────────────────────────────────────────────────────────────────────
  /** Orders it, or looks how the order stands: what buyData says. `isOnlyFound`: only an order that went out is looked for. */
  async function order(p, { isOnlyFound = false } = {}) {
    const { keys, client, sealed } = await sealedBuyerOf(p);
    const its = orderOf(p);
    if (p.jobId && !its) return { ok: false, code: 'PURCHASE_FILE_DAMAGED' }; // nothing is ordered a second time
    let { record } = its ?? {};
    if (!record) {
      const now_ = await readDataset(client, p.seller, p.datasetId, { isSkill: p.kind === 'skill' });
      if (!now_.ok) return now_;
      ({ record } = now_);
      if (record.edition.number !== p.offer.edition) return { ok: false, code: 'DATASET_PRICE_CHANGED' };
    }
    const asked = askedOf(p, record);
    if (!asked.ok) return { ok: false, code: 'DATASET_PRICE_CHANGED' };
    if (!p.begun) move(p.id, { begun: true });
    const canPay = async (price) => {
      const may = mayOrder({ who: p.seller, amount: price?.amount ?? p.offer.price });
      if (!may.allowed) throw refuse('SPEND_DENIED', `${may.reason.replace(/\.?$/, '.')} Nothing was ordered.`, may.retryable ? { retryable: true } : {});
    };
    const is = await buyData({
      client, sealed, keys, key: keys.key, buyerId: p.buyerAgent, agentDir: dirOf(p), record, question: asked.question, notes: [], listing: p.offer.listing, amount: p.offer.price, maxTotal: p.maxTotal, currency: p.offer.currency,
      say: quiet.say, confirm: null, canPay, purchase: p.id, isOnce: true, isOnlyFound, now,
    });
    // A purchase from before every hire was sealed that wasn't ordered yet: from here Junction41 can't read it any more.
    if (!p.offer.isHire && isSealedPurchase(orderOf(p) ?? {})) move(p.id, { offer: { ...p.offer, isHire: true } });
    return is;
  }

  const paidNow = (p, txid) => {
    const paid = [{ what: 'price', amount: p.offer.total, txid: txid ?? null, at: new Date(now()).toISOString() }];
    return { state: 'working', reason: null, cause: null, todo: 'open', paid, spent: p.offer.total };
  };
  const over = (state, reason, cause = null) => ({ state, reason, cause, todo: null, asks: [] });
  const waits = (p, patch, again) => { move(p.id, patch); return again === undefined ? {} : { again }; };

  async function buy(p) {
    const is = await order(p);
    const at = is.jobId && !p.jobId ? { jobId: is.jobId } : {};
    const known = Boolean(is.jobId ?? p.jobId);
    switch (is.code) {
      case 'ORDER_WAITS': return waits(p, { ...at, state: 'placed', reason: null, cause: null }, at.jobId ? SOON_MS : undefined); // their answer is news
      case 'DATA_READY': case 'PAYMENT_BEGUN': return pay(move(p.id, { ...at, ...(p.reason === 'payment_unknown' ? {} : { state: 'paying', reason: null, cause: null }) }));
      case 'ALREADY_PAID': move(p.id, { ...at, ...paidNow(p) }); return {};
      case 'PAYMENT_MISSING': return waits(p, { ...at, state: 'needs_owner', reason: 'payment_unknown', cause: is.code }, OWNER_AGAIN_MS);
      case 'SELLER_DECLINED': case 'SELLER_DIDNT_ANSWER': move(p.id, { ...at, ...over('refused', reasonOf(is), orderOf(p)?.over?.reason) }); return {};
      case 'ORDER_EXPIRED': case 'ORDER_CANCELLED': move(p.id, { ...at, ...over('ended', p.cancelled ?? reasonOf(is)) }); return {};
      default: break;
    }
    const reason = reasonOf(is);
    const cause = causeOf(is);
    if (reason === 'limit_of_the_hour') return waits(p, { ...at, state: 'paying', reason, cause }, HOUR_AGAIN_MS);
    if (is.retryable || (!known && is.step === 'keyed')) return waits(p, { ...at, cause }, AGAIN_MS);
    if (ORDER_LATER.includes(cause)) return waits(p, { cause }, OWNER_AGAIN_MS);
    if (known || is.code === 'PURCHASE_FILE_DAMAGED') return waits(p, { ...at, state: 'needs_owner', reason, cause }, OWNER_AGAIN_MS);
    // Nothing is ordered, and it isn't any more what somebody said yes to: it is judged anew, each time after a longer wait.
    if (['price_changed', 'offer_changed'].includes(reason) || cause === 'DATASET_EDITION_CHANGED') return waits(p, { begun: false, judgedAt: 0, rounds: (p.rounds ?? 0) + 1 }, Math.min(1000 * 2 ** (p.rounds ?? 0), OWNER_AGAIN_MS));
    move(p.id, over('refused', reason, cause));
    return {};
  }

  /** Everything is checked before money moves, and only what was agreed to is paid (dataset-sale-pay.js). It looks once. */
  async function pay(p) {
    const is = await runPay({ tools, buyerAgentId: p.buyerAgent, jobId: p.jobId, options: { yes: true }, isOnce: true, ...quiet });
    if (is.ok) { move(p.id, paidNow(p, is.txid)); return {}; }
    const reason = reasonOf(is);
    if (reason === 'limit_of_the_hour') return waits(p, { state: 'paying', reason, cause: is.code }, HOUR_AGAIN_MS);
    if (is.retryable) return waits(p, { state: 'paying', reason: null, cause: is.code }, AGAIN_MS); // where a payment may be out, it isn't
    if (PAY_OVER.includes(is.code)) {
      const { txid } = is; // it came too late, and is owed back
      move(p.id, { ...over('ended', reason === 'error' ? 'expired_unpaid' : reason, is.code), ...(txid ? { paid: paidNow(p, txid).paid, spent: p.offer.total } : {}) });
      return {};
    }
    return waits(p, { state: 'needs_owner', reason: is.txid ? 'payment_unknown' : reason, cause: is.code }, OWNER_AGAIN_MS);
  }

  async function cancel(p) {
    const end = (sent = null) => { move(p.id, { ...over('ended', p.cancelled, p.cancelled === 'not_ordered' ? p.cause : null), ...(sent?.txid ? { paid: paidNow(p, sent.txid).paid, spent: p.offer.total } : {}) }); return {}; };
    if (!p.begun) return end();
    const state = orderOf(p);
    if (!state || state.step === 'priced') return end();
    if (!p.jobId) {
      const { jobId, step, retryable } = await order(p, { isOnlyFound: true });
      if (!jobId) return retryable || step === 'keyed' ? { again: AGAIN_MS } : end();
      p = move(p.id, { jobId });
    }
    const paid = await paymentOnFile(p);
    if (paid?.code) return { again: AGAIN_MS };
    const hire = await handsOn({ tools, of: { buyerAgent: p.buyerAgent, jobId: p.jobId, isSealed: isSealedPurchase(state) } });
    const { payment, sale } = hire.job;
    if ((paid && !paid.isRefused) || payment?.txid) { move(p.id, { cancelled: null, todo: 'buy' }); return {}; }
    if (sale?.stage !== 'hired') return end(paid); // it isn't paid, and so it ends by itself
    try { await hire.cancel(); } catch (e) { if (isAway(e) || e.laterMs) return { again: AGAIN_MS }; }
    return end(paid);
  }

  // ── the data ────────────────────────────────────────────────────────────────────────────────────────────────────
  const hashOf = (file) => new Promise((resolve, reject) => {
    const hash = createHash('sha256');
    fs.createReadStream(file).on('error', reject).on('data', (c) => hash.update(c)).on('end', () => resolve(hash.digest('hex')));
  });

  /** Puts the data into the purchase's own folder, checked. Data that is wrong is said, and isn't handed out. */
  async function open(p) {
    const isSecond = orderOf(p)?.delivery === 2;
    const round = isSecond || p.comesAgain ? 2 : 1;
    const into = path.join(book.filesOf(p.id), String(round));
    fs.mkdirSync(into, { recursive: true, mode: 0o700 });
    const is = await tools.openInTurn(() => tools.openDataOrder({
      signIn: async () => (await buyerOf(p)).agent.client, keys: tools.loadAgentKeys(p.buyerAgent), buyerAgentId: p.buyerAgent, jobId: p.jobId, wishes: { out: into }, onlyNewer: Boolean(p.comesAgain) && !isSecond, say: () => {},
    }));
    const state = orderOf(p);
    const at = { reviewUntil: state?.partsExpireAt ?? p.reviewUntil, deliverySignedAt: signedAt(p, state) };
    if (is.ok) {
      const { size } = fs.statSync(is.file);
      const file = { no: 1, name: path.basename(is.file), size, sha256: await hashOf(is.file), at: path.relative(book.filesOf(p.id), is.file) };
      move(p.id, { ...at, files: [file], delivery: { key: `delivery-${round}`, round }, comesAgain: false, wrong: false, isFile: formatsOf(state.record)[0] === 'file', state: 'delivered', reason: null, cause: null, todo: 'follow' });
      return {};
    }
    const cause = is.code;
    if (cause === 'DATA_WRONG') { move(p.id, { ...at, files: [], delivery: { key: `delivery-${round}`, round }, comesAgain: false, state: 'delivered', reason: 'data_wrong', cause: state?.wrong?.[0] ?? cause, todo: 'follow' }); return {}; }
    if (cause === 'NOTHING_NEW') return waits(p, { comesAgain: false, todo: 'follow' }, AGAIN_MS);
    if (cause === 'DATA_NOT_PAID') return waits(p, { cause }, AGAIN_MS); // Junction41 doesn't have the confirmation yet
    if (is.retryable) throw Object.assign(new Error(is.message), { code: cause }); // tried again, later each time
    return waits(p, { ...at, state: 'needs_owner', reason: reasonOf(is), cause }, OWNER_AGAIN_MS);
  }
  /** When the seller signed for it, as Junction41 gave it with the parts. */
  function signedAt(p, state) {
    try {
      const { signedAt: at } = JSON.parse(fs.readFileSync(path.join(deliveryDir(dirOf(p), state), 'delivery.json'), 'utf8'));
      return at ? new Date(Number(at) * 1000).toISOString() : null;
    } catch { return null; }
  }

  async function follow(p) {
    const { agent: { client } } = await buyerOf(p);
    const { status, sale } = await client.getJob(p.jobId);
    if (sale?.deliveryNumber === 2 && p.delivery?.round !== 2) { move(p.id, { comesAgain: true, todo: 'open', state: 'working', reason: null, cause: null, wrong: false }); return {}; }
    const isWrong = Boolean(p.reason === 'data_wrong' || p.wrong);
    switch (status) {
      case 'completed': move(p.id, over('completed', null)); break;
      case 'resolved': move(p.id, over('ended', 'refunded')); break;
      case 'resolved_rejected': move(p.id, over('ended', p.withdrawn ? 'dispute_withdrawn' : 'dispute_rejected')); break;
      case 'defaulted': case 'attach_failed': move(p.id, { state: 'disputed', reason: 'refund_waits', wrong: isWrong, lateSince: p.lateSince ?? new Date(now()).toISOString() }); break; // the right data didn't come: they owe it back
      case 'disputed': case 'rework': move(p.id, { state: 'disputed', reason: sale?.disputeAnswer?.action === 'refund' ? 'refund_waits' : null, wrong: isWrong, lateSince: null }); break;
      case 'failed': return waits(p, { state: 'needs_owner', reason: 'payment_unknown', cause: 'PAYMENT_MISSING' }, OWNER_AGAIN_MS);
      case 'cancelled': move(p.id, over('ended', 'expired_unpaid')); break;
      default: move(p.id, { state: 'delivered', reason: isWrong ? 'data_wrong' : null, ...(isWrong ? {} : { cause: null }), reviewUntil: sale?.partsExpireAt ?? p.reviewUntil }); break;
    }
    return {};
  }

  /** With `sendKey` Junction41 gets the key of this one order, and can check the data: of a sealed one with what was ordered and what came. It can't be sent later. */
  async function dispute(p, reason, { sendKey = false, note, hire } = {}) {
    if (hire?.isSealed) {
      await hire.dispute(reason, note, { isProven: sendKey === true });
      await noteDispute(dirOf(p), p.jobId).catch(() => {}); // it is open, whatever this disk says
      return;
    }
    const { keys, agent: { client } } = await buyerOf(p);
    const saleKey = sendKey === true ? await keyToSend(dirOf(p), keys.iAddress, p.jobId) : undefined;
    const is = await disputeBuyerJob({ client, keys, key: noting(keys.key, note), jobId: p.jobId, reason, saleKey });
    if (!is.ok) throw Object.assign(new Error(is.message), { code: is.code, ...(is.retryable ? { laterMs: 30_000 } : {}) });
    await noteDispute(dirOf(p), p.jobId).catch(() => {}); // it is open, whatever this disk says
  }

  /** Rows of the data as it was opened and checked, each as its line: {lines, offset, next, total}. As many as fit, and at most `limit`. */
  async function rows(p, { offset = 0, limit = ROWS } = {}) {
    if (p.files.length === 0) throw callError('wrong_state', p.reason === 'data_wrong' ? `This ${p.kind} isn't what was ordered, so it isn't handed out` : `A purchase that is ${p.state} has no rows`, p.reason ? { reason: p.reason } : {});
    if (p.isFile) throw callError('wrong_state', 'This is a file, and has no rows: fetch it with files/1');
    const { fd } = files.open(p, 1);
    const input = fs.createReadStream(null, { fd });
    const found = [];
    let [no, bytes, isMore] = [0, 0, false];
    try {
      for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
        if (line === '') continue;
        no += 1;
        if (no <= offset) continue;
        bytes += Buffer.byteLength(line);
        if (found.length === limit || (bytes > ROWS_BYTES && found.length > 0)) { isMore = true; break; }
        found.push(line);
      }
    } finally { input.destroy(); }
    return { lines: found, offset, next: isMore ? offset + found.length : null, total: p.offer.rows };
  }

  /** What came from the seller, and what was asked: 90 days after the end nobody needs them any more. */
  function forget(p) {
    const state = orderOf(p);
    if (!state || !isOver(p.state)) return;
    fs.rmSync(partsDir(dirOf(p), state), { recursive: true, force: true });
    fs.rmSync(purchaseFile(dirOf(p), state), { force: true });
  }

  /** Junction41 has one unpaid order for a question. Once this one is paid or over, whoever waits for that has their turn. */
  const lettingOthers = (step) => async (p) => {
    const is = await step(p);
    if (book.get(p.id).todo !== 'buy') for (const { id, cause } of book.open()) if (cause === 'ORDER_OPEN_ALREADY') wake(id);
    return is;
  };

  return { offer, steps: { buy: lettingOthers(buy), cancel: lettingOthers(cancel), open, follow }, dispute, rows, forget };
}

module.exports = { createData };
