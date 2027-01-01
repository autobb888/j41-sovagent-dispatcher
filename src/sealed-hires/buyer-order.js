'use strict';
/**
 * The buyer's part of a sealed hire until it is paid: the order, the seller's answer to it, and the look at everything before money
 * goes. Junction41 passes all of it on and is believed in none of it. What counts is the line that this side signed, the key that the
 * seller's own identity stands behind (seller-says.js), and an answer that the seller signed.
 *
 * The order is on this computer, with its secrets, before Junction41 hears of it, and goes out as the same bytes however often it is
 * sent. So a crash at any point leaves one order, and never a paid one that can't be read.
 */
const { randomUUID } = require('node:crypto');
const { hireAmount, saleKeyPair, saleOrder } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { saleAmount, toHex } = require('@junction41/sovagent-sdk/sovdata');
const { paymentDiffers, viewDiffers } = require('@junction41/sovagent-sdk/dist/hires/view.js');
const { notKept } = require('../account-word');
const { declinedLine, jobAlreadyPaid } = require('../hire-pay');
const { feeOf } = require('../platform-fee');
const { HireError, codeOf } = require('./errors');
const { fateOf, partsOf, waitOf } = require('./junction41');
const { TYPES, createKindsThere } = require('./kinds');
const { asksFor, paysPrice, satsOf } = require('./order-check');
const { takesNoneOfOurs } = require('./other-side');
const { computerOrder } = require('./way-in');

/** Someone who waits for the answer sees it within seconds. */
const ASK_EVERY_MS = 3000;
/** A seller's program that changes its key twice in a row is just being set up. */
const KEY_AGAIN_MS = 60_000;
/** What no SovGuard of Junction41's looks into, by the kind of the hire. */
const NEVER_READ = { computer: 'a rented computer', model: 'the calls of a model', data: 'data' };
const coinsOf = (sats) => hireAmount(`${sats / 100_000_000n}.${String(sats % 100_000_000n).padStart(8, '0')}`);
/** The price on the chain is another one than this order has: with that price, where there is a clear one. */
function otherPrice(kind, listing, { amount, currency }) {
  const asked = asksFor(kind, listing, currency);
  const sentence = kind === 'computer' ? `On the chain this computer costs ${asked} ${currency} for its time, and exactly that is paid. You offer ${amount}. Nothing was ordered`
    : `On the chain this listing costs ${asked} ${currency}, and you offer ${amount}. Nothing was ordered`;
  return new HireError(kind === 'computer' ? 'SELLER_PRICE_TIME' : 'SELLER_PRICE', asked === null ? {} : { sentence });
}

/** Junction41 doesn't have this order, because it is sealed for a key that the seller's program doesn't have any more. */
const isForOldKey = (e) => e.code === 'HIRE_ORDER_NOT_TAKEN' && e.why === 'SELLER_KEY_CHANGED';
const isTooOld = (e) => e.code === 'HIRE_ORDER_NOT_TAKEN' && e.why === 'INVALID_TIMESTAMP';
/** What somebody agrees to beside the amount: the listing, and the SovGuards that read along, of which `theirs` stands in no order and may be unknown. */
const agreedOf = ({ listing, sovguard: { toBuyer, toSeller, theirs } }) => ({ termsHash: listing.termsHash, toBuyer, toSeller, theirs });
/** Throws where `is` isn't what was agreed to as `was`. */
function checkAgreed(was, is) {
  if (was.termsHash !== is.termsHash) throw new HireError('OFFER_CHANGED');
  if (was.toBuyer !== is.toBuyer || was.toSeller !== is.toSeller || (was.theirs ?? is.theirs) !== is.theirs) {
    throw new HireError('OFFER_CHANGED', { sentence: 'Who reads this hire has changed since it was read: the seller has another SovGuard now. Nothing was ordered. To order it as it is now, do the same again' });
  }
}

/**
 * Is this what the buyer signed? Who, how much, the address, the terms. `isToPay`: money follows, so the amount and the fee have to be
 * the line's to the last digit. Once it is paid the hire costs more with each extension.
 */
