'use strict';
/**
 * One sovagent's sealed hires, as the seller: from the order to the end. The poll, the webhooks and a person's commands all end in
 * `look(job)`, which does what is due for that hire now, one piece of work at a time for each. The messages come through the loop
 * (loop.js) with `handlers`.
 *
 * Nothing of an order gets further until each check before it has passed: the line against what this sovagent publishes
 * (order-check.js), whether it was here before (orders-book.js), the buyer's signature at both sources, the rules of whoever runs the
 * sovagent; then it is opened and SovGuard looks at it. What is taken is on the disk before Junction41 hears of it.
 *
 * What comes then hangs on what was hired, a sovagent's work, a computer, a model or data (kinds.js), and `ways` says it: the one place that tells them apart.
 *
 * Junction41 says how far a job is: paid, delivered, sent back. It can't be proven wrong in all of it, but whatever the buyer signs
 * is only believed with their signature: that the work was sent back, that a rework was agreed to, that more is offered.
 */
const { createHash } = require('node:crypto');
const { parseAccept, parseHireLine } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { readReworkYesV1 } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { jobPaymentReady } = require('../job-payment');
const { watchUnpaid } = require('../payment-signal');
const { createAsks } = require('./asks');
const { checkAward } = require('./award-check');
const { answerIn } = require('./buyer-read');
const { createDesk } = require('./desk');
const { HireError, codeOf, isNodeAway, sentenceOf } = require('./errors');
const { createInbox } = require('./inbox');
const { partsOf, waitOf } = require('./junction41');
const { kindOf } = require('./kinds');
const { HELD, heldError, heldSentence } = require('./look-at');
const { checkOrder, checkView, orderOf } = require('./order-check');
const { createSteps, OVER } = require('./steps');
const { endWork } = require('./worker-end');

const FIRST_WAIT_MS = 60_000;
const LONGEST_WAIT_MS = 30 * 60_000;
const ASK_AGAIN_MS = 5 * 60_000;
/**
 * The buyer's words for a request came, and the request itself isn't there yet: how long until the next look for it. The first is after two seconds, and each next
 * one waits as long as the words have been here. The oldest of the last five minutes counts, so that many words make no more looks. A clock that was set back makes none.
 */
const ASK_SOON_MS = 2000;
const waitForAsk = (ages) => { const young = ages.filter((ms) => ms >= 0 && ms < ASK_AGAIN_MS); return young.length ? Math.max(ASK_SOON_MS, ...young) : ASK_AGAIN_MS; };
const PAY_AGAIN_MS = 30_000;
const HOUR_MS = 3600 * 1000;
const DAY_MS = 24 * HOUR_MS;
/** What was signed is so for ever: an order that is refused for one of these can never be taken. */
const NEVER = new Set(['HIRE_ORDER_PRICE', 'HIRE_ORDER_PAYMENT', 'HIRE_ORDER_FEE', 'HIRE_ORDER_DATA', 'HIRE_ORDER_OLD', 'HIRE_ORDER_DEADLINE', 'HIRE_ORDER_ASK', 'HIRE_ORDER_FORM', 'HIRE_ORDER_REFUSED', 'HIRE_SIGNATURE_WRONG']);
/** Nor for these, unless what it was held against comes from somebody who is some blocks behind, or was changed by hand just now. So they have to stand for an hour first. */
const NEVER_IF_IT_STANDS = new Set(['HIRE_ORDER_LISTING', 'HIRE_ORDER_TERMS', 'HIRE_ORDER_PAYTO', 'HIRE_ORDER_SOVGUARD', 'SOVGUARD_OTHER_SIDE', 'HIRE_BOUNTY_DIFFERS']);
const STANDS_MS = 3600 * 1000;
/** So many workers may end without the work of a round. What stopped three of them stops the next one too. */
const TRIES = 3;
/** To the buyer, when nobody works on it any more. */
const GIVEN_UP = (why) => `I tried this work three times and couldn't bring it: ${why}. Nothing more comes by itself. Whoever runs me was told, and can send your money back or have it tried again. `
  + 'If you hear nothing, open a dispute.';
/** To the buyer, who asked for one. */
const NO_JAILBOX = 'This hire is sealed, so it has no JailBox: what goes through a JailBox passes Junction41 readable. Send me the files in this chat instead.';
/** The price in a buyer's signed yes to a rework. The yes of before names none: null. One that can't be read is no price, and fits none. */
function yesIn(text) {
  if (text.startsWith('J41-REWORK-ACCEPT|')) return null;
  try { return readReworkYesV1(text).amount; } catch { return 'none'; }
}
/** Nothing more is to be done here for a hire in these. */
const IS_DONE = new Set(['over', 'elsewhere', 'not_taken', 'declined']);
/** The worker's part is over in these too, until the buyer sends the work back. */
const AT_WORK = new Set(['in_progress', 'accepted', 'rework']);
/** For the worker: messages that are its business. The others are for the program or a person. What a dispute is about tells it what to do better in a rework. */
const FOR_WORKER = new Set(['chat', 'file', 'end_reason', 'rejection_reason', 'dispute_reason']);

