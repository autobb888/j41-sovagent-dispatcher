'use strict';
/**
 * The local door: a program of the owner's asks for a purchase, and this dispatcher sees it through. The buy list decides, or the owner
 * does; then it is ordered, paid, followed and fetched without anybody's help, also after a start anew. The calls are in routes.js, the
 * steps in work.js and data.js, the words in codes.js.
 *
 * What may be spent is settled here, before anything is ordered: the purchase's own `maxTotal`, the rule's largest total, and the
 * rule's sum for a day. Each is looked at and counted in one go, so two purchases can't both have the last of a day.
 *
 * A sovagent that hires others for one of its own hires buys here too (src/helpers), with `forHire` in its purchase. In place of the buy
 * list its owner's sums in the listing decide, a rule that forbids counts all the same, and nobody is ever asked.
 */
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { matchRule, ONCE } = require('../harness-buylist');
const { canonical } = require('../harness-api');
const { changesOf, isOther } = require('../order-facts');
const { dayOf, isLate } = require('../promised-work');
const { isRented } = require('./access');
const { createBook } = require('./book');
const { doorNumber, doorTime, lengthOf } = require('../junction41-rules');
const { DOOR, callError, isOver, reasonOf } = require('./codes');
const { createFiles } = require('./files');
const { createFollower } = require('./follower');
const { isWithin } = require('../helpers/checks');
const { mostOf } = require('./most');
const { feeOn, fixed, satsOf, text: amountText } = require('./money');
const { createReviews, isReview } = require('./reviews');
const { createPurchaseRunner } = require('./run');
const { AGAIN_MS, TOO_OLD, createSellerStarts } = require('./seller-starts');
const { isLikeData, listOfWithdrawn } = require('./skills');
const { withdrawnOf } = require('../skills/withdrawn');
const { readersOfPurchase, sovguardOf } = require('./terms');
const { away, createWork, isAway } = require('./work');

const KEY = new RegExp(`^[A-Za-z0-9._:-]{1,${doorNumber('key')}}$`);
const SELLER = /^i[1-9A-HJ-NP-Za-km-z]{25,40}$/;
const KINDS = ['agent', 'data', 'skill', 'compute', 'model'];
const TEXT_MAX = lengthOf('text');
const PURPOSE_MAX = doorNumber('purpose');
const PENDING_MAX = doorNumber('waiting');
const PENDING_MS = doorTime('yes');
const ORDER_MS = doorTime('order');
const HOUR_MS = 3600_000;
/** What doesn't get on for so long is the owner's to know, and a payment that nobody can say anything about theirs to look into. */
const UNSURE_MS = doorTime('unsure');
const STUCK_AGAIN_MS = 10 * 60_000;
/** A step that waits for less isn't stuck: it waits for news that is on its way. */
const SHORT_MS = 10_000;
const OWED_MS = doorTime('owed-back');
const TIDY_MS = 60_000;
/** An offer that was read just now isn't read again before the order. */
const FRESH_MS = 60_000;
const REVIEW_NOTICE = { least: doorTime('closing-least'), most: doorTime('closing-most') };
/** What a sale costs, what is bought, and who can read it: another one needs another yes. */
const SAME = ['price', 'fee', 'total', 'currency', 'sealed', 'sovguard', 'edition', 'runBy'];

const isText = (v, most) => typeof v === 'string' && v.trim() !== '' && v.length <= most;
const bad = (message) => { throw callError('bad_request', message); };

/**
 * Until every hire was sealed a program could say `readableBy: "junction41"`: Junction41 may read this one. Nobody makes use of that any more, and it
 * may still be there. So it is the same purchase with it and without, also one that the version before kept with the hash of both.
 */
const MAY_READ = { readableBy: 'junction41' };
const hashOf = (body) => createHash('sha256').update(canonical(body)).digest('hex');
function hashesOf({ readableBy: _, ...body }) { return [hashOf(body), hashOf({ ...body, ...MAY_READ })]; }

/** What a program asks for, checked: the body without its key. */
function readRequest(body, { isPrice = false } = {}) {
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  if (!KINDS.includes(b.kind)) bad(`kind is one of ${KINDS.join(', ')}`);
  if (!SELLER.test(String(b.seller))) bad('seller is an i-address');
  if (!isText(b.listingId, 128)) bad('listingId is needed');
  if (b.purpose !== undefined && !(typeof b.purpose === 'string' && b.purpose.length <= PURPOSE_MAX)) bad(`purpose is a text with at most ${PURPOSE_MAX} characters`);
  if (b.readableBy !== undefined && b.readableBy !== MAY_READ.readableBy) bad('readableBy is "junction41", or not there. It does nothing any more: every hire of work is sealed');
  let maxTotal = null;
  if (b.maxTotal !== undefined || !isPrice) {
    try { maxTotal = amountText(typeof b.maxTotal === 'string' ? b.maxTotal : NaN); } catch { bad('maxTotal is needed: the most that this may cost with the fee, as a text like "2.5"'); }
    if (satsOf(maxTotal) === 0n) bad('maxTotal is more than 0');
  }
  const q = { kind: b.kind, seller: b.seller, listingId: b.listingId, text: b.text ?? null, purpose: b.purpose || null, maxTotal };
  if (b.kind === 'agent') {
    if (!(isPrice && b.text === undefined) && !isText(b.text, TEXT_MAX)) bad(`text says what the sovagent is to do, with at most ${TEXT_MAX} characters`);
    return { ...q, text: b.text ?? '' };
  }
  if (b.amount !== undefined && b.kind !== 'model') bad('amount is only for a model: how much is paid in advance. Everything else has its price');
  if (isRented(b.kind)) {
    if (b.text !== undefined && !isText(b.text, TEXT_MAX)) bad(`text says something to the seller, with at most ${TEXT_MAX} characters, or it isn't there`);
    if (b.amount === undefined) return q;
    let amount = null;
    try { amount = amountText(typeof b.amount === 'string' ? b.amount : NaN); } catch { /* below */ }
    if (amount === null || satsOf(amount) === 0n) bad('amount is what is paid in advance, without the fee, as a text like "2.5"');
    return { ...q, amount };
  }
  if (!isText(b.datasetId, 48)) bad('datasetId is needed');
  const { question } = b;
  if (b.kind === 'skill') {
    if (question !== undefined || b.text !== undefined) bad('A skill is bought whole: no question, and no text');
    return { ...q, datasetId: b.datasetId, whole: true, question: null };
  }
  if ((b.whole === true) === (question !== undefined)) bad('Either whole is true, or question says which rows');
  if (question !== undefined && (question === null || typeof question !== 'object' || Array.isArray(question))) bad('question is {where, q, sort, limit}');
  if (b.text !== undefined) bad('Data has a question, and no text');
  return { ...q, text: null, datasetId: b.datasetId, whole: b.whole === true, question: question ?? null };
}

