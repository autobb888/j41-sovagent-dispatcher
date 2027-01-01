'use strict';
/**
 * The steps of a purchase of a sovagent's work: what it would cost, the hire and its payment, and what becomes of it. The hire is the
 * command's (buy/hire-run.js) with this purchase's own number, so that a step that was cut off and is done again finds the same hire and
 * the same payment.
 *
 *   buy      orders, and pays once the seller has taken it. Without their answer it waits for news, and not for them
 *   cancel   takes an order back that isn't paid
 *   follow   looks how it stands, and fetches what was delivered
 *   more     pays for what the seller asked for, and the program said yes to
 *   rework   says yes to a rework, and pays for it if it costs something
 */
const path = require('node:path');
const { KIND_OF_SERVICE } = require('../access-contract-buyer');
const { LATER_CODES } = require('../buy/ending');
const { runHire } = require('../buy/hire-run');
const { runPay } = require('../buy/pay-run');
const { REWORK_CHANGED } = require('../buyer-dispute');
const { listingRefusal } = require('../harness-approvals');
const { createRequests } = require('../hire-requests');
const { leastOf, listingPriceIn } = require('../listing-price');
const { listingIn, nameOnChain } = require('../order-facts');
const { isLate } = require('../promised-work');
const { fateOf, waitOf } = require('../sealed-hires/junction41');
const { isLater } = require('../sealed-hires/later');
const { runnerOf } = require('../hosting/who-runs');
const { isRented, RENTED } = require('./access');
const { callError, causeOf, reasonOf } = require('./codes');
const { handsOn } = require('./hands');
const { feeOn, fixed, moneyOf, satsOf, text } = require('./money');
const { AGAIN_MS, TOO_OLD, createSellerStarts } = require('./seller-starts');
const { termsOf } = require('./terms');

const WALLET_AGAIN_MS = 20_000;
/** News that came while the order was on its way out is seen with one more look. */
const SOON_MS = 5000;
const HOUR_AGAIN_MS = 5 * 60_000;
const OWNER_AGAIN_MS = 10 * 60_000;
const LAST_AGAIN_MS = 10_000;
const DAY_MS = 24 * 3600_000;
/** They do it again, and until when isn't known yet. */
const REDO = { from: null, isOver: false, isOwners: false };

const NO_LINE = new Set(['NO_CONNECTION', 'HIRE_PAGE_WRONG']);
/**
 * Nobody could be asked: the same again later. Every other failure is an answer: a revoked identity too, though Junction41 says it where it says that nobody is signed in,
 * and what the seller's program or the shared rules say to a question.
 */
const isAway = (e) => e.code !== 'IDENTITY_REVOKED' && e.name !== 'BuyerHireError' && (e.laterMs !== undefined || LATER_CODES.has(e.code) || e.code === 'AUTH_BACKOFF' || ((e.name !== 'HireError' || NO_LINE.has(e.code)) && fateOf(e) === 'later'));
const away = (e) => callError('junction41_away', 'Junction41, or the Verus node, can\'t be asked just now. Nothing was kept. Ask again with the same key.', { retryAfter: Math.ceil((e.laterMs ?? 30_000) / 1000), ...(e.code ? { cause: String(e.code) } : {}) });

/**
 * @param {object} o
 * @param {object} o.tools - this computer, as for src/buy
 * @param {(id: string, patch: object) => object} o.move - changes a purchase, and tells of it
 * @param {object} [o.starts] - seller-starts.js
 * @param {(purchase: object) => string} [o.textOf] - its words. Those for a helper don't lie in the purchase
 * @param {(purchase: object) => Promise<void>} [o.beforeOrder] - what has to be done before anything of it leaves this computer. When it throws, nothing does
 * @param {(o: object) => Promise<object>} o.payMore - pays an extension or a rework. With `isOnlyAsked` it says whether that could be paid
 * @param {(purchase: object) => Promise<object|null>} o.paymentOnFile - what this computer noted of its payment (hire-payment.js)
 * @param {(purchase: object) => {what: string, txid: string, amount: number, at: number}[]} o.paidOnTop - what it noted of payments for more time and reworks
 * @param {(purchase: object, delivery: object, hire: object) => Promise<object|null>} o.saveFiles
 * @param {(purchase: object, hire: object) => Promise<void>} o.tellMessage
 * @param {{back: (purchase: object) => void, byHand: (purchase: object, amount: string, at: number) => object}} o.takeMore - the day's sum of the rule that a further payment is counted in
 * @param {(purchase: object) => boolean} o.isStuck - its step hasn't got on for a while
 */