/**
 * @param {object} o
 * @param {object} o.sealed - createSealedHires of this sovagent
 * @param {object} o.book - orders-book.js
 * @param {object} o.bounties - bounty-notes.js: which ones this sovagent applied for
 * @param {object} o.announcer - announce.js
 * @param {object} o.published - published.js
 * @param {() => object} o.client
 * @param {() => boolean} [o.refusesOurs] - no hire with a buyer who has Junction41's SovGuard read what this sovagent sends
 * @param {(text: string) => Promise<string>} o.sign
 * @param {(facts: object) => Promise<object>} o.attest - signs that what a worker had is deleted (sign-broker.js)
 * @param {(o: {by: string, text: string, signature: string}) => Promise<boolean|null>} o.checkSigned
 * @param {(job: object) => Promise<{ok: boolean, code?: string, message?: string, laterMs?: number}>} o.checkBuyer - the buyer's signature under
 *   the line, at both sources (hire-signature.js)
 * @param {(job: object, line: object, kind: string) => Promise<{code: string, message: string}|null>} o.rules - today's rules for a hire of this kind
 * @param {Record<string, (tools: object) => {begin: Function, goOn: Function, over: Function, came?: Function, no?: Function, whyNever?: Function}>} [o.ways] - of each kind but work, what is done with
 *   its hires once an order is open, on the disk, and every check before that has passed. Each gets (hire, job):
 *     begin   it isn't answered yet: looked at each time, so what is under way already stays so
 *     goOn    Junction41 has the answer. What it throws is tried again
 *     over    nothing more comes in it
 *     came    (hire, message): a message of the buyer's
 *     no      (code, job): null, or a call that says no to this job, whose order can never be taken, and gives { reason }. Else Junction41 gets the word 'other'
 *   `tools`: `answer(hire)` sends the yes to the order, for a kind that needs nothing with it, and `noteTaken(hire)` is for one whose yes goes another way: called before it goes;
 *   `say(hire, text)`; `kick(jobId)`; `again(jobId, ms)`: it is looked at again then; `stage(jobId, stage)` for the lists.
 *   For one that is delivered, sent back and paid more for, as work is: `due(hire, job)` gives the round that is due, or null; `take(hire, id, step)` is a step of the hire
 *   (steps.js); `settle(hire, job, isAsked, hear)` answers requests for more, calls `hear(news)` for each that came of it, and gives what the owner has to see of a payment
 * @param {(job: object, hire: {buyer: string, price: string, orderedAt: number} | {buyer: string, part: object}) => Promise<{ok: boolean, code?: string, message?: string, isQuiet?: boolean, part?: object}>} o.checkPayment -
 *   before the work begins: is the hire paid, by the Verus node? With `part`: is that, which came on top of it? (work-payment-check.js)
 * @param {() => boolean} o.hasRoom - may one more worker start now?
 * @param {(hire: object, o: object) => 'yes'|'later'|'no'} o.mayExtend
 * @param {(hire: object, sealed: object) => Promise<{message: Function, step: Function, stop: Function}>} o.startWork - see desk.js
 * @param {(o: {jobId: string, code: string, job: object}) => string|void} [o.onFailed] - the hire was given up. What it answers stands in the log: who gives the money back, where that isn't this seller
 * @param {(jobId: string) => boolean} [o.goesOnAfterFailing] - a person wants it to be tried again
 * @param {(o: {jobId: string, who: string, amount: string, line: string, offer?: string}) => void} [o.notePayer] - `offer`: the bytes of the one that was ordered. Throws where this job was another's before
 * @param {object|null} [o.helpers] - those that this sovagent hires for its hires (src/helpers/host.js, `of`)
 * @param {() => boolean} [o.takesOrders] - false: hires that are here go on, and no new one is taken
 */