function checkShown(hire, job, { isToPay = false } = {}) {
  const differs = (field) => new HireError('HIRE_VIEW_DIFFERS', { field });
  if (hire.jobId && job?.id !== hire.jobId) throw differs('the hire\'s number');
  const line = hire.facts();
  const isLast = isToPay && !jobAlreadyPaid(job);
  const other = isLast ? paymentDiffers(job ?? {}, hire.line, line) : viewDiffers(job ?? {}, hire.line, line, { isTaken: Boolean(partsOf(job).accept) });
  if (other) throw differs(other);
}

/**
 * @param {object} o
 * @param {object} o.sealed - createSealedHires of the buyer
 * @param {(seller: string) => Promise<object>} o.sellerSays - seller-says.js
 * @param {object} o.requests - hire-requests.js
 * @param {() => object} o.client
 * @param {(text: string) => Promise<string>} o.sign - createSealedBuyerSigner
 * @param {(o: object) => Promise<boolean|null>} o.checkSigned - signedBy of hire-signature.js
 * @param {object} o.sovguard - sovguard.js: whose this side has, and whom it doesn't order from
 * @param {(types: string[], client: object) => Promise<(type: string) => boolean>} [o.kindsThere] - what Junction41 takes sealed (kinds.js)
 * @param {(jobId: string, o: {who: string, amount: number, payTo?: string}) => boolean} o.noteSeller - whom it is ordered from, and `payTo`, their owner, who is paid where
 *   somebody runs the seller; false: this job was somebody else's
 */