/**
 * @param {object} o
 * @param {string} o.dir - the dispatcher's folder
 * @param {object} o.registry @param {object} o.buylists @param {object} o.ruleSpend - as the front door has them
 * @param {(harnessId: string) => string|null} o.buyerAgentOf - which sovagent of this computer a program buys as
 * @param {(harnessId: string) => boolean} o.harnessRevoked
 * @param {(entry: object) => void} o.audit - the log of what was decided (harness-approvals.js)
 * @param {(type: string, data: object) => void} o.emit
 * @param {object} o.tools - as for src/buy, with the sessions of the running dispatcher
 * @param {Function} o.payMore @param {Function} o.paymentOnFile @param {Function} o.paidOnTop - see work.js
 * @param {() => (() => void)|null} [o.enter] - counts a payment, so that a stop waits for it
 * @param {(agentId: string) => boolean} [o.hasNews] - does Junction41 tell this sovagent of changes by itself now?
 * @param {() => string} [o.reviews] - `[door] reviews` of config.toml: see reviews.js
 * @param {() => {open: number, new_in_an_hour: number}} [o.most] - `[door]` of config.toml: so many purchases of one program at a time, and new ones in an hour
 * @param {{look: Function, textOf: Function, tellBuyer: Function}} [o.helpers] - for the purchases with `forHire`: may this one be bought now, its words, and that the buyer of that hire knows of it (helpers/host.js)
 */