function createSeller({
  sealed, book, bounties, announcer, published, client, sign, attest, checkSigned, checkBuyer, rules, checkPayment = async () => ({ ok: true }), hasRoom, mayExtend, startWork, notePayer = () => {}, refusesOurs = () => false, helpers = null,
  takesOrders = () => true, onFailed = () => {}, goesOnAfterFailing = () => false, ways: others = {}, emit = () => {}, log = (line) => console.log(line), now = Date.now,
}) {
  const { me } = sealed;
  const states = new Map(); // ref -> what this run knows of the hire
  /** When its session ends, in ms. Infinity: not known, or Junction41 closes it no more. In a rework after a dispute the end is long past, and doesn't count. */
  const endOf = (hire) => {
    const { status, session } = states.get(`${hire.ref} ${hire.jobId}`)?.job ?? {};
    const at = Date.parse(session?.endsAt);
    return Number.isNaN(at) || status === 'rework' ? Infinity : at;
  };
  const steps = createSteps({ client, sign, book, now, endOf });
  const asks = createAsks({ client, sign, checkSigned, mayExtend, now, whyNever: (hire, ask) => theirs[hire.kind]?.whyNever?.(hire, ask) });
  let isStopping = false;

  const stateOf = (job) => {
    const key = `${job.jobHash} ${job.id}`; // Junction41 may give one line two numbers: only one of them counts
    if (!states.has(key)) states.set(key, { ref: job.jobHash, jobId: job.id, code: null, until: 0, since: null, wait: 0, laters: 0, said: null, mark: null, viewAt: 0, missedAt: -Infinity, ends: null, endsAt: null, toldEnd: null, stage: null, asks: [], unseen: [], part: null, toldAsks: new Set(), askAt: 0, payAt: 0, job: null, line: null, running: null, isAgain: false });
    const s = states.get(key);
    s.job = { ...s.job, ...job };
    return s;
  };
  const say = (s, text) => log(`[HIRE] ${s.jobId} for ${me.id}, sealed: ${text}`);
  /** Says a thing once, until it is another one. */
  const tell = (s, code, text) => { if (s.told !== code) { s.told = code; say(s, text); } };

  function later(s, e) {
    const code = codeOf(e);
    const isForNode = isNodeAway(e);
    const wait = waitOf(e) ?? (isForNode ? FIRST_WAIT_MS : Math.min(s.wait ? s.wait * 2 : FIRST_WAIT_MS, LONGEST_WAIT_MS));
    const { part = null } = e;
    const isNew = s.code !== code || s.part?.id !== part?.id;
    Object.assign(s, { code, sentence: sentenceOf(e), isForNode, part, wait, until: now() + wait, since: isNew ? now() : s.since, laters: s.laters + 1 });
    if (code === 'HIRE_KEYS_LOST_HERE') s.stage = 'lost';
    // The buyer's own message often comes a moment after Junction41's. So that it isn't here is said at the next look, and not at the first.
    if (code === 'HIRE_REJECTION_UNPROVEN' && now() - s.since < wait) return;
    tell(s, part ? `${code} ${part.id}` : code, `${code}: ${sentenceOf(e)}`);
    if (isNew || (!part && !isForNode)) emit('job.held', { jobId: s.jobId, agentId: me.id, code, reason: s.sentence, sealed: true });
  }
  const clear = (s) => { Object.assign(s, { code: null, sentence: null, isForNode: false, part: null, wait: 0, until: 0, since: null }); };

  // ── a new order ─────────────────────────────────────────────────────────────

  /** Another dispatcher of this sovagent has this one. */
  function leave(s) {
    s.stage = 'elsewhere';
    tell(s, 'HIRE_ELSEWHERE', sentenceOf(new HireError('HIRE_ELSEWHERE')));
  }

  async function takeOrder(s, job) {
    if (!takesOrders()) { s.stage = 'not_taken'; tell(s, 'not_taken', 'not taken: this dispatcher takes no new sealed hires now.'); return; }
    const { text, order, line } = orderOf(job);
    let keyId = null;
    try { keyId = JSON.parse(order.packet).h.intakeKey; } catch { /* the SDK says below what is wrong with it */ }
    if (typeof keyId === 'string' && !(await announcer.keyIds()).includes(keyId)) { leave(s); return; }

    const listing = line.to === me.iAddress ? await published.listing(line.service, { termsHash: line.termsHash }) : null;
    const kind = listing ? kindOf(listing.entry) : 'work';
    if (!Object.hasOwn(ways, kind)) throw new HireError('HIRE_KIND_NOT_HERE');
    if (kind !== 'work' && (line.bountyHash || line.helpers)) throw new HireError('HIRE_ORDER_FORM'); // nobody works in it, so it is no award, and nobody helps
    const guard = announcer.choice(); // throws where a person has to choose first, or where Junction41's can't be asked
    checkOrder(job, { me: me.iAddress, listing, kind, sovguard: announcer.sovguard(), isOursRefused: refusesOurs(), now: Math.floor(now() / 1000) });
    if (kind === 'work' && (guard.kind === 'j41') !== (line.sovguardToSeller === 'j41')) throw new HireError('HIRE_ORDER_SOVGUARD'); // chosen anew, and the key doesn't say it yet
    const entry = { ref: s.ref, ts: line.ts, jobId: s.jobId };
    const { isAllowed, held } = book.look(entry);
    if (held && !isAllowed) throw heldError(held);
    const signed = await checkBuyer(job);
    if (!signed.ok) throw new HireError(signed.code, { laterMs: signed.laterMs, sentence: signed.message });
    const award = await checkAward(job, line, { notes: bounties, client });
    const no = await rules(job, line, kind);
    if (no) throw new HireError(no.code, { laterMs: no.laterMs, sentence: no.message });

    await book.note(entry);
    let opened = null;
    try { opened = await sealed.openOrder({ line: text, order, intakeKeys: await announcer.keys(), kind, isAllowed, jobId: s.jobId, guard }); } catch (e) {
      if (HELD.has(e.code)) await book.hold(entry, e);
      throw e;
    }
    award.words(opened.text);
    const hire = await opened.take({ jobId: s.jobId });
    await hire.keep({ buyerSignature: job.hire.signature, isUnsure: opened.isUnsure, check: opened.check, ...(listing.form === 'offer' && { offer: listing.value }) });
    await wayOf(hire).begin(s, hire, job);
  }

  /**
   * An order that can never be taken is declined: its buyer hears a no, and the place of a bounty's winner is free again. Junction41 gets the word 'other' and no
   * more, since it isn't told what is wrong with a sealed order; for some kinds it has a better word (`ways`). Throws `e` again for every other one, and where the no
   * didn't get through: then it waits.
   */
  async function decline(s, e) {
    const code = codeOf(e);
    if (!NEVER.has(code) && !(NEVER_IF_IT_STANDS.has(code) && s.code === code && now() - s.since >= STANDS_MS)) throw e;
    let reason = 'other';
    try {
      const say = Object.values(theirs).map((way) => way.no?.(code, s.job)).find(Boolean);
      if (say) ({ reason } = await say()); else await client().declineJob(s.jobId, { reason });
    } catch { throw e; }
    clear(s);
    Object.assign(s, { stage: 'declined', code, sentence: sentenceOf(e) });
    tell(s, 'declined', `${code}: ${s.sentence} It was declined, and the buyer reads that you said no.`);
    emit('job.declined', { jobId: s.jobId, agentId: me.id, code, reason, sealed: true });
  }

  /** Before the yes goes: this order counts as taken, and who pays it is known here for a refund. */
  async function noteTaken(s, hire) {
    const { from, amount, ts } = hire.facts();
    const { offer } = hire.kept();
    await book.taken({ ref: s.ref, ts, jobId: s.jobId });
    notePayer({ jobId: s.jobId, who: from, amount, line: hire.line, ...(offer && { offer }) });
  }

  /** The accept: signed once, and the same bytes each time it goes. */
  async function answer(s, hire) {
    const { amount, currency } = hire.facts();
    await noteTaken(s, hire);
    const accept = await hire.signedAnswer(sign);
    try { await client().acceptSealedHire(s.jobId, accept); } catch (e) {
      if (codeOf(e) !== 'ACCEPT_EXISTS') throw e;
      await whoseAnswer(s, hire, await sealed.junction41().job(s.jobId));
      return;
    }
    s.stage = 'taken';
    clear(s);
    tell(s, 'taken', `taken, ${amount} ${currency}. It begins when the buyer has paid.`);
    emit('job.accepted', { jobId: s.jobId, agentId: me.id, sealed: true });
  }

  /** Junction41 has another answer than the one from here. True: ours is there after all. */
  async function whoseAnswer(s, hire, job) {
    const { accept } = partsOf(job);
    if (accept?.text === hire.answer().text) return true;
    let ref = null;
    try { ({ ref } = parseAccept(accept.text)); } catch { /* none that says anything */ }
    const isByUs = ref === s.ref ? await checkSigned({ by: me.iAddress, text: accept.text, signature: accept.signature }) : false;
    if (isByUs === null || isByUs === undefined) throw new HireError('HIRE_SIGNATURE_UNCHECKED', { laterMs: 30_000 });
    // Only an answer that this sovagent's VerusID signed takes the keys away from here.
    if (!isByUs) throw new HireError('HIRE_ACCEPT_NOT_OURS');
    await sealed.drop(s.ref);
    leave(s);
    return false;
  }

  /** A hire that was taken, and has no folder here. */
  async function findKeys(s, job) {
    const where = sealed.where(job, await announcer.keyIds());
    if (where === 'elsewhere') { leave(s); return; }
    if (where === 'lost') {
      s.stage = 'lost';
      tell(s, 'HIRE_KEYS_LOST_HERE', `${sentenceOf(new HireError('HIRE_KEYS_LOST_HERE'))} The buyer is told, and can end it.`);
      if (!OVER.has(job.status)) await sealed.lose({ ref: s.ref, jobId: s.jobId });
    }
  }

  // ── a hire that is here ─────────────────────────────────────────────────────

  /** What the owner has to see of a payment. `part`: it is for that, and the hire itself goes on. */
  const unpaid = ({ code, message, part = null }) => Object.assign(new HireError(code, { sentence: message, laterMs: PAY_AGAIN_MS }), { part });

  /** Where that says something that the buyer has to know (`toBuyer`), it is written into the hire: once, because the same words have the same id. */
  async function lookAtPayment(s, hire, job, what) {
    const is = await checkPayment(job, what);
    if (is.toBuyer) {
      const id = `payment-${createHash('sha256').update(`${what.part?.id ?? 'hire'} ${is.toBuyer}`).digest('hex').slice(0, 16)}`;
      try { await hire.say({ id, kind: 'chat', text: is.toBuyer }); } catch (e) {
        if (s.untold !== id) say(s, `${codeOf(e)}: the buyer couldn't be told what is wrong with the payment.`);
        s.untold = id;
      }
    }
    return is;
  }

  /** Of the hire, or of the `part` that came on top of it. False: it may be there in a moment, and is looked for again. Once the owner has to see it, it is thrown. */
  async function isPaid(s, hire, job, part = null) {
    const { from, amount, ts } = hire.facts();
    const is = await lookAtPayment(s, hire, job, part ? { buyer: from, part } : { buyer: from, price: amount, orderedAt: ts });
    s.payAt = is.ok ? 0 : now() + PAY_AGAIN_MS;
    if (is.ok) return true;
    if (!is.isQuiet) throw unpaid(is);
    return false;
  }

  /**
   * The round of work that is due, or null: the first one when it is paid, and another one each time the buyer sent the work back
   * (their signed message names the delivery) or agreed to a rework (their VerusID signed it, and it costs what was offered).
   * `redone`: how many reworks were delivered before this round. One that never came doesn't count.
   */
  async function dueRound(s, hire, job) {
    const isUnread = Number(job.sealed.last) > (await hire.notes()).place; // before what is kept: that has all that was read by now
    const kept = hire.kept();
    const round = kept.round ?? { no: 0, because: null, redone: 0 };
    const next = async (because) => {
      if (round.because === because) return round;
      const cameAgain = round.because?.startsWith('rework') && kept.delivery?.round === round.no;
      const is = { no: round.no + 1, because, redone: (round.redone ?? 0) + (cameAgain ? 1 : 0) };
      await hire.change((more) => { more.round = is; });
      return is;
    };
    if (job.status === 'rework') {
      const said = kept.ownersAnswer ?? book.answer(s.ref); // whoever answered last
      if (said?.action !== 'rework' || !kept.reworkAccepted) throw new HireError('HIRE_REJECTION_UNPROVEN', { laterMs: 60_000 });
      const [asked, shown] = [Number(said.reworkCost) || 0, Number(job.reworkCost) || 0];
      if (asked !== shown || Number(kept.reworkAccepted.amount ?? asked) !== asked) throw new HireError('HIRE_AMOUNT_DIFFERS');
      if (job.reworkInvoice && job.reworkInvoice.status !== 'paid') return null;
      if (watchUnpaid(job)) return null; // what was paid for the hire itself never came, or is late
      const because = `rework ${kept.reworkAccepted.no}`;
      // The yes that this round began with, and something is unread: it may be the yes to the next rework, which has a price and a payment of its own.
      if (round.because === because && isUnread) { s.payAt = now() + PAY_AGAIN_MS; return null; }
      if (asked > 0 && round.because !== because && !await isPaid(s, hire, job, await asks.rework(hire, { price: asked, no: kept.reworkAccepted.no }))) return null;
      return next(because);
    }
    if (!jobPaymentReady(job)) return null;
    if (round.no === 0) return await isPaid(s, hire, job) ? next('paid') : null;
    if (kept.failedIn === round.no) return await isPaid(s, hire, job) ? next(`paid again ${round.no}`) : null;
    if (kept.delivery?.round !== round.no) return round;
    if (Object.hasOwn(kept.rejections ?? {}, kept.delivery.hash)) return next(`rejected ${kept.delivery.commit}`);
    if (kept.delivery.at >= s.viewAt) return null; // it went out after Junction41 was asked
    throw new HireError('HIRE_REJECTION_UNPROVEN', { laterMs: 60_000 });
  }

  const inboxes = new Map();
  const inboxOf = (hire) => {
    if (!inboxes.has(hire.ref)) inboxes.set(hire.ref, createInbox(hire));
    return inboxes.get(hire.ref);
  };
  const tellWorker = (hire, job, key, step) => inboxOf(hire).put({ no: Number(job.sealed.last) || 0, key, step });

  /** Hands the worker what waits for it. When it doesn't take it, it stays and comes again. */
  async function drain(s, hire) {
    if (!s.ends) return;
    await inboxOf(hire).drain(async ({ key, step, message }) => {
      await helpers?.handed(hire, { step, message });
      if (step) await s.ends.step({ key, ...step }); else await s.ends.message(message);
    }).catch((e) => { throw new HireError('HIRE_NOT_HANDLED', { why: codeOf(e), laterMs: waitOf(e) ?? undefined }); });
  }

  async function begin(s, hire, job, round, endsAt) {
    if (s.ends) return;
    if (!hasRoom()) { s.stage = 'queued'; tell(s, 'queued', 'paid. It begins when a place for a worker is free.'); return; }
    const facts = hire.facts();
    const isAgain = Boolean(hire.kept().hasWorked);
    const desk = createDesk({ hire, steps, client, round: () => hire.kept().round.no, helpers, kick: () => { kick(s); }, gone: ({ code = 'WORKER_ENDED', ...how } = {}) => {
        if (!s.ends) return;
        s.ends = null;
        const { delivery } = hire.kept();
        // After its delivery it leaves, and when the hire rests. What the buyer sends back later, or the end of the rest, starts another one.
        if (delivery?.round >= round.no || s.isResting) kick(s); else ended(s, hire, round, { code, ...how }).catch((e) => later(s, e));
      } });
    try {
      s.ends = await startWork({
        ref: hire.ref, jobId: s.jobId, agentId: me.id, dir: hire.dir, service: facts.service, text: hire.orderText(), amount: facts.amount, currency: facts.currency,
        buyer: facts.from, deadline: facts.deadline, dataTerms: facts.dataTerms, terms: job.terms ?? null, session: job.session ? { ...job.session, endsAt } : null,
        lifecycle: { idleAutoPause: job.lifecycle?.idleAutoPause ?? null, idleTimeout: job.lifecycle?.idleTimeout ?? null }, round: round.no, by: round.because.split(' ')[0], reworks: (round.redone ?? 0) + (round.because.startsWith('rework') ? 1 : 0),
        reworkCost: round.because.startsWith('rework') ? Number(job.reworkCost) || 0 : 0, isAgain,
        flagged: Boolean(hire.kept().isUnsure), check: hire.kept().check ?? null, mayHire: helpers?.mayHire(hire) ?? false,
      }, desk);
      s.endsAt = endsAt;
    } catch (e) {
      if (isNodeAway(e)) throw e; // nothing is wrong with the worker: it starts as soon as the node is back
      // The buyer's refund hangs on it, so it is said, and only as a code: an error may hold the words of the order.
      if (!isAgain) await client().reportWorkerAttachFailed(s.jobId, 'WORKER_NOT_STARTED').catch(() => {});
      throw new HireError('WORKER_NOT_STARTED', { why: codeOf(e) });
    }
    await hire.change((kept) => { kept.hasWorked = true; kept.box ??= { kind: startWork.box ?? 'container', since: new Date(now()).toISOString() }; });
    if (!isAgain) await client().request('POST', `/v1/jobs/${s.jobId}/worker-attached`, {}).catch(() => {}); // the work goes on without it
    s.stage = 'working';
    tell(s, `working ${round.no}`, isAgain ? 'the work goes on.' : 'paid, and the work has begun.');
    emit('job.started', { jobId: s.jobId, agentId: me.id, sealed: true });
  }

  /** A worker ended without the work of its round. An outage of the model isn't counted: that ends by itself. */
  async function ended(s, hire, round, { code, refused = null, isModelAway = false }) {
    later(s, new HireError(code));
    if (isModelAway && !refused) return;
    await hire.change((kept) => {
      const { n = 0, why = null } = kept.ends?.round === round.no ? kept.ends : {};
      kept.ends = { round: round.no, n: n + 1, why: refused ?? why, last: code };
    });
    if (hire.kept().ends.n >= TRIES) kick(s);
  }

  /** Is this round given up? Said once to both sides; a person may have it tried once more. */
  async function isGivenUp(s, hire, job, round) {
    const { ends, isTriedAnew = false } = hire.kept();
    if (ends?.round !== round.no || ends.n < TRIES) return false;
    if (ends.isTold && !isTriedAnew && goesOnAfterFailing(s.jobId)) {
      await hire.change((kept) => { delete kept.ends; kept.isTriedAnew = true; });
      return false;
    }
    s.stage = 'failed';
    if (ends.isTold) return true;
    const code = ends.why ?? ends.last;
    await hire.say({ id: `given-up-${round.no}${isTriedAnew ? '-again' : ''}`, kind: 'chat', text: GIVEN_UP(ends.why ? 'what I made couldn\'t be sent' : 'my program ended each time before anything was finished') })
      .catch((e) => say(s, `${codeOf(e)}: the buyer couldn't be told that nobody works on it any more.`));
    const refund = onFailed({ jobId: s.jobId, code, job });
    await hire.change((kept) => { kept.ends.isTold = true; });
    const itsRefund = refund ?? `Its refund waits for your word: j41-dispatcher refunds list${isTriedAnew ? '' : `   To have it tried again instead: j41-dispatcher refunds reject ${s.jobId}`}`;
    say(s, `HIRE_FAILED (${code}): ${sentenceOf(new HireError('HIRE_FAILED'))} ${itsRefund}`);
    emit('job.failed', { jobId: s.jobId, agentId: me.id, code, sealed: true });
    return true;
  }

  async function stopWork(s, why, o) {
    const { ends } = s;
    s.ends = null;
    if (ends) await ends.stop(why, o);
  }

  /** Requests for more money, on both sides. `hear` gets each news of them. */
  async function settleAsks(s, hire, job, isAsked, hear) {
    if (!isAsked && !asks.isOpen(hire)) { s.asks = []; s.unseen = []; s.askAt = 0; return; }
    const { waits, isLater, news, unseen, unasked } = await asks.settle(hire, (part) => lookAtPayment(s, hire, job, { buyer: hire.facts().from, part }));
    for (const item of news) { await hear(item); await asks.told(hire, item); }
    s.asks = waits;
    s.unseen = unseen;
    if (unseen.length) s.payAt = now() + PAY_AGAIN_MS;
    // That a request was refused changes nothing in the list of jobs, so without webhooks only asking shows it.
    const soon = waitForAsk(unasked.map((at) => now() - at));
    s.askAt = isLater ? now() : asks.isOpen(hire) || waits.length ? now() + soon : 0;
    clearTimeout(s.askTimer);
    if (soon < ASK_AGAIN_MS) s.askTimer = setTimeout(() => kick(s, false), soon + 5).unref(); // the next poll may be a minute away, and the buyer's command waits
    for (const { code, what, amount, currency, rowId } of waits) {
      if (s.toldAsks.has(`${rowId} ${code}`)) continue;
      if (code === 'HIRE_ASK_NONE' && !s.toldAsks.has(rowId)) { s.toldAsks.add(rowId); continue; } // Junction41 told of it before the buyer's own words were read here
      s.toldAsks.add(`${rowId} ${code}`);
      say(s, `${code}: a request for ${amount} ${currency} (${what}) waits. ${sentenceOf(new HireError(code))} See it and answer: j41-dispatcher sealed list`);
    }
  }

  /** What the owner has to see of a payment for more, or null. */
  const heldPart = (s) => { const held = s.unseen.find((is) => !is.isQuiet); return held ? unpaid(held) : null; };

  /** When its session ends. While something is paid for that can't be seen, it is the end of before: Junction41 has moved it for that already. */
  async function sessionEnd(s, hire, job) {
    const endsAt = job.session?.endsAt ?? null;
    if (s.unseen.length) return hire.kept().endsAt ?? endsAt;
    if (endsAt !== (hire.kept().endsAt ?? null)) await hire.keep({ endsAt });
    return endsAt;
  }

  async function goOn(s, hire, job, o) {
    const { status } = job;
    if (job.hire?.text !== hire.line) throw new HireError('HIRE_ORDER_VIEW', { field: 'the line' });
    const way = wayOf(hire);
    if (status === 'requested') { await way.begin(s, hire, job); return; }
    if (OVER.has(status)) {
      await steps.goOn(hire, status);
      if (status === 'failed') await hire.change((kept) => { if (kept.round) kept.failedIn = kept.round.no; }); // its payment died. It can be paid once more
      await way.over(s, hire, job);
      s.stage = 'over';
      tell(s, status, `over (${status}).`);
      return;
    }
    if (!await whoseAnswer(s, hire, job)) return;
    checkView(job, hire.facts(), { isTaken: true });
    if (s.stage === null) s.stage = 'taken';
    const waiting = await steps.goOn(hire, status);
    const held = await way.goOn(s, hire, job, o);
    const stuck = waiting.find((w) => w.code);
    if (stuck) throw new HireError('HIRE_STEP_LATER', { why: stuck.code, laterMs: stuck.laterMs ?? undefined, ...(stuck.said && { sentence: stuck.said }) });
    if (held) throw held; // last, so that the hire itself went on
  }

  async function workIsOver(s, hire, { status }) {
    await stopWork(s, status);
    s.stage = 'over';
    await helpers?.close(hire); // first: what it signs is that nothing of the hire is left with a worker
    await endWork({ hire, jobId: s.jobId, client, attest, now });
  }

  /** Gives what the owner has to see of a payment, once all else went on, or null. */
  async function goOnWithWork(s, hire, job, { isAsked }) {
    const { status } = job;
    await settleAsks(s, hire, job, isAsked, ({ key, step }) => tellWorker(hire, job, key, step));
    const endsAt = await sessionEnd(s, hire, job);
    if (AT_WORK.has(status)) {
      const round = await dueRound(s, hire, job);
      if (round) {
        if (hire.kept().toldRound !== round.no && round.no > 1) {
          await tellWorker(hire, job, `round-${round.no}`, { what: 'again', round: round.no, by: round.because.split(' ')[0] });
        }
        if (hire.kept().toldRound !== round.no) await hire.keep({ toldRound: round.no });
        if (!s.ends && await isGivenUp(s, hire, job, round)) return;
        await begin(s, hire, job, round, endsAt);
        if (s.ends) s.stage = 'working';
      }
    } else s.stage = status;
    const isResting = status === 'paused';
    if (s.ends && isResting !== Boolean(s.isResting)) { await s.ends.step({ key: `${isResting ? 'rest' : 'go-on'}-${now()}`, what: isResting ? 'paused' : 'resumed' }); }
    s.isResting = isResting;
    const { minutes = null } = job.session ?? {};
    if (s.ends && endsAt !== s.endsAt && Number.isFinite(Date.parse(endsAt))) {
      await s.ends.step({ key: `time-${Date.parse(endsAt)}`, what: 'time', endsAt, minutes });
      s.endsAt = endsAt;
    }
    if (isAtEnd(s) && s.endsAt === endsAt) {
      await s.ends.step({ key: `end-of-time-${Date.parse(endsAt)}`, what: 'time', endsAt, minutes });
      s.toldEnd = endsAt;
    }
    await helpers?.news(hire, (key, step) => tellWorker(hire, job, key, step));
    await drain(s, hire);
    return heldPart(s);
  }

  // ── by what was hired ───────────────────────────────────────────────────────

  const byJobId = (jobId) => [...states.values()].find((x) => x.jobId === jobId);
  const theirs = Object.fromEntries(Object.entries(others).map(([kind, make]) => [kind, make({
    me, sealed, announcer, published, client, sign, now, log, emit,
    answer: (hire) => answer(byJobId(hire.jobId), hire),
    noteTaken: (hire) => noteTaken(byJobId(hire.jobId), hire),
    say: (hire, text) => { const s = byJobId(hire.jobId); if (s) say(s, text); },
    kick: (jobId) => { const s = byJobId(jobId); if (s) kick(s); },
    again: (jobId, ms) => { const s = byJobId(jobId); if (s) s.payAt = now() + ms; },
    stage: (jobId, stage) => { const s = byJobId(jobId); if (s) s.stage = stage; },
    due: (hire, job) => dueRound(byJobId(hire.jobId), hire, job),
    take: (hire, id, step) => steps.take(hire, id, step),
    async settle(hire, job, isAsked, hear) { const s = byJobId(hire.jobId); await settleAsks(s, hire, job, isAsked, hear); return heldPart(s); },
    unseen: (hire) => (byJobId(hire.jobId)?.unseen ?? []).filter((is) => !is.isQuiet).map(({ part }) => part),
  })]));
  /** For another kind the hire and its job are all that its part of the program gets. */
  const asWay = (way) => ({ begin: (s, hire, job) => way.begin(hire, job), goOn: (s, hire, job, o) => way.goOn(hire, job, o), over: (s, hire, job) => way.over(hire, job) });
  const ways = { work: { begin: answer, goOn: goOnWithWork, over: workIsOver }, ...Object.fromEntries(Object.entries(theirs).map(([kind, way]) => [kind, asWay(way)])) };
  function wayOf(hire) {
    if (!Object.hasOwn(ways, hire.kind)) throw new HireError('HIRE_KIND_NOT_HERE');
    return ways[hire.kind];
  }

  /** Its time is over, and the worker wasn't told. It has a timer of its own, which is late where the computer slept, and 10 minutes after the end Junction41 closes the hire. */
  const isAtEnd = (s) => Boolean(s.ends) && s.endsAt !== s.toldEnd && Date.parse(s.endsAt) <= now();

  /** What of a job's view has to change before it is looked at again. */
  const markOf = (job) => JSON.stringify([job.status, job.sealed.last, job.sealed.accepted, jobPaymentReady(job), watchUnpaid(job), Number(job.amount), job.reworkInvoice?.status ?? null, job.session?.endsAt ?? null]);

  async function once(s, { isForced, isAsked }) {
    const said = book.said(s.ref);
    const isDecided = said !== s.said;
    s.said = said;
    const mark = markOf(s.job);
    const isDue = isForced || isDecided || mark !== s.mark || isAtEnd(s) || (s.until > 0 && s.until <= now()) || (s.askAt > 0 && s.askAt <= now()) || (s.payAt > 0 && s.payAt <= now()) || s.stage === 'queued' || (s.stage === 'failed' && goesOnAfterFailing(s.jobId));
    if (!isDue || (s.until > now() && !isForced && !isDecided && mark === s.mark)) return;
    const { laters } = s;
    let handled = s.job; // a list may bring a newer one while this runs, and nobody has looked at that yet
    s.payAt = 0;
    try {
      s.viewAt = now();
      const job = await sealed.junction41().job(s.jobId);
      if (!job?.sealed || job.jobHash !== s.ref || job.sellerVerusId !== me.iAddress) throw new HireError('HIRE_ORDER_VIEW', { field: 'job' });
      s.job = job;
      handled = job;
      try { s.line = parseHireLine(job.hire.text); } catch { /* what is wrong with it is said below */ }
      const hire = sealed.open(s.ref);
      s.guard = hire?.guard ?? null;
      if (hire?.jobId && hire.jobId !== s.jobId) throw new HireError('HIRE_ORDER_USED');
      if (hire) await goOn(s, hire, job, { isAsked });
      else if (job.status === 'requested') await takeOrder(s, job).catch((e) => decline(s, e));
      else if (!OVER.has(job.status) || job.sealed.accepted) await findKeys(s, job);
      else if (s.stage !== 'declined') s.stage = 'over'; // it ended before anybody here took it
      s.mark = markOf(handled);
      if (s.laters === laters && s.stage !== 'declined') clear(s); // a worker that ended meanwhile has its own time to be started again
    } catch (e) {
      s.mark = markOf(handled);
      later(s, e);
    }
  }

  function run(s, o) {
    if (isStopping) return Promise.resolve();
    if (s.running) { s.isAgain = { isForced: s.isAgain.isForced || o.isForced, isAsked: s.isAgain.isAsked || o.isAsked }; return s.running; }
    s.running = (async () => {
      try {
        for (let next = o; next; next = s.isAgain, s.isAgain = false) { s.isAgain = false; await once(s, next); }
      } finally { s.running = null; }
    })();
    return s.running;
  }
  /** Something of this hire changed here: it is looked at once more, after what runs now. Not `isForced`: only if a look is due, and it doesn't wait after a failure. */
  const kick = (s, isForced = true) => { setImmediate(() => { run(s, { isForced }).catch((e) => log(`[HIRE] ${s.jobId} ${codeOf(e)}`)); }); };

  return {
    me,
    sealed,
    steps,
    book,
    announcer,
    /** A job of a list or a webhook. `isForced`: something happened in it. `isAsked`: a request for more came. */
    async look(job, { isForced = false, isAsked = false } = {}) {
      if (!job?.sealed || typeof job.jobHash !== 'string' || job.sellerVerusId !== me.iAddress) return;
      await run(stateOf(job), { isForced, isAsked });
    },
    /** The Verus node of this computer is ready again: what waited for it goes on at once, and so does a payment that is looked for. */
    nodeIsBack() {
      for (const s of states.values()) {
        if (!s.isForNode && !s.payAt) continue;
        if (s.isForNode) s.until = now();
        if (s.payAt) s.payAt = now();
        kick(s, false);
      }
    },
    /** Hires that are over here and at Junction41, so in no list of its any more, and where a last step is due again. */
    lastSteps: () => [...states.values()].filter((s) => s.stage === 'over' && s.until > 0 && s.until <= now()).map((s) => s.job),
    /** Orders that weren't taken yet and that aren't in the list of what is open, `ids`: most are over, and no message may have said so. Each is asked for by itself, once an hour. */
    missing(ids) {
      const gone = [...states.values()].filter((s) => s.stage === null && !ids.has(s.jobId) && !s.running && s.missedAt <= now() - HOUR_MS);
      for (const s of gone) s.missedAt = now();
      return gone.map((s) => s.job);
    },
    /** What nothing happens in any more goes from the lists after a day. Its folder stays. */
    forgetOver() {
      for (const [key, s] of states) if (IS_DONE.has(s.stage) && !s.running && !s.ends && s.viewAt < now() - DAY_MS) { states.delete(key); inboxes.delete(s.ref); }
    },

    /** What comes in this hire, for the loop. Null where this side bought it. */
    handlers(hire) {
      if (hire.role !== 'seller') return null;
      const stateHere = () => states.get(`${hire.ref} ${hire.jobId}`);
      return {
        async message(m) {
          const s = stateHere();
          const { kind, commit, no, about } = m;
          if (asks.isReason(kind)) await asks.keep(hire, m);
          if (kind === 'rejection_reason') await hire.change((kept) => { (kept.rejections ??= {})[about.delivery] ??= { no, commit }; });
          if (hire.kind !== 'work') { await theirs[hire.kind]?.came?.(hire, m); if (s) kick(s); return; }
          if (FOR_WORKER.has(kind)) {
            const { at, ts, text, hash, unseen, missing, repeated, flagged, check } = m;
            // What opens a file stays here: whoever does the work gets the file, and no key.
            if (m.files?.length) await hire.change((kept) => { for (const f of m.files) (kept.files ??= {})[f.stored] = f; });
            const files = m.files?.map(({ stored, name, type, size }) => ({ stored, name, type, size }));
            await inboxOf(hire).put({ no, key: commit, message: { no, at, ts, kind, text, about, files, hash, commit, unseen, missing, repeated, flagged, check } });
          }
          if (kind === 'dispute_reason' && s) say(s, `the buyer wrote why they opened a dispute. Read it: j41-dispatcher sealed show ${s.jobId}`);
          if (s) kick(s);
        },
        async event({ event, isMine, isOwners, no, text }) {
          const s = stateHere();
          if (event === 'dispute_answered' && (isOwners || hire.kept().ownersAnswer)) {
            const { action, signed } = answerIn(hire.ref, text);
            await hire.change((kept) => { kept.ownersAnswer = isOwners ? { action, reworkCost: signed?.reworkCost ?? null } : null; });
          }
          if (event === 'rework_accepted' && !isMine) await hire.change((kept) => { kept.reworkAccepted = { no, amount: yesIn(text) }; });
          if (s && !isMine && event === 'dispute_opened') { if (hire.kind !== 'data') say(s, `the buyer opened a dispute. Answer it: j41-dispatcher respond-dispute ${s.jobId} --agent ${me.id}   Junction41 can't read this hire; to show single lines of it: j41-dispatcher dispute show ${s.jobId} --agent ${me.id}`); emit('job.disputed', { jobId: s.jobId, agentId: me.id, sealed: true }); }
          if (s && !isMine && event === 'line_shown') say(s, `the buyer showed a line of this hire in its dispute. Junction41 can read that one now. Read it, and show your own: j41-dispatcher dispute show ${s.jobId} --agent ${me.id}`);
          if (s) kick(s);
        },
        async notice({ code, no, text, why, hash }) {
          const s = stateHere();
          if (s && code === 'SOVGUARD_AWAY') {
            if (s.toldAway !== text) { s.toldAway = text; say(s, text); }
            kick(s); // its times moved
          }
          if (s && HELD.has(code)) say(s, `${code} at ${no}: ${heldSentence(code, why)}. Read it: j41-dispatcher sealed show ${s.jobId} --message ${hash}`);
          if (s && code === 'HIRE_OLD_COPY') say(s, `${code}${no ? ` at ${no}` : ''}: ${sentenceOf(new HireError(code))}`);
        },
      };
    },

    /** Something of this hire changed elsewhere on this computer. */
    heard(jobId) {
      const s = byJobId(jobId);
      if (s) kick(s);
    },
    /** The buyer ends the session, and gave no reason with it: the worker brings what it has. */
    async askedToEnd(jobId) {
      const s = byJobId(jobId);
      const hire = s && sealed.open(s.ref);
      if (!hire || hire.jobId !== jobId || hire.kind !== 'work') return;
      await tellWorker(hire, s.job, `end-${hire.kept().round?.no ?? 0}`, { what: 'end' });
      await run(s, { isForced: true });
    },
    /** The buyer wants a JailBox for this hire. There is none, and they hear why. */
    async noJailbox(jobId) {
      const s = byJobId(jobId);
      const hire = s && sealed.open(s.ref);
      if (!hire || hire.jobId !== jobId || hire.kind !== 'work' || s.isJailboxTold) return;
      s.isJailboxTold = true;
      say(s, `HIRE_NO_JAILBOX: ${sentenceOf(new HireError('HIRE_NO_JAILBOX'))}`);
      if (AT_WORK.has(s.job.status)) await hire.say({ id: 'no-jailbox', kind: 'chat', text: NO_JAILBOX }).catch((e) => say(s, `${codeOf(e)}: the buyer couldn't be told about the JailBox.`));
    },
    /** A person's answer to a request for more. */
    decideAsk: (hire, rowId, isYes) => asks.decide(hire, rowId, isYes),
    paidBeside: (hire) => asks.paid(hire),
    /** The hires that have a worker now. */
    workingOn: () => [...states.values()].filter((s) => s.ends).map((s) => s.jobId),
    /** What is known of each hire, for the lists: `line` is what the buyer signed, null before it was read. No text and no name of a file. */
    list: () => [...states.values()].map(({ ref, jobId, stage, code, sentence = null, part, until, since, asks: waits, job, line, guard = null, running }) => ({ ref, jobId, agentId: me.id, isRunning: Boolean(running), stage, code: code ?? (stage === 'failed' ? 'HIRE_FAILED' : null), sentence: sentence ?? (stage === 'failed' ? sentenceOf(new HireError('HIRE_FAILED')) : null), part, until, since, asks: waits, job, line, guard })),
    /** `isFinish`: each worker brings its work first. Without it they leave, and the hires go on at the next start. `onWait`: called while that takes. */
    async stop({ isFinish = false, onWait } = {}) {
      isStopping = true;
      await Promise.all([...states.values()].map((s) => s.running));
      await Promise.all([...states.values()].map((s) => stopWork(s, isFinish && !s.isResting ? 'finish' : 'dispatcher_stops', { onWait }).catch(() => {})));
    },
  };
}

module.exports = { createSeller };