function createOrders({ sealed, sellerSays, requests, client, sign, checkSigned, sovguard, noteSeller, now = Date.now, kindsThere = createKindsThere({ now }), sleep = (ms) => new Promise((go) => { setTimeout(go, ms); }) }) {
  const seconds = () => Math.floor(now() / 1000);
  /**
   * `bounty`: the hash of the line of the bounty that this is the award of (award.js). `sale`: what is bought of data or a skill, `terms` and `record` of the SDK's readSale; it has no text of
   * its own. `kind`: 'computer' or 'model', where it isn't work.
   */
  const wishOf = ({ seller, service, amount, currency, deadline, text, bounty, sale, kind }) => ({
    seller, service, ...(!sale && kind !== 'work' && { kind }), amount: hireAmount(amount), currency, deadline, ...(sale ? { sale: sale.terms } : { text }), ...(bounty && { bounty }),
  });

  /** The order that was made with this number before, or null. */
  function noted(id) {
    try { return requests.read(id); } catch (e) { throw new HireError(codeOf(e)); }
  }
  /** The same, whatever was ordered with it. */
  function madeAs(id) {
    const doc = noted(id);
    if (!doc) return null;
    const hire = doc.ref && sealed.open(doc.ref);
    if (doc.ref && !hire) throw new HireError('HIRE_FOLDER_NONE');
    if (!hire) throw new HireError('REQUEST_ID_USED');
    return hire;
  }
  function madeBefore(id, wish) {
    const hire = madeAs(id);
    if (hire && JSON.stringify(hire.kept().request?.wish) !== JSON.stringify(wish)) throw new HireError('REQUEST_ID_USED');
    return hire;
  }
  /** Junction41 hasn't got this order and won't get it. Its number is free again before the keys go. */
  async function forget(hire, id) {
    requests.remove(id);
    await sealed.drop(hire.ref);
  }

  /** The text of an order for data or a skill: its terms, with the address that only this hire has the key of. That key and the record stay with the hire, for the look before it is paid and to open what comes. */
  function saleText({ terms, record }, parties) {
    return {
      kind: 'data',
      text: saleOrder(terms, record, parties),
      async keepToo({ jobSecret }) { return { saleKey: toHex((await saleKeyPair(jobSecret, parties)).ivk), saleRecord: record }; },
    };
  }

  /** What is sealed as the order: the buyer's words, and with a computer the key that they come with. */
  const textOf = ({ kind, text }) => (kind === 'computer' ? computerOrder(text) : { ...(kind && { kind }), text });

  async function make(id, wish, says, { listing, guard, entered, sale }) {
    const saysForm = listing.form === 'offer' || Boolean(wish.bounty || sale || wish.kind) || await says.readsForm(); // an offer has no other order, nor has a bounty or what isn't work
    return requests.hold(id, async () => {
      const before = madeBefore(id, wish); // another program was faster
      if (before) return before;
      sovguard.noteBought(entered);
      const hire = await sealed.order({ ...(sale ? saleText(sale, { from: sealed.me.iAddress, to: wish.seller }) : textOf(wish)), to: wish.seller, intakeKey: says.key, guard, line: {
        service: wish.service, ...(saysForm && { form: listing.form }), termsHash: listing.termsHash, amount: wish.amount, fee: coinsOf(feeOf(satsOf(wish.amount))), currency: wish.currency, payment: 'prepay', payTo: listing.payTo[0],
        sovguardToBuyer: guard.kind === 'j41' ? 'j41' : null, sovguardToSeller: says.sovguard, deadline: wish.deadline, ts: seconds(), ...(wish.bounty && { bountyHash: wish.bounty }),
      } });
      let signature;
      try { signature = await sign(hire.line); } catch (e) { await sealed.drop(hire.ref); throw e; } // nobody has heard of it, and it can't be sent
      await hire.keep({ signature, keysSince: says.keysSince, theirs: says.guard, request: { id, wish } });
      requests.write(id, { ref: hire.ref });
      return hire;
    });
  }

  /** The number that Junction41 gave the order. What is shown under it has to be the order. */
  async function number(hire, job) {
    checkShown(hire, job);
    const { to, amount, payTo } = hire.facts();
    if (!noteSeller(job.id, { who: to, amount: Number(amount), ...(payTo !== to && { payTo }) })) throw new HireError('PAY_OTHER_JOB');
    if (hire.jobId !== job.id) await hire.setJob(job.id);
  }

  const viewOf = (hire) => client().getJob(hire.jobId);
  /** The job as it is now, once it is sure that it is this hire. */
  async function view(hire) {
    const job = await viewOf(hire);
    checkShown(hire, job);
    return job;
  }

  /** The order goes out, as the same bytes each time. */
  async function send(hire, id) {
    if (hire.jobId) { // it is there
      return { hire, job: await view(hire), requestId: id };
    }
    let job;
    try { job = await client().createSealedHire(hire.order()); } catch (e) {
      const why = codeOf(e);
      if (fateOf(e) === 'later') throw Object.assign(new HireError('HIRE_ORDER_WAITS', { why, laterMs: waitOf(e) ?? undefined }), { requestId: id });
      await forget(hire, id); // Junction41 looks first whether it has this order, so it doesn't
      throw why === 'OFFER_CHANGED' ? new HireError(why) : new HireError('HIRE_ORDER_NOT_TAKEN', { why });
    }
    await number(hire, job);
    return { hire, job, requestId: id };
  }

  /** What the seller says (seller-says.js), for an order of this kind and for the question what data costs. Throws where there can be none. */
  async function sellerOf(seller, kind) {
    if (!(await kindsThere([TYPES[kind]], client()))(TYPES[kind])) throw new HireError('HIRE_KIND_NOT_YET'); // nothing that the seller does would help
    const says = await sellerSays(seller, { kind });
    if (!says.isSealed) throw new HireError('NOT_SEALED');
    if (!await says.readsKind()) throw new HireError('SELLER_PROGRAM_TOO_OLD');
    return says;
  }

  /** No order where this buyer doesn't want Junction41's SovGuard to read what they send, and none for a helper. */
  const refuseOurs = (toSeller, isForHelper) => { if (toSeller === 'j41' && (isForHelper || sovguard.refusesOurs())) throw new HireError('SOVGUARD_OTHER_SIDE'); };

  /**
   * What an order would be, before anybody agrees to it. { isSealed: false } when this seller takes no sealed hires; else also `sovguard`,
   * `listing`, its text on the chain with the hash that is signed, and `order()`, which orders on those terms and gives { hire, job, requestId }. The same `requestId` again is the same order. `service` is the listing's
   * name on the chain, or the `id` of an offer; `deadline` in seconds or null. `kind`: what is ordered (kinds.js), or `sale`, in place of `text`: data or a skill (wishOf). `isForHelper`: it is for one of the hires that this dispatcher works on (src/helpers).
   * `isLast`: it is made once more already (onceMore).
   */
  async function plan({ requestId = randomUUID(), isForHelper = false, kind = 'work', isLast = false, ...o }) {
    if (!requests.isId(requestId)) throw new HireError('HIRE_VALUE', { field: 'request-id' });
    let wish;
    try { wish = wishOf({ deadline: null, kind, ...o }); } catch { throw new HireError('HIRE_VALUE', { field: 'amount' }); }
    /**
     * `send` gives the order to Junction41. Where that says that it never got there and can't be taken any more (`isOver`), it is made once more from what the seller says now, looked
     * at like the first time, and only if that is what was agreed to, `was`.
     */
    async function onceMore(send_, isOver, was) {
      try { return await send_(); } catch (e) {
        if (isLast && isForOldKey(e)) throw new HireError('SELLER_KEY_CHANGED', { laterMs: KEY_AGAIN_MS });
        if (isLast || !isOver(e)) throw e;
      }
      const anew = await plan({ requestId, isForHelper, kind, ...o, isLast: true });
      if (!anew.isSealed) throw new HireError('NOT_SEALED');
      if (anew.listing) checkAgreed(was, agreedOf(anew)); // without one another program was faster
      return anew.order();
    }
    const isReadable = Boolean(noted(requestId)?.order); // begun with this number, and `orderedBefore` goes on with it: but not for a seller who takes sealed ones by now
    const before = isReadable ? null : madeBefore(requestId, wish);
    if (before) {
      const { termsHash, sovguardToBuyer: toBuyer, sovguardToSeller: toSeller } = before.facts();
      if (!before.jobId) refuseOurs(toSeller, isForHelper);
      return {
        isSealed: true, isAgain: true, jobId: before.jobId ?? null, requestId, sovguard: { toBuyer, toSeller, mine: before.guard?.kind ?? null },
        order: () => onceMore(async () => ({ ...await send(before, requestId), isAgain: true }), (e) => isTooOld(e) || isForOldKey(e), { termsHash, toBuyer, toSeller, theirs: before.kept().theirs }),
      };
    }
    const { sale } = o;
    if (sale && wish.amount !== hireAmount(saleAmount(sale.terms))) throw new HireError('HIRE_VALUE', { field: 'amount' });
    const its = sale ? 'data' : kind;
    const says = its === 'work' ? await sellerSays(wish.seller) : await sellerOf(wish.seller, its);
    if (!says.isSealed) return { isSealed: false, requestId };
    if (isReadable) throw new HireError('REQUEST_ID_USED');
    const trouble = sealed.canKeep({ isNew: true });
    if (trouble) throw new HireError(trouble.code);
    // It throws where what is entered or what the account says can't be read, or where they entered Junction41's and it isn't there. A helper of one of one's own hires is ordered
    // without Junction41's on either side: whoever hired the sovagent was told that Junction41 doesn't read what helpers get.
    // Nor does Junction41's ever look into what isn't work, so whoever's account asks for it buys none of that.
    const isNeverRead = its !== 'work';
    const { guard, why, isListedOnly } = await sovguard.asBuyer({ isNeverRead: isForHelper || isNeverRead });
    if (why) throw isNeverRead ? notKept(why, sale?.record.kind === 'package' ? 'a skill' : NEVER_READ[its]) : new HireError(why);
    const entered = sovguard.entered('buying');
    refuseOurs(says.sovguard, isForHelper);
    if (wish.bounty && !await says.readsAward()) throw new HireError('SELLER_NO_BOUNTY');
    const listing = await says.listing(wish.service);
    if (guard.kind === 'j41' && takesNoneOfOurs(listing.entry)) throw new HireError('SELLER_TAKES_NO_SOVGUARD');
    if (!listing.payTo.length) throw new HireError('PAY_NOBODY');
    if (!paysPrice(its, listing, wish)) throw otherPrice(its, listing, wish); // a dataset's stands in the seller's catalog
    const makeIt = () => make(requestId, wish, says, { listing, guard, entered: entered?.kind ?? null, sale });
    const is = {
      isSealed: true, isAgain: false, listing: { form: listing.form, service: wish.service, termsHash: listing.termsHash, value: listing.value }, requestId, isSovguardOther: says.isSovguardOther,
      sovguard: { toBuyer: guard.kind === 'j41' ? 'j41' : null, toSeller: says.sovguard, mine: guard.kind, theirs: says.guard },
      isListedOnly,
      isFirstByAccount: guard.kind === 'j41' && !entered && !sealed.list().some((h) => h.role === 'buyer'),
      make: makeIt, // signed and kept, and nobody has heard of it: an award sends all of them at once
    };
    return { ...is, order: () => onceMore(async () => send(await makeIt(), requestId), isForOldKey, agreedOf(is)) };
  }

  /**
   * The seller's answer in this view: true when it is there and is the one that counts. Its signature, its key, and that it is for this
   * order. The first good one is kept, and another one later is an alarm.
   */
  async function look(hire, job) {
    const { accept } = partsOf(job);
    if (hire.isAccepted) {
      if (!accept) throw new HireError('HIRE_VIEW_DIFFERS', { field: 'the seller\'s answer' });
      try { await hire.accepted(accept); } catch (e) {
        if (e.code === 'HIRE_ACCEPT_OTHER') await hire.change((kept) => { kept.alarm ??= { code: e.code, at: now() }; });
        throw e;
      }
      return true;
    }
    if (!accept) return false;
    const { to } = hire.facts();
    const isIts = await checkSigned({ by: to, text: accept.text, signature: accept.signature, since: hire.kept().keysSince });
    if (isIts === false) throw new HireError('ACCEPT_UNSIGNED');
    if (isIts !== true) throw new HireError('ACCEPT_UNCHECKED', { laterMs: ASK_EVERY_MS });
    await hire.accepted(accept);
    await hire.keep({ acceptSignature: accept.signature }); // the proof of it is here too
    return true;
  }

  /**
   * Everything that money follows, as it is now. Gives the job's view when it may be paid. `waitMs`: so long it is asked again while the
   * seller hasn't answered, or the chain can't be asked. Throws ACCEPT_PENDING when there is no answer then.
   */
  async function payable(hire, { waitMs = 0, everyMs = ASK_EVERY_MS } = {}) {
    for (const until = now() + waitMs; ;) {
      let no = null;
      try {
        const job = await viewOf(hire);
        checkShown(hire, job, { isToPay: Boolean(partsOf(job).accept) }); // before the seller has taken it there is no address yet
        if (await look(hire, job)) return job;
        if (job.declined) throw new HireError('SELLER_DECLINED', { sentence: `${declinedLine(job.declined)} ${job.payment?.txid ? 'You have paid for it, and the seller owes you that back' : 'Nothing is paid'}` });
        if (job.status !== 'requested') throw new HireError('ACCEPT_NEVER');
        no = new HireError('ACCEPT_PENDING', { laterMs: everyMs });
      } catch (e) {
        if (e.code !== 'ACCEPT_UNCHECKED' && (e instanceof HireError || e?.name === 'SealedHireError' || e?.syscall || fateOf(e) !== 'later')) throw e;
        no = e;
      }
      if (now() >= until) throw no;
      await sleep(everyMs);
    }
  }

  /** The hire behind a job of this buyer, or null for one that Junction41 can read. Throws when it is sealed and can't be opened here. */
  async function find(jobId, job = null) {
    let hire = sealed.byJob(jobId);
    if (!hire && /^[0-9a-f]{64}$/.test(String(job?.jobHash))) {
      hire = sealed.open(job.jobHash); // the order went out, and the program ended before it knew the number
      if (hire && hire.role === 'buyer') await number(hire, job);
    }
    if (hire && hire.role !== 'buyer') throw new HireError('HIRE_WRONG_SIDE');
    if (!hire && job?.sealed) throw new HireError('HIRE_FOLDER_NONE');
    return hire;
  }

  /** The order that was made with this number goes out once more, as the same bytes: { hire, job }, or null where none was made. */
  async function again(id) {
    const hire = madeAs(id);
    return hire && send(hire, id);
  }

  return { plan, payable, find, look, view, madeAs, again, sellerOf, forget, number };
}

module.exports = { agreedOf, checkAgreed, createOrders, checkShown, coinsOf };