function createDoor({
  dir, registry, buylists, ruleSpend, buyerAgentOf, harnessRevoked, audit, emit, tools, payMore, paymentOnFile, paidOnTop, enter, hasNews, reviews: setting, most = () => ({}), helpers = null, makeData = null, now = Date.now, log = () => {}, runner: ofRunner = {},
}) {
  const book = createBook({ dir, now, log });
  const files = createFiles({ book, now });
  const iso = (ms = now()) => new Date(ms).toISOString();
  const starts = createSellerStarts({ now });
  let runner = null;
  let tidyTimer = null;

  /** The sums of a day. Where they can't be read nothing is bought, and only the owner hears which file it is. */
  const spend = Object.fromEntries(['take', 'add', 'giveBack', 'today'].map((name) => [name, (...args) => {
    try { return ruleSpend[name](...args); } catch (e) {
      if (e.code !== 'SPEND_UNREADABLE') throw e;
      log(`[Door] ${e.message}`);
      throw callError('spend_unreadable', 'What was spent today can\'t be read here. The owner has to look, and nothing is bought.');
    }
  }]));

  // ── what a purchase may cost, in the sums of a day ──────────────────────────────────────────────────────────────
  const NO_WORDS = { text: null, purpose: null, question: null };
  const giveBack = (p, taken) => { for (const t of taken) spend.giveBack(p.harnessId, t.ruleId, t.amount, t.at); };
  const takeMore = {
    /** Null, or why this can't be paid without the owner. `isOwner`: they said yes to it. */
    take(p, amount, { isOwner = false } = {}) {
      const cost = feeOn(amount);
      if (satsOf(p.spent) + satsOf(cost) > satsOf(p.maxTotal)) return { reason: 'over_max_total' };
      const at = now();
      if (!isOwner && rulesFor(p).decision === 'deny') return { reason: 'deny_rule' };
      const rule = p.ruleId && !isOwner ? buylists.get(p.harnessId).find((r) => r.id === p.ruleId) : null;
      if (p.ruleId && !isOwner && !rule) return { reason: 'no_rule' };
      if (rule) { if (!spend.take(p.harnessId, rule, cost, at)) return { reason: 'daily_cap' }; } else spend.add(p.harnessId, '_owner', cost, at);
      return { taken: { ruleId: rule?.id ?? '_owner', amount: cost, at, isMore: true } };
    },
    /** What was counted for a payment that isn't made any more. */
    back({ id }) {
      const p = book.get(id);
      const t = p.taken.findLast((x) => x.isMore);
      if (!t) return;
      book.change(id, { taken: p.taken.filter((x) => x !== t) });
      giveBack(p, [t]);
    },
    /** The owner paid it with a command. Nobody is asked any more, and it counts for the day of the payment: the rule that allowed the purchase has that much less. */
    byHand(p, amount, at) {
      const ruleId = p.ruleId ?? '_owner';
      spend.add(p.harnessId, ruleId, amount, at);
      return { ruleId, amount, at };
    },
  };

  const tell = (p, type = `purchase.${p.state}`) => emit(type, { purchaseId: p.id, harnessId: p.harnessId, state: p.state, ...(p.reason ? { reason: p.reason } : {}) });
  /** What a payment that left may hang on, or nobody can sign: only the owner can look into that. */
  const FOR_OWNER = ['payment_unknown', 'identity_revoked'];
  /**
   * A purchase for one of a sovagent's own hires asks nobody. What would wait for the owner isn't bought then, or is taken back where it is ordered and
   * not paid. Once something is paid, it is the owner's to look at like every other.
   */
  function askingNobody(p, patch) {
    const isAsked = ['pending_approval', 'needs_owner'].includes(patch.state) && !FOR_OWNER.includes(patch.reason);
    if (!p.forHire || !isAsked || p.paid.length || patch.paid?.length) return patch;
    if (!p.begun) return { ...patch, state: 'refused', todo: null, expiresAt: null };
    return { ...patch, state: 'placed', reason: null, cancelled: patch.reason, todo: 'cancel', expiresAt: null };
  }
  /** Changes a purchase: first on the disk, then the day's sums and whoever listens. */
  function move(id, patch) {
    const before = book.get(id);
    patch = askingNobody(before, patch);
    const isEnd = patch.state !== undefined && isOver(patch.state) && !before.endedAt;
    const back = isEnd && before.paid.length === 0 && !patch.paid?.length ? before.taken : [];
    const { redo = before.redo } = patch;
    const isSettled = before.complaint && ['working', 'delivered'].includes(patch.state) && !redo; // what the seller does again is for that complaint still
    const p = book.change(id, { ...patch, ...(isSettled ? { complaint: null } : {}), ...(isEnd ? { endedAt: iso(), todo: null, more: null, held: null, stuck: null, ...(back.length ? { taken: [] } : {}) } : {}), ...(patch.state === 'refused' ? NO_WORDS : {}) });
    giveBack(p, back);
    if (p.state !== before.state || p.reason !== before.reason) tell(p);
    return p;
  }

  /** Something new from the seller stands in the chat: said without its words. */
  async function tellMessage({ id }, hire) {
    const p = book.get(id);
    if (isOver(p.state) && p.lastNo !== undefined) return;
    let last = p.lastNo ?? 0;
    let isNew = false;
    for (const m of await hire.messages(last)) { last = Math.max(last, m.no); isNew ||= m.by === 'seller'; }
    if (last === (p.lastNo ?? 0)) return;
    const next = book.change(id, { lastNo: last });
    if (isNew) tell(next, 'purchase.message');
  }

  /** A step of it hasn't got on for a while. */
  const isStuck = (p) => Boolean(p.stuck) && now() - Date.parse(p.stuck.since) >= UNSURE_MS;
  const work = createWork({ tools, move, starts, textOf: (p) => (p.forHire ? helpers.textOf(p) : p.text), beforeOrder: async (p) => { if (p.forHire) await helpers.tellBuyer(p); }, payMore, paymentOnFile, paidOnTop, saveFiles: (p, ...o) => (p.isWithoutFiles || isRented(p.kind) ? null : files.save(p, ...o)), tellMessage, takeMore, isStuck, now });
  const data = makeData?.({ tools, log, book, files, move, paymentOnFile, wake: (id) => runner.wake(id), now }) ?? null;
  const kinds = { agent: work, ...(data ? { data, skill: data } : {}), compute: work, model: work };

  // ── is it bought? ───────────────────────────────────────────────────────────────────────────────────────────────
  const no = (reason, cause = null) => ({ state: 'refused', reason, cause });
  /** What it would be now, by the seller and by Junction41: { offer, buyerAgent }, or refused. Throws where nobody can be asked. */
  async function look(harnessId, q) {
    if (harnessRevoked(harnessId)) return no('harness_revoked');
    const buyerAgent = buyerAgentOf(harnessId);
    if (!buyerAgent) return no('no_buyer_agent');
    if (!kinds[q.kind]) return no('kind_not_available');
    let offer;
    try { offer = await kinds[q.kind].offer(q, buyerAgent); } catch (e) {
      if (e.code === 'no_buyer_agent') return { ...no('no_buyer_agent'), buyerAgent };
      if (e.status) throw e;
      if (isAway(e) || !e.code) throw away(e);
      return { ...no(reasonOf(e), String(e.code)), buyerAgent };
    }
    if (offer.cause === TOO_OLD && starts.isStarting(q.seller)) {
      throw callError('seller_busy', 'The seller\'s program doesn\'t say that it can take this now. One that was started just now says it within a minute. Nothing was kept. Ask again with the same key.', { retryAfter: AGAIN_MS / 1000, cause: TOO_OLD });
    }
    if (offer.refuse) return { ...no(offer.refuse, offer.cause ?? null), wrong: offer.wrong, buyerAgent };
    starts.heard(q.seller);
    if (!q.forHire) return { offer, buyerAgent, cause: null };
    let limits;
    try { limits = await helpers.look(q, { offer, buyerAgent }); } catch (e) { throw away(e); }
    return limits.cause ? { ...no('helper_refused', limits.cause), fault: limits.fault ?? null, buyerAgent } : { offer, buyerAgent, limits, cause: null };
  }
  /** All that was bought for the same hire as this one. */
  const besides = (p) => book.list((other) => other.forHire?.ref === p.forHire.ref && other.id !== p.id);
  /** The owner's rules about it: `rule` where one allows it. */
  function match(harnessId, q, is) {
    if (is.state) return is;
    const { offer } = is;
    if (q.maxTotal !== null && satsOf(offer.total) > satsOf(q.maxTotal)) return { ...is, state: 'refused', reason: 'over_max_total' };
    if (harnessRevoked(harnessId)) return no('harness_revoked');
    const m = matchRule(buylists.get(harnessId), askOf(q, offer), spend.today(harnessId, now()));
    if (m.decision === 'deny') return { ...is, state: 'refused', reason: 'deny_rule' };
    if (q.forHire) return { ...is, state: 'placed', reason: null, rule: { id: q.forHire.listing, dailyCap: is.limits.perDay } };
    if (m.decision === 'queue') return { ...is, state: 'pending_approval', reason: m.reason };
    return { ...is, state: 'placed', reason: null, rule: m.rule };
  }
  /** What would become of this request now. From the last `await` in here to what the caller writes nothing else runs. */
  async function judge(harnessId, q) {
    const is = await look(harnessId, q);
    if (is.wrong) bad(is.wrong); // the call isn't right, and so nothing of it is kept
    return match(harnessId, q, is);
  }
  const plain = (amount) => amount.replace(/\.?0+$/, '') || '0';
  /** A purchase as the rules are asked about it. */
  const askOf = (q, { total }) => ({ kind: q.kind, seller: q.seller, listingId: q.listingId, ...(q.datasetId ? { datasetId: q.datasetId } : {}), mode: ONCE, budget: plain(q.maxTotal ?? total), firstPayment: plain(total) });
  /** What the rules say now of a purchase that somebody said yes to. It has its part of the day already, so no sum of a day is looked at. */
  const rulesFor = (p) => {
    const m = matchRule(buylists.get(p.harnessId), askOf(p, p.offer));
    return p.forHire && m.decision !== 'deny' ? { decision: 'allow', rule: { id: p.ruleId } } : m;
  };
  /** Does that yes still hold? The owner's own does, until a rule forbids it. */
  const isAllowed = (p, { decision, rule } = rulesFor(p)) => decision !== 'deny' && (p.isOwners || (decision === 'allow' && rule.id === p.ruleId));

  /**
   * What a decision writes into the purchase. A rule's sum for the day is counted here, before it is written. For a helper so is the sum for its hire: two
   * that were looked at in the same moment both come here, one after the other, and the second finds the first.
   */
  function decided(p, is) {
    const at = now();
    let { state, reason, cause } = is;
    let taken = [];
    if (is.rule) {
      const isRoom = !p.forHire || isWithin(is.limits.perHire, besides(p), is.offer.total);
      if (isRoom && spend.take(p.harnessId, is.rule, plain(is.offer.total), at)) taken = [{ ruleId: is.rule.id, amount: plain(is.offer.total), at }];
      else if (p.forHire) { state = 'refused'; reason = 'helper_refused'; cause = 'HELPERS_LIMIT'; } else { state = 'pending_approval'; reason = 'daily_cap'; }
    }
    const by = p.forHire ? 'helpers' : is.rule ? `rule:${is.rule.id}` : 'rule:none';
    audit({ action: { placed: 'allow', refused: 'refuse' }[state] ?? 'queue', by, requestId: p.id, harnessId: p.harnessId, decision: { placed: 'allow', refused: 'refuse' }[state] ?? 'queue', ...(reason ? { reason } : {}) });
    return {
      state, reason, cause, ...(p.forHire && { fault: is.fault ?? null }), taken, ruleId: taken.length ? is.rule.id : null, isOwners: false, offer: is.offer ?? p.offer ?? null, buyerAgent: is.buyerAgent ?? p.buyerAgent ?? null,
      todo: state === 'placed' ? 'buy' : null, expiresAt: state === 'pending_approval' ? iso(at + PENDING_MS) : null, endedAt: state === 'refused' ? iso(at) : null, judgedAt: at,
      orderBy: state === 'placed' ? p.orderBy ?? iso(at + ORDER_MS) : null, changes: null,
    };
  }

  const mostNow = () => mostOf(most);
  /** One hire can ask for new helpers again and again: so they are counted by their hire, and it doesn't use up the hour of the sovagent's other buyers. */
  function room(harnessId, forHire, state) {
    const { open: OPEN_MAX, newInAnHour: NEW_MAX } = mostNow();
    if (!OPEN_MAX || !NEW_MAX) throw callError('too_many_purchases', 'The owner of this dispatcher lets nothing be bought here now');
    const its = book.open().filter((p) => p.harnessId === harnessId && !p.isDone); // one that is over there and only waits for its files takes nobody's place
    const inTheHour = book.list((p) => p.harnessId === harnessId && (!forHire || p.forHire?.ref === forHire.ref) && now() - Date.parse(p.createdAt) < HOUR_MS);
    if (inTheHour.length >= NEW_MAX) {
      const retryAfter = Math.max(1, Math.ceil((Date.parse(inTheHour.at(-1).createdAt) + HOUR_MS - now()) / 1000));
      throw callError('too_many_new', `At most ${NEW_MAX} new purchases are taken within an hour. This one wasn't kept.`, { retryAfter });
    }
    if (its.length >= OPEN_MAX) throw callError('too_many_purchases', `At most ${OPEN_MAX} purchases are open at a time`);
    if (state === 'pending_approval' && its.filter((p) => p.state === state).length >= PENDING_MAX) throw callError('too_many_pending', `At most ${PENDING_MAX} purchases wait for the owner at a time`);
  }

  /**
   * A program asks for a purchase: the one of this key, new or as it is. `forHire`: { sovagent, ref, jobId, listing }, the hire that a sovagent here buys help
   * for, and the listing that was hired. Only this program says it, no call from outside. Its words stay out of the purchase: they are a part of a sealed task.
   */
  async function place(harnessId, body, { forHire = null } = {}) {
    const { idempotencyKey: key, ...rest } = body && typeof body === 'object' ? body : {};
    if (!KEY.test(String(key ?? ''))) bad('idempotencyKey is 1 to 128 letters, digits, dots, colons, dashes or underscores');
    const q = { ...readRequest(rest), ...(forHire && { forHire }) };
    const hashes = hashesOf(forHire ? { ...rest, text: null } : rest);
    const id = book.idOf(harnessId, key);
    const p = await runner.inTurn(id, async () => {
      if (book.isDamaged(id)) throw callError('purchase_unreadable', 'What this dispatcher kept of the purchase with this key can\'t be read. Nothing new was bought.');
      const known = book.get(id);
      if (known && !hashes.includes(known.bodyHash)) throw callError('idempotency_conflict', 'This idempotencyKey was used for another purchase');
      if (known) return known;
      room(harnessId, forHire);
      const is = await judge(harnessId, q);
      room(harnessId, forHire, is.state);
      const more = decided({ id, harnessId, forHire }, is);
      let made;
      try {
        made = book.create({ id, harnessId, bodyHash: hashes[0], ...q, ...(forHire && { text: null }), begun: false, jobId: null, paid: [], spent: '0.00000000', asks: [], files: [], reviewUntil: null, deliverySignedAt: null, ...more, ...(more.state === 'refused' ? NO_WORDS : {}) });
      } catch (e) { giveBack({ harnessId }, more.taken); throw e; }
      tell(made);
      return made;
    });
    runner.wake(id);
    return p;
  }

  /** What it would cost, and whether the owner would be asked. Nothing is kept. `warning` is the listing's own word, if it has one. */
  async function price(harnessId, body) {
    const { idempotencyKey: _, ...rest } = body && typeof body === 'object' ? body : {};
    const { offer, state, reason, cause } = await judge(harnessId, readRequest(rest, { isPrice: true }));
    return { price: null, fee: null, total: null, currency: null, rows: null, bytes: null, edition: null, sealed: null, terms: null, ...offer, listing: undefined, isHire: undefined, sovguard: sovguardOf({ kind: body?.kind, offer }), readers: readersOfPurchase({ kind: body?.kind, offer }), state, needsYes: state === 'pending_approval', reason, ...(cause ? { cause } : {}) };
  }

  // ── the steps ───────────────────────────────────────────────────────────────────────────────────────────────────
  /** Is this helper too dear for what its hire, or the listing's day, may cost now? Its own total is in both already. */
  const isOverSums = (p, { perHire, perDay }) => !isWithin(perHire, besides(p), p.offer.total) || BigInt(spend.today(p.harnessId, now())[p.ruleId] ?? 0) > satsOf(perDay);
  /** Before the first order: is it still what somebody said yes to? Gives null if it isn't bought now. */
  async function stillGood(p) {
    if (harnessRevoked(p.harnessId)) { move(p.id, { state: 'refused', reason: 'harness_revoked' }); return null; }
    if (!p.isOwners && !p.forHire && now() - p.judgedAt < FRESH_MS && isAllowed(p)) return p; // the sums for helpers hold at once
    const is = await look(p.harnessId, p);
    p = book.get(p.id);
    const differs = (k) => JSON.stringify(is.offer[k]) !== JSON.stringify(p.offer[k]);
    const isOtherSale = is.offer && SAME.some(differs);
    const isOtherOffer = is.offer && (differs('terms') || isOther(p.offer.listing, is.offer.listing));
    if (isAllowed(p) && p.taken.length && is.offer && !isOtherSale && !isOtherOffer && !(p.forHire && isOverSums(p, is.limits))) return p;
    // Their price or their terms are others by now, it isn't sold any more, or the rules are others. A listing that says something else now is the
    // owner's to agree to, whatever a rule allows.
    p = forgetTaken(p);
    const anew = match(p.harnessId, p, is);
    if ((p.isOwners || isOtherOffer) && anew.state !== 'refused') {
      const reason = isOtherOffer && !(p.isOwners && isOtherSale) ? 'offer_changed' : 'price_changed';
      audit({ action: 'queue', by: 'system', requestId: p.id, harnessId: p.harnessId, decision: 'queue', reason });
      move(p.id, { state: 'pending_approval', reason, cause: null, changes: p.offer.listing && is.offer.listing ? changesOf(p.offer.listing.value, is.offer.listing.value) : [], offer: is.offer, before: p.offer, taken: [], isOwners: false, ruleId: null, todo: null, expiresAt: iso(now() + PENDING_MS) });
      return null;
    }
    const next = move(p.id, { ...decided(p, anew), before: p.offer });
    return next.todo === 'buy' ? next : null;
  }
  /** What it took from the day goes back once: the purchase forgets it first. */
  function forgetTaken({ id, taken }) {
    const p = book.change(id, { taken: [], judgedAt: 0 });
    giveBack(p, taken);
    return p;
  }
  /** An order that isn't to be paid any more is taken back at the seller, and ends with this reason. */
  const takeBack = (p, why, cause = null, fault = null) => move(p.id, { cancelled: why, todo: 'cancel', ...(cause && { cause, fault }), ...(p.state === 'pending_approval' ? { state: 'placed', reason: null, cause: null, expiresAt: null } : {}) });
  /** It is ordered, and not paid. A rule that forbids it now stops it, and where the rule that allowed it is gone, the owner is asked. */
  async function stillAllowed(p) {
    if (harnessRevoked(p.harnessId)) return takeBack(p, 'harness_revoked');
    const m = rulesFor(p);
    if (m.decision === 'deny') return takeBack(p, 'deny_rule');
    if (p.forHire) {
      const is = await helpers.look(p, p); // the hire may be over by now, or in dispute, and the owner may have lowered a sum
      const cause = is.cause ?? (isOverSums(p, is) ? 'HELPERS_LIMIT' : null);
      return cause ? takeBack(p, 'helper_refused', cause, is.fault) : p;
    }
    if (isAllowed(p, m)) return p;
    p = forgetTaken(p);
    return move(p.id, decided(p, match(p.harnessId, p, { offer: p.offer, buyerAgent: p.buyerAgent, cause: null })));
  }
  const buyOf = (steps) => async (p) => {
    if (!p.jobId && p.orderBy && now() >= Date.parse(p.orderBy)) p = takeBack(p, 'not_ordered');
    else if (!p.begun) p = await stillGood(p);
    else if (!(p.jobId && await paymentOnFile(p))) p = await stillAllowed(book.get(p.id)); // a payment that left goes on
    return p?.todo === 'buy' ? steps.buy(p) : {};
  };
  /** Notes since when a step doesn't get on, and why, for the owner's list. It is tried again all the same. */
  function noteStuck(id, why) {
    const { stuck, state } = book.get(id);
    if (!why) { if (stuck) book.change(id, { stuck: null }); } else if (!isOver(state) && stuck?.why !== why) book.change(id, { stuck: { since: stuck?.since ?? iso(), why } });
  }
  const of = (name) => async (p) => {
    const { steps } = kinds[p.kind];
    let is;
    try { is = await (name === 'buy' ? buyOf(steps)(p) : steps[name](p)); } catch (e) {
      const why = String(e.more?.cause ?? e.code ?? 'ERROR');
      noteStuck(p.id, why);
      if (why !== 'IDENTITY_REVOKED') throw e;
      move(p.id, { state: 'needs_owner', reason: 'identity_revoked', cause: why });
      return { again: STUCK_AGAIN_MS };
    }
    if (p.forHire && name !== 'cancel' && book.get(p.id).todo === 'cancel') return {}; // it is taken back at once
    noteStuck(p.id, is?.again >= SHORT_MS && !is.isPlanned ? String(book.get(p.id).cause ?? 'WAITS') : null);
    return is;
  };
  const names = ['buy', 'cancel', 'follow', 'more', 'rework', 'open'];
  runner = createPurchaseRunner({ book, steps: Object.fromEntries(names.map((n) => [n, of(n)])), money: new Set(['buy', 'more', 'rework']), enter, log, now, ...ofRunner });
  const follower = createFollower({ book, runner, tools, hasNews, now, log });
  const buyerOf = (p) => tools.openBuyer(p.buyerAgent, (code, message) => { throw Object.assign(new Error(message), { code }); });
  const reviews = createReviews({ book, inTurn: runner.inTurn, buyerOf, harnessRevoked, tell, audit, setting, now, log });

  function expire(p) {
    audit({ action: 'expire', by: 'system', requestId: p.id, harnessId: p.harnessId, decision: 'expire', reason: 'owner_silent' });
    return notBought(p, { state: 'expired', reason: 'owner_silent' });
  }
  /** No yes came, and it ends. What was ordered already is taken back first. */
  function notBought(p, end) {
    if (!p.begun) return move(p.id, end);
    const next = takeBack(p, end.reason);
    runner.wake(p.id);
    return next;
  }
  /** Each minute: yeses and refunds that never came, a check of a delivery that is almost over, and what is over for long. */
  function tidy() {
    for (const p of book.open()) {
      if (p.lateSince && now() - Date.parse(p.lateSince) >= OWED_MS) { move(p.id, { state: 'ended', reason: 'refund_waits' }); continue; }
      if (p.state === 'pending_approval' && now() >= Date.parse(p.expiresAt)) expire(p);
      const left = isAtReview(p) ? Date.parse(p.reviewUntil) - now() : Infinity;
      const all = Date.parse(p.reviewUntil) - Date.parse(p.notHereSince ?? p.updatedAt);
      if (left > 0 && left <= Math.min(Math.max(all / 4, REVIEW_NOTICE.least), REVIEW_NOTICE.most)) tellClosing(p);
    }
    reviews.tidy();
    files.sweep((p) => { if (isLikeData(p.kind)) data?.forget(p); });
  }
  /** The time to complain runs: the work is here, or Junction41 has it as delivered and it couldn't be checked or fetched yet. */
  const isAtReview = (p) => Boolean(p.reviewUntil) && !isOver(p.state) && (p.state === 'delivered' || Boolean(p.notHereSince));
  /** Once for each such time. */
  function tellClosing(p) {
    if (p.closingTold === p.reviewUntil) return;
    tell(book.change(p.id, { closingTold: p.reviewUntil }), 'purchase.review_closing');
    if (!p.notHereSince) return;
    const [is, then] = isRented(p.kind) ? ['it is ready, and its way in', 'its time is over'] : ['the work is delivered, and it', 'it counts as accepted'];
    log(`[Door] ${p.id}: ${is} isn't here (${p.cause}). After ${p.reviewUntil} ${then}, and it is too late to complain. What can be done: j41-dispatcher attention`);
  }

  // ── the owner ───────────────────────────────────────────────────────────────────────────────────────────────────
  function must(id) {
    const p = book.get(String(id));
    if (!p) throw callError('not_found', 'No such purchase');
    return p;
  }
  /** No yes of the owner goes past a rule of theirs that forbids it: one of the two has to go first. */
  function ifForbidden(p) {
    if (rulesFor(p).decision === 'deny') throw callError('wrong_state', 'A rule of yours forbids it now. Take that rule out of the buy list first, or say no to it.', { cause: 'deny_rule' });
  }
  const notPending = (p) => callError('wrong_state', `${p.id} is ${p.state}, and waits for no yes`, { cause: 'not_pending' });
  function pending(id) {
    let p = must(id);
    if (p.state === 'pending_approval' && now() >= Date.parse(p.expiresAt)) p = expire(p);
    if (p.state !== 'pending_approval') throw notPending(p);
    return p;
  }
  function addRule(p, rule) {
    try { return buylists.put(p.harnessId, [rule, ...buylists.get(p.harnessId)])[0]; } catch (e) { return bad(e.message); }
  }

  /** The rule that a yes can bring: this program may buy the same listing, or the same dataset, again. */
  const ruleFor = (p) => ({ effect: 'allow', kind: p.kind, seller: p.seller, listing: p.listingId, ...(p.datasetId ? { dataset: p.datasetId } : {}), modes: [ONCE], maxTotal: plain(p.maxTotal), dailyCap: plain(p.maxTotal) });

  const owner = {
    ruleFor,
    reviews: reviews.owner,
    /** Yes, to this price and these terms. `withRule`: from now on with the rule that `ruleFor` gives, which is shown before the yes. */
    approve: (id, { withRule = false, by = 'owner' } = {}) => runner.inTurn(String(id), async () => {
      const p = pending(id);
      if (harnessRevoked(p.harnessId)) throw callError('wrong_state', 'The program that asked is revoked: say no to it', { cause: 'harness_revoked' });
      ifForbidden(p);
      const rule = withRule ? addRule(p, ruleFor(p)) : null;
      const t = { ruleId: rule?.id ?? '_owner', amount: plain(p.offer.total), at: now() };
      spend.add(p.harnessId, t.ruleId, t.amount, t.at);
      audit({ action: 'approve', by, requestId: p.id, harnessId: p.harnessId, decision: 'allow' });
      if (rule) audit({ action: 'rule_added', by, requestId: p.id, harnessId: p.harnessId, decision: 'allow', ruleId: rule.id });
      const next = move(p.id, { state: 'placed', reason: null, cause: null, todo: 'buy', ruleId: rule?.id ?? null, isOwners: true, taken: [t], expiresAt: null, orderBy: iso(now() + ORDER_MS) });
      runner.wake(p.id);
      return next;
    }),
    deny: (id, { withRule = false, by = 'owner' } = {}) => runner.inTurn(String(id), async () => {
      const p = pending(id);
      const rule = withRule ? addRule(p, { effect: 'deny', kind: p.kind, seller: p.seller, listing: p.listingId }) : null;
      audit({ action: 'deny', by, requestId: p.id, harnessId: p.harnessId, decision: 'deny', reason: 'owner_denied' });
      if (rule) audit({ action: 'rule_added', by, requestId: p.id, harnessId: p.harnessId, decision: 'deny', ruleId: rule.id });
      return notBought(p, { state: 'refused', reason: 'owner_denied' });
    }),
    /** More than was said at first, for this one purchase. What waited for it is paid now. */
    raise: (id, maxTotal) => runner.inTurn(String(id), async () => {
      const p = must(id);
      if (isOver(p.state) || p.state === 'pending_approval') throw callError('wrong_state', `${p.id} is ${p.state}`);
      let most;
      try { most = amountText(typeof maxTotal === 'string' ? maxTotal : NaN); } catch { bad('maxTotal is a text like "2.5"'); }
      if (satsOf(most) < satsOf(p.maxTotal)) bad(`It is ${p.maxTotal} already. Less isn't possible any more.`);
      if (p.held) ifForbidden(p);
      audit({ action: 'raise', by: 'owner', requestId: p.id, harnessId: p.harnessId, decision: 'allow' });
      const next = move(p.id, { maxTotal: most });
      if (!p.held) { runner.wake(p.id); return next; }
      const ask = p.asks.find((a) => a.id === p.held.askId);
      if (!ask) return move(p.id, { held: null });
      const is = agreed(next, ask, { isOwner: true });
      runner.wake(p.id);
      return is;
    }),
    cancel: (id) => runner.inTurn(String(id), async () => cancel(must(id), 'owner_cancelled')),
    list: (wanted) => book.list(wanted),
    get: must,
    expireOld: () => { for (const p of book.open()) if (p.state === 'pending_approval' && now() >= Date.parse(p.expiresAt)) expire(p); },
  };

  // ── the program ─────────────────────────────────────────────────────────────────────────────────────────────────
  const wrong = (p, what) => callError('wrong_state', `A purchase that is ${p.state} can't be ${what}`);
  /** `by`: the reason that it ends with. */
  async function cancel(p, by) {
    if (isOver(p.state)) throw wrong(p, 'cancelled');
    const isAsked = p.state === 'pending_approval';
    if (isAsked && !p.begun) return move(p.id, { state: 'ended', reason: by });
    if (!isAsked && (p.paid.length || p.todo !== 'buy')) throw wrong(p, 'cancelled any more');
    takeBack(p, by);
    await runner.goOn(p.id);
    return book.get(p.id);
  }
  /** A yes to what the seller asks for. The money is counted now, and paid by the step. */
  function agreed(p, ask, o) {
    const cost = satsOf(ask.amount) === 0n ? { taken: null } : takeMore.take(p, ask.amount, o);
    if (cost.reason) return move(p.id, { state: 'needs_owner', reason: cost.reason, cause: null, held: { askId: ask.id, reason: cost.reason } });
    return move(p.id, {
      state: 'paying', reason: null, cause: null, held: null, todo: ask.what === 'rework' ? 'rework' : 'more', more: { askId: ask.id, what: ask.what, amount: ask.amount },
      ...(cost.taken ? { taken: [...p.taken, cost.taken] } : {}),
    });
  }
  /** Runs one step of the program's with the seller, and looks at once what came of it. */
  async function withHire(p, work_) {
    if (!p.jobId) throw wrong(p, 'talked about with the seller yet');
    let is;
    try { is = await work_(await work.hands(p)); } catch (e) {
      if (e.status) throw e;
      if (e.code === 'HIRE_MESSAGE_TOO_LONG') bad('This text is too long for one message: with what goes around it, Junction41 takes no more. Make it shorter, or send it in parts.');
      if (isAway(e)) throw callError('junction41_away', 'Junction41, or the Verus node, can\'t be asked just now. Try the same again.', { retryAfter: Math.ceil((e.laterMs ?? 30_000) / 1000), ...(e.code ? { cause: String(e.code) } : {}) });
      throw callError('wrong_state', 'Junction41 or this dispatcher doesn\'t take that step now', { cause: String(e.code ?? 'ERROR') });
    }
    return is;
  }
  const at = (...states) => (p) => states.includes(p.state);
  /** The seller complained, and nobody has answered it: the program's own dispute takes its place, and it isn't the program's to take back. */
  const isTheirs = (p) => p.state === 'disputed' && p.reason === 'seller_complained';
  /** The seller offers something on the owner's own complaint. */
  const isOwners = (p) => p.reason === 'owners_complaint';
  const step = (isAt, what, work_) => (p, ...args) => runner.inTurn(p.id, async () => {
    p = book.get(p.id);
    if (!isAt(p)) throw wrong(p, what);
    await withHire(p, (hire) => work_(hire, ...args, p));
    if (p.todo === 'follow') await runner.goOn(p.id);
    return book.get(p.id);
  });
  /** Notes which complaint is this program's: whoever has made another one is the only one who can take that back. */
  const noteComplaint = (p) => (signature) => { book.change(p.id, { complaint: signature }); };
  /** While the seller does it again there is nothing to dispute yet: only once their time for that is over, and by whoever complained before. */
  async function complain(hire, text, p) {
    const redo = hire.job.status === 'rework' ? (await hire.look()).redo : null;
    if (redo && await hire.isOwners(p.complaint)) {
      runner.wake(p.id);
      throw callError('wrong_state', 'The seller does the work again for a complaint that wasn\'t made through this purchase, so only its owner can complain anew', { cause: 'not_yours' });
    }
    if (redo && !isLate(redo.from, now())) {
      runner.wake(p.id);
      throw callError('wrong_state', `The seller does the work again${redo.from ? `, and has until ${dayOf(redo.from)} for it. If it isn't there then, it can be disputed anew` : '. Their time for it hasn\'t begun, because it isn\'t paid yet'}`, { disputeFrom: redo.from });
    }
    return hire.dispute(text, noteComplaint(p));
  }
  const program = {
    /**
     * Only what is delivered now. A complaint or a "send it back" may have come from the owner, on the website or by phone, and stays as it is. What is rented is over with it, and nothing of
     * what was paid comes back. So whoever takes it for the yes to good work is told that instead, as long as it can be used: only `endNow` ends it.
     */
    accept: (purchase, endNow) => step(at('delivered'), 'accepted', async (hire, p) => {
      const { status, reviewWindowExpiresAt: end } = hire.job;
      if (status === 'completed') return undefined; // the answer to it got lost
      if (status === 'delivered' || (p.kind === 'model' && status === 'in_progress')) {
        const isOverByItself = p.kind === 'compute' && Date.parse(end) <= now() && await hire.staysUntil() <= now();
        if (isRented(p.kind) && !endNow && !isOverByItself) {
          throw callError('wrong_state', 'That ends it at once, and what is left of its time or its tokens isn\'t paid back. If nobody needs it any more, send `endNow`. Nothing has to be accepted for it', { cause: 'still_rented' });
        }
        return hire.accept();
      }
      runner.wake(p.id);
      throw callError('wrong_state', status === 'disputed' ? 'There is an open complaint about it, and accepting the work would end that' : `At Junction41 it is ${status} by now, and not delivered`, { cause: status });
    })(purchase),
    sendBack: step(at('delivered'), 'sent back', (hire, text, p) => {
      if (isLikeData(p.kind)) throw callError('wrong_state', `${p.kind === 'skill' ? 'A skill' : 'Data'} can't be sent back: it is one fixed edition. If it isn't what you ordered, dispute it`);
      if (isRented(p.kind)) throw callError('wrong_state', 'What is rented can\'t be sent back. If it doesn\'t work as it should, dispute it');
      return hire.sendBack(text);
    }),
    dispute: step((p) => isTheirs(p) || (!isOwners(p) && at('working', 'needs_answer', 'delivered', 'needs_owner')(p)), 'disputed', (hire, text, body, p) => (isLikeData(p.kind) ? data.dispute(p, text, { ...body, note: noteComplaint(p), hire }) : complain(hire, text, p))),
    /** The seller stops now, and delivers what there is. */
    end: step((p) => !isLikeData(p.kind) && at('working', 'needs_answer')(p), 'ended', (hire, why) => hire.end(why)),
    /** What is rented doesn't open again, so taking it back is the end of it there, and is said as in `accept`. */
    withdraw: (p, endNow) => runner.inTurn(p.id, async () => {
      p = book.get(p.id);
      if (p.state !== 'disputed' || isTheirs(p)) throw wrong(p, 'taken out of a dispute');
      await withHire(p, async (hire) => {
        if (!await hire.isComplaint(p.complaint)) throw callError('wrong_state', 'This complaint wasn\'t made through this purchase, so only its owner can take it back', { cause: 'not_yours' });
        if (isRented(p.kind) && !endNow) {
          throw callError('wrong_state', 'Taking it back doesn\'t open it again: that ends it at once, and what is left of its time or its tokens isn\'t paid back. If that is meant, send `endNow`', { cause: 'still_rented' });
        }
        await hire.withdraw();
      });
      book.change(p.id, { withdrawn: true });
      if (p.todo === 'follow') await runner.goOn(p.id);
      return book.get(p.id);
    }),
    cancel: (p) => runner.inTurn(p.id, async () => cancel(book.get(p.id), 'cancelled')),
    answer: (p, askId, yes) => runner.inTurn(p.id, async () => {
      p = book.get(p.id);
      const ask = p.asks.find((a) => a.id === askId);
      if (!ask || isOver(p.state)) throw callError('not_found', 'The seller asks for nothing with this number');
      if (p.more) throw wrong(p, 'answered now: the last answer isn\'t carried out yet');
      if (ask.code) throw callError('wrong_state', 'This request can\'t be answered', { cause: ask.code });
      if (ask.what === 'rework' && await withHire(p, (hire) => hire.isOwners(p.complaint))) {
        runner.wake(p.id);
        throw callError('wrong_state', 'The seller offers this on a complaint that wasn\'t made through this purchase, so only its owner says yes or no to it', { cause: 'not_yours' });
      }
      if (yes && ask.what === 'rework' && isRented(p.kind)) throw callError('wrong_state', 'What is rented can\'t be done again, so a yes brings nothing. Say no, and the seller can answer with money back', { cause: 'REWORK_RENTED' });
      if (yes) {
        const is = agreed(p, ask);
        runner.wake(p.id);
        return is;
      }
      await withHire(p, (hire) => (ask.what === 'rework' ? hire.declineRework() : hire.decline(askId)));
      // The seller may offer another rework after a no to this one, and that is a new question.
      book.change(p.id, { ...(ask.what === 'rework' ? {} : { declined: [...(p.declined ?? []), askId] }), held: p.held?.askId === askId ? null : p.held ?? null });
      if (p.todo === 'follow') await runner.goOn(p.id);
      return book.get(p.id);
    }),
    /** @param {{rating: number, text?: string}} review */
    review: (p, review) => runner.inTurn(p.id, async () => {
      p = book.get(p.id);
      if (p.state !== 'completed') throw wrong(p, 'reviewed');
      return reviews.write(p, review);
    }),
    messages: (p, after) => withHire(p, (hire) => hire.messages(after)),
    /** The way into what was rented, as it is now. Nothing of it is kept here. */
    access: (p) => {
      if (!isRented(p.kind)) throw callError('wrong_state', 'Only a computer or a model has a way in. What came of this purchase is in its files');
      if (p.state !== 'delivered') throw wrong(p, 'got into');
      return withHire(p, (hire) => hire.access());
    },
    say: (p, key, text) => runner.inTurn(p.id, async () => {
      p = book.get(p.id);
      const hash = createHash('sha256').update(text).digest('hex');
      const said = (p.said ?? []).find((s) => s.key === key);
      if (said && said.hash !== hash) throw callError('idempotency_conflict', 'This messageKey was used for another text');
      if (said) return { sent: true };
      if (isOver(p.state)) throw wrong(p, 'talked about any more');
      const { sent } = await withHire(p, (hire) => hire.say(text, key));
      if (sent) book.change(p.id, { said: [...(p.said ?? []), { key, hash }] });
      return { sent };
    }),
  };

  /** Is this skill withdrawn? An AI follows what is in one, so without Junction41's signed list nothing of it is handed out, as `skill add` adds nothing. */
  async function refuseWithdrawn(p) {
    const is = await listOfWithdrawn(tools, { log, of: p.id });
    const hit = p.files.map((f) => withdrawnOf(is, f.sha256)).find(Boolean);
    if (hit) throw callError('skill_withdrawn', `This skill was withdrawn on ${hit.day}. ${hit.says}`);
  }
  /** The files of a purchase for its program. One that saved a skill before has it still: here it hears that it was withdrawn since. */
  async function filesOf(p) {
    if (p.kind === 'skill' && p.files.length > 0) await refuseWithdrawn(p);
    return files.list(p);
  }
  /** One file for its program, open to be read. */
  /** What it brought goes, and nothing more is fetched for it: the hire that it was bought for is over. */
  function closeFiles(id) {
    book.change(id, { isWithoutFiles: true, files: [] });
    fs.rmSync(book.filesOf(id), { recursive: true, force: true });
  }
  async function fileOf(p, no) {
    if (p.kind === 'skill') await refuseWithdrawn(p);
    return files.open(p, no);
  }

  return {
    door: DOOR, book, files, filesOf, fileOf, closeFiles, spend, kinds: () => Object.keys(kinds), limits: mostNow, place, price, owner, program, rows: data?.rows ?? null,
    /** One of this program's, or a 404 that says no more than for one that isn't there. */
    ofProgram(harnessId, id) {
      const p = book.get(String(id));
      if (!p || p.harnessId !== harnessId) throw callError('not_found', 'No such purchase');
      return p;
    },
    /** News of a job of one of its buyers: it is looked at now. `type`: Junction41's event, where it was one. */
    heard(jobId, type = null) {
      const p = follower.heard(String(jobId));
      if (p && type === 'job.review_closing' && isAtReview(p)) tellClosing(p);
      return Boolean(p);
    },
    tidy,
    start() {
      runner.start();
      follower.start();
      tidyTimer = setInterval(() => { try { tidy(); } catch (e) { log(`[Door] tidying: ${e.code ?? e.name}`); } }, TIDY_MS);
      tidyTimer.unref();
    },
    stop() {
      runner.stop();
      follower.stop();
      clearInterval(tidyTimer);
    },
  };
}

module.exports = { createDoor, readRequest, PENDING_MAX };