function createWork({ tools, move, starts = createSellerStarts(), textOf = (p) => p.text, beforeOrder = async () => {}, payMore, paymentOnFile, paidOnTop = () => [], saveFiles, tellMessage, takeMore, isStuck = () => false, now = Date.now }) {
  const nobody = async () => { throw new Error('Nobody is asked here'); };
  const quiet = { say: () => {}, warn: () => {}, ask: nobody };
  const hands = (p) => handsOn({ tools, of: { buyerAgent: p.buyerAgent, jobId: p.jobId, isSealed: (p.kind === 'agent' || isRented(p.kind)) && p.offer.sealed } });

  /**
   * What this purchase would be now, before anybody agrees to it: the offer, or { refuse, cause }. Throws where nobody can be asked.
   * Nothing is ordered, and nothing of it is written anywhere.
   */
  async function offer(q, buyerAgent) {
    const { agent } = await tools.openBuyer(buyerAgent, (code) => { throw Object.assign(new Error(code), { code: 'no_buyer_agent' }); });
    const listing = await agent.client.getService(q.listingId).catch((e) => { if (e.statusCode === 404) return null; throw e; });
    if (!listing) return { refuse: 'not_for_sale' };
    const no = listingRefusal(q, listing);
    if (no) return { refuse: no };
    if ((KIND_OF_SERVICE[listing.serviceType || 'agent'] ?? null) !== q.kind) return { refuse: 'kind_not_available' };
    if (listing.hireable === false) return { refuse: 'seller_unavailable', cause: listing.hireBlockedReason ?? null };
    const asked = listingPriceIn(listing, tools.coin);
    const least = asked.ok ? leastOf(listing.serviceType, asked.price, tools.coin) : null;
    if (least === null) return { refuse: 'currency_not_taken' };
    if (q.amount && satsOf(q.amount) < satsOf(text(Number(least)))) return { refuse: 'invalid_request', cause: 'AMOUNT_TOO_LITTLE', wrong: `amount is at least ${text(Number(least))} for this listing` };
    const price = q.amount ?? text(Number(least));
    if (!tools.sealedAreOn()) return { refuse: 'not_sealed', cause: 'SEALED_OFF_HERE' };
    let plan;
    try {
      plan = await tools.sealedBuyerOf(buyerAgent, agent).buyer.plan({ seller: q.seller, service: nameOnChain(listing), amount: price, currency: tools.coin, text: q.text || (isRented(q.kind) ? '' : '-'), isForHelper: Boolean(q.forHire), ...(isRented(q.kind) && { kind: RENTED[q.kind] }) });
    } catch (e) {
      if (isAway(e) || !e.code) throw e;
      const reason = reasonOf(e);
      return { refuse: reason === 'error' ? 'not_sealed' : reason, cause: e.code };
    }
    if (!plan.isSealed) return { refuse: 'not_sealed', cause: 'NOT_SEALED' };
    const runner = await runnerOf(tools, agent.client, q.seller);
    if (runner.refuse) return runner;
    if (runner.runBy && isRented(q.kind)) return { refuse: 'kind_not_available', cause: 'HOSTED_NOT_HERE' };
    const facts = plan.listing;
    return {
      listingName: listing.name ?? null, sellerName: listing.qualifiedName ?? listing.agentName ?? null, ...moneyOf(price, tools.coin), sealed: true,
      sovguard: { toBuyer: plan.sovguard.toBuyer, toSeller: plan.sovguard.toSeller, mine: plan.sovguard.mine, theirs: plan.sovguard.theirs ?? null },
      terms: termsOf(listing, { facts }), warning: listing.warning, rows: null, bytes: null, edition: null, ...listingIn(facts), ...runner,
    };
  }

  /** The price as it was paid. Money that left this computer stands here, whatever became of the hire. */
  const asPaid = (p, txid) => ({ paid: [...p.paid, { what: 'price', amount: p.offer.total, txid: txid ?? null, at: txid ? new Date(now()).toISOString() : null }], spent: p.offer.total });

  /** What the hire or its payment came to. */
  function bought(p, out) {
    const at = out.jobId && !p.jobId ? { jobId: out.jobId } : {};
    if (out.ok) {
      move(p.id, { ...at, state: 'working', reason: null, cause: null, todo: 'follow', ...asPaid(p, out.txid) });
      return {};
    }
    const { code } = out;
    const has = Boolean(at.jobId ?? p.jobId);
    if (code === 'ACCEPT_PENDING') { move(p.id, { ...at, state: 'placed', reason: null, cause: null }); return at.jobId ? { again: SOON_MS } : {}; } // their answer is news
    if (code === 'PAY_ALREADY_PAID') { move(p.id, { ...at, state: 'working', reason: null, cause: null, todo: 'follow', ...asPaid(p, null) }); return {}; }
    const reason = reasonOf(out);
    if (reason === 'limit_of_the_hour') { move(p.id, { ...at, state: 'paying', reason, cause: code }); return { again: HOUR_AGAIN_MS }; }
    if (code === 'PAY_PENDING') { move(p.id, { ...at, state: 'paying', reason: null, cause: code }); return { again: WALLET_AGAIN_MS }; }
    // Their program stopped saying it since the offer was made: it may be starting again just now.
    const isTooOld = !has && causeOf(out) === TOO_OLD;
    if (isTooOld && starts.isStarting(p.seller)) { move(p.id, { begun: false, judgedAt: 0, cause: TOO_OLD }); return { again: AGAIN_MS }; }
    // Whether there is a hire isn't known: the same number finds it.
    if (!isTooOld && (out.retryable || (!has && out.ordered === 'unknown') || reason === 'payment_unknown' || out.txid)) {
      move(p.id, { ...at, ...(has ? unsure(p, out, reason) ?? { state: out.txid ? 'paying' : p.state } : {}), cause: code });
      return { again: out.retryable || has ? WALLET_AGAIN_MS : OWNER_AGAIN_MS };
    }
    if (!has) {
      // Nothing is ordered, and it isn't any more what somebody said yes to. The buyer's own node may be some seconds ahead of Junction41's, or behind it.
      if (reason === 'offer_changed') { move(p.id, { begun: false, judgedAt: 0, cause: code, rounds: (p.rounds ?? 0) + 1 }); return { again: Math.min(WALLET_AGAIN_MS * 2 ** (p.rounds ?? 0), OWNER_AGAIN_MS) }; }
      if (reason === 'not_enough_money') { move(p.id, { state: 'needs_owner', reason, cause: code }); return { again: OWNER_AGAIN_MS }; }
      move(p.id, { state: 'refused', reason, cause: causeOf(out), todo: null });
      return {};
    }
    if (reason === 'seller_declined') { move(p.id, { ...at, cause: code }); return { again: SOON_MS }; } // it is over, and the hire says why
    // It is ordered, and wasn't paid. If the hire is over by itself, that is the answer.
    move(p.id, { ...at, state: 'needs_owner', reason, cause: code });
    return { again: OWNER_AGAIN_MS };
  }

  /** Nobody could say for a while whether a payment left, or Junction41 doesn't take it: that is the owner's to look into. */
  const unsure = (p, out, reason) => ((out.txid || reason === 'payment_unknown') && isStuck(p) ? { state: 'needs_owner', reason: 'payment_unknown' } : null);

  const numberOf = (p) => `door-${p.id}`;
  /** It is written down before an order leaves (hire-requests.js). */
  const mayBeOut = (p) => p.begun && createRequests(path.join(tools.agentsDir, p.buyerAgent)).read(numberOf(p)) !== null;
  const order = (p, pay) => runHire({
    tools, buyerAgentId: p.buyerAgent, seller: p.seller, isOldReadable: p.offer.sealed === false, acceptWaitMs: 0, ...quiet,
    options: { yes: true, pay, maxTotal: p.maxTotal, requestId: numberOf(p), service: p.listingId, amount: p.offer.price, currency: p.offer.currency, description: textOf(p) || undefined, listing: p.offer.listing, runBy: p.offer.runBy ?? null, isForHelper: Boolean(p.forHire) },
  });

  async function buy(p) {
    if (!p.jobId) {
      if (!p.begun) {
        await beforeOrder(p);
        p = move(p.id, { begun: true }); // from here the order may exist
      }
      return bought(p, await order(p, true));
    }
    const at = await standing(p);
    if (at === 'over') return {};
    if (at === 'unknown') return { again: WALLET_AGAIN_MS };
    const out = await runPay({ tools, buyerAgentId: p.buyerAgent, jobId: p.jobId, options: { yes: true, maxTotal: p.maxTotal }, ...quiet });
    if (at === 'open') return bought(p, out);
    // It came too late, and Junction41 knows of it now: so it is owed back.
    const isTold = out.ok || out.code === 'PAY_ALREADY_PAID' || (out.txid && (await paymentOnFile(p))?.isRefused);
    if (!isTold) return bought(p, out);
    move(p.id, { ...over('ended', 'expired_unpaid'), ...asPaid(p, out.txid) });
    return {};
  }

  /** The program or the owner takes it back. Money that went out before that isn't taken back: then it goes on as bought. */
  async function cancel(p) {
    const end = (sent = null) => { move(p.id, { ...over('ended', p.cancelled), ...(p.cancelled === 'not_ordered' || p.forHire ? { cause: p.cause } : {}), ...(sent?.txid ? asPaid(p, sent.txid) : {}) }); return {}; };
    if (!p.jobId) {
      if (!mayBeOut(p)) return end();
      let found;
      try { found = await order(p, false); } catch (e) { // finds the hire that was ordered
        if (e.code !== 'HIRE_GONE') throw e;
        return end(); // the words of a helper's order went with the hire that it was for. If it came, it stands there unpaid, and nobody pays it any more
      }
      const { jobId, ordered, retryable } = found;
      if (!jobId && (retryable || ordered === 'unknown')) return { again: WALLET_AGAIN_MS };
      if (!jobId) return end();
      p = move(p.id, { jobId });
    }
    const paid = await paymentOnFile(p);
    if (paid?.code) return { again: WALLET_AGAIN_MS };
    if (paid && !paid.isRefused) { move(p.id, { cancelled: null, todo: 'buy' }); return {}; }
    if (!paid) {
      const at = await standing(p);
      if (at !== 'open') return at === 'over' ? {} : { again: WALLET_AGAIN_MS };
    }
    const hire = await hands(p);
    const { isPaid, status } = await hire.look();
    if (isPaid) { move(p.id, { cancelled: null, todo: 'buy' }); return {}; }
    if (status === 'requested') await hire.cancel(); // once the seller has taken it, it ends by itself when nobody pays
    return end(paid);
  }

  /**
   * How a hire stands that Junction41 has no payment for. `open`: it goes on. `over`: it ended, nothing was paid, and that is written down.
   * What this computer sent goes before what Junction41 says: `late` where it ended and a payment is on file, `unknown` where the file can't say.
   */
  async function standing(p) {
    const { client } = (await tools.openBuyer(p.buyerAgent, (code, message) => { throw Object.assign(new Error(message), { code }); })).agent;
    const { status, payment, timestamps, declined } = await client.getJob(p.jobId);
    if (payment?.txid || !['cancelled', 'failed', 'resolved', 'resolved_rejected'].includes(status)) return 'open';
    const paid = await paymentOnFile(p);
    if (paid) return paid.code ? 'unknown' : 'late';
    move(p.id, stateOf(p, { status: 'cancelled', isTaken: Boolean(timestamps?.accepted), declined: declined?.reason ?? null }));
    return 'over';
  }

  const over = (state, reason) => ({ state, reason, cause: null, todo: null, asks: [] });
  /** The state of a purchase from that of its hire. */
  function stateOf(p, is) {
    /** The program said yes to one that is more than this purchase may cost: that is the owner's to decide. */
    const asking = (asks, state) => (p.held && asks.some((a) => a.id === p.held.askId)
      ? { state: 'needs_owner', reason: p.held.reason, cause: null, asks } : { state, reason: null, cause: null, asks, held: null });
    switch (is.status) {
      case 'completed': return over('completed', null);
      case 'cancelled': return p.cancelled ? { ...over('ended', p.cancelled), ...(p.forHire && { cause: p.cause }) } : is.declined ? { ...over(p.paid.length ? 'ended' : 'refused', 'seller_declined'), cause: is.declined } : is.isTaken || p.paid.length ? over('ended', 'expired_unpaid') : over('refused', 'seller_silent');
      case 'resolved': return over('ended', 'refunded');
      case 'resolved_rejected': return over('ended', p.withdrawn ? 'dispute_withdrawn' : 'dispute_rejected');
      case 'failed': return over('ended', 'failed');
      case 'attach_failed': case 'defaulted': return { state: 'disputed', reason: 'refund_waits', cause: null, asks: [], lateSince: p.lateSince ?? new Date(now()).toISOString() }; // they owe it back
      case 'disputed': {
        const { isTheirs, isOwners, action, cost, code } = is.dispute ?? {};
        const why = action === 'refund' && !code ? 'refund_waits' : action === 'pending' && isTheirs ? 'seller_complained' : null;
        if (action !== 'rework' || code || p.declined?.includes('rework')) return { state: 'disputed', reason: why, cause: code ?? null, asks: [] };
        const asks = [{ id: 'rework', what: 'rework', amount: text(Number(cost) || 0), currency: p.offer.currency, ...(isTheirs ? { isTheirs } : {}) }]; // on the seller's own complaint, which the program's can still replace
        return isOwners ? { state: 'needs_owner', reason: 'owners_complaint', cause: null, asks, held: null } : asking(asks, 'needs_answer');
      }
      default: {
        const asks = is.asks.filter((a) => !p.declined?.includes(a.id)).map(({ id, what, amount, currency, tokens, code }) => ({ id, what, amount: text(amount), currency, ...(tokens === null ? {} : { tokens }), ...(code ? { code } : {}) }));
        const at = is.status === 'delivered' || (p.kind === 'model' && is.status === 'in_progress') ? 'delivered' : asks.some((a) => !a.code) ? 'needs_answer' : 'working';
        const next = asking(asks, at);
        return { ...next, ...(next.state === 'working' && is.redo && isLate(is.redo.from, now()) ? { reason: 'work_late' } : {}), cause: is.trouble };
      }
    }
  }

  /** What a second go at the work costs that the owner said yes to with a command, as long as no payment for it is known. The program's own yes is paid from here. */
  function toPay(p, { job }, { status }) {
    const bill = status === 'rework' && !p.more ? job.reworkInvoice : null;
    return bill && bill.status !== 'paid' && !bill.awaitingConfirmation ? text(Number(bill.amount)) : null;
  }

  /** What the owner paid with a command, `extend` or `pay-rework`, is in the purchase as well, once. What the program said yes to is noted where it is paid. */
  function noteByHand(p) {
    if (p.more) return p;
    for (const { what, txid, amount, at } of paidOnTop(p)) {
      if (p.paid.some((is) => is.txid === txid)) continue;
      const cost = text(amount);
      const taken = takeMore.byHand(p, cost, at); // first the day's sum: cut off in between, it is counted twice for that day, and never not at all
      p = move(p.id, { spent: fixed(satsOf(p.spent) + satsOf(cost)), paid: [...p.paid, { what, amount: cost, txid, at: new Date(at).toISOString() }], taken: [...p.taken, taken] });
    }
    return p;
  }

  /**
   * How long until work that isn't here is looked at again. Where that may end by itself it begins with seconds and takes a quarter of the time that has gone by already, up to
   * ten minutes, or as long as was asked for: whoever has too much to do isn't asked by each purchase all the time. It is never more than a quarter of what is left to complain in.
   */
  function againIn({ notHereSince, reviewUntil }, no, mayEnd) {
    const wait = mayEnd ? Math.max(WALLET_AGAIN_MS, Math.min(OWNER_AGAIN_MS, (now() - Date.parse(notHereSince)) / 4), waitOf(no) ?? 0) : OWNER_AGAIN_MS;
    const left = reviewUntil ? Date.parse(reviewUntil) - now() : 0;
    return left > 0 ? Math.max(LAST_AGAIN_MS, Math.min(wait, left / 4)) : wait;
  }

  async function follow(p) {
    const hire = await hands(p);
    const is = await hire.look();
    if (is.status === 'requested') return {};
    p = noteByHand(p);
    if (is.dispute?.action === 'rework' && !is.dispute.code) is.dispute.isOwners = await hire.isOwners(p.complaint);
    const redo = is.redo && { from: is.redo.from, isOver: isLate(is.redo.from, now()), isOwners: await hire.isOwners(p.complaint) }; // on whose complaint they do it again
    let next = { lateSince: null, notHereSince: null, heldMessage: null, isDone: false, ...stateOf(p, is), reviewUntil: is.reviewUntil, sovguard: is.sovguard ?? p.sovguard, toPay: toPay(p, hire, is), ...(redo || p.redo ? { redo } : {}) };
    // No news comes when the seller's time is over, and it may begin with a payment.
    let again = !next.redo || next.redo.isOver ? undefined : next.redo.from === null ? HOUR_AGAIN_MS : Math.min(DAY_MS, Math.max(0, Date.parse(next.redo.from) - now()) + 500);
    if (is.delivery && is.status !== 'rework' && !['ended', 'refused'].includes(next.state) && is.delivery.key !== p.delivery?.key) {
      const no = is.delivery.code ? is.delivery : await saveFiles(p, is.delivery, hire);
      if (no) {
        next.notHereSince = p.notHereSince ?? new Date(now()).toISOString();
        if (no.code === 'SOVGUARD_NOT_CHECKED') next.heldMessage = no.held ?? null; // what its owner can let through
        const isWaiting = isLater(no); // that says nothing about the work, and it isn't its owner's to mend
        const mayCome = isWaiting || reasonOf(no) === 'files_dont_fit';
        // It isn't the program's to accept before its files are here. Where it completed by itself in the meantime the buyer has paid, so they are still fetched.
        next.isDone = is.status === 'completed' && mayCome;
        if (next.state === 'delivered' || next.isDone) Object.assign(next, { state: isWaiting ? 'working' : 'needs_owner', todo: 'follow' });
        Object.assign(next, { reason: isWaiting ? next.reason : reasonOf(no), cause: no.code });
        again = againIn(next, no, mayCome);
        if (next.state === 'completed') next.notHereSince = null; // nothing more can come
      } else next = { ...next, deliverySignedAt: is.delivery.signedAt };
    }
    // What wasn't here by now never comes: Junction41 has removed it.
    if (is.isGone && next.state === 'completed' && (p.notHereSince || !p.delivery)) Object.assign(next, { reason: 'files_missing', cause: 'TEXTS_REMOVED' });
    const isOverThere = next.todo === null || next.isDone;
    if (isOverThere && p.more) takeMore.back(p); // nobody pays that any more
    move(p.id, { ...next, ...(isOverThere ? { more: null } : {}) });
    await tellMessage(p, hire);
    return again === undefined ? {} : { again, isPlanned: next.notHereSince === null }; // the end of the seller's time is waited for, and nothing is wrong
  }

  const GOES_ON = ['accepted', 'in_progress', 'paused', 'rework', 'delivered', 'disputed'];
  /** What was to be paid isn't any more: how the hire stands says what comes now. */
  const leftOut = (p) => { takeMore.back(p); move(p.id, { more: null, todo: 'follow' }); return {}; };

  /** What the program said yes to is paid. That it is within what the purchase may cost was settled with the yes. */
  async function more(p) {
    const { askId, extensionId: known, before } = p.more;
    const hire = await hands(p);
    if (!GOES_ON.includes(hire.job.status)) return leftOut(p);
    const { amount } = p.more;
    let extensionId = known;
    if (!extensionId) {
      const may = await payMore({ what: 'extension', isOnlyAsked: true, hire, buyerAgentId: p.buyerAgent, jobId: p.jobId, amount });
      if (!may.ok) return paidMore(p, may, 'more');
      const asked = await hire.costOf(askId);
      if (asked !== null && asked !== amount) return leftOut(p); // they changed it since
      if (hire.known && !before) { move(p.id, { more: { ...p.more, before: await hire.known() } }); return { again: 0 }; }
      let agreed;
      try { agreed = await hire.agree(askId, { before, amount }); } catch (e) { if (isAway(e) || !e.code) throw e; return leftOut(p); }
      if (satsOf(agreed.amount) !== satsOf(amount)) return leftOut(p);
      ({ extensionId } = agreed);
      p = move(p.id, { more: { ...p.more, extensionId } });
    }
    return paidMore(p, await payMore({ what: 'extension', hire, buyerAgentId: p.buyerAgent, jobId: p.jobId, amount, extensionId }), 'more');
  }

  async function rework(p) {
    const hire = await hands(p);
    if (!GOES_ON.includes(hire.job.status)) return leftOut(p);
    if (!p.more.isAgreed) {
      const { status } = await hire.look();
      if (status === 'disputed') {
        if (await hire.isOwners(p.complaint)) return leftOut(p); // the owner complained since, and answers it
        const cost = text(await hire.reworkCost());
        if (cost !== p.more.amount) return leftOut(p); // they changed it since
        const may = await payMore({ what: 'rework', isOnlyAsked: true, hire, buyerAgentId: p.buyerAgent, jobId: p.jobId, amount: cost });
        if (!may.ok) return paidMore(p, may, 'rework');
        try { await hire.acceptRework(cost); } catch (e) { if (REWORK_CHANGED.includes(e.code)) return leftOut(p); throw e; }
      }
      p = move(p.id, { more: { ...p.more, isAgreed: true }, redo: REDO });
    }
    if (satsOf(p.more.amount) === 0n) { move(p.id, { more: null, todo: 'follow', state: 'working', asks: [], redo: REDO }); return {}; }
    return paidMore(p, await payMore({ what: 'rework', hire, buyerAgentId: p.buyerAgent, jobId: p.jobId, amount: p.more.amount }), 'rework');
  }

  function paidMore(p, out, what) {
    if (out.ok) {
      const cost = feeOn(p.more.amount);
      move(p.id, { more: null, todo: 'follow', state: 'working', reason: null, cause: null, asks: [], spent: fixed(satsOf(p.spent) + satsOf(cost)), paid: [...p.paid, { what, amount: cost, txid: out.txid, at: new Date(now()).toISOString() }] });
      out.told?.(); // it stands in the purchase now: a payment is told once
      return {};
    }
    out.told?.();
    const reason = reasonOf(out);
    if (out.code === 'EXTEND_REJECTED' || out.code === 'EXTEND_NOT_OPEN') return leftOut(p);
    if (reason === 'limit_of_the_hour') { move(p.id, { state: 'paying', reason, cause: out.code }); return { again: HOUR_AGAIN_MS }; }
    if (out.retryable || out.txid || out.code === 'PAY_PENDING') { move(p.id, { ...(unsure(p, out, reason) ?? { state: 'paying', reason: null }), cause: out.code }); return { again: WALLET_AGAIN_MS }; }
    move(p.id, { state: 'needs_owner', reason, cause: out.code });
    return { again: OWNER_AGAIN_MS };
  }

  return { offer, hands, steps: { buy, cancel, follow, more, rework } };
}

module.exports = { createWork, isAway, away, SOON_MS };
