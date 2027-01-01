'use strict';
/**
 * What the seller of a sealed hire sends, for the buyer: messages, files, the delivery, what they ask for, and their answer to a dispute.
 *
 * Junction41 says that work was delivered, or how a dispute was answered. Both only count with what the seller signed and sealed: a
 * delivery is the message that the seller's signed line names, and the percentage or the price of an answer stands at the head of its
 * words, and in what they signed for it where the hire has signed steps. Where these don't fit, that is said, and nothing follows from it.
 */
const { checkSealedSale, checkStoredParts, parseDeliver } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { answerHead, answerStands, readSignedAnswer } = require('@junction41/sovagent-sdk/dist/hires/answers.js');
const { reviewUntil } = require('../review-window');
const { HireError, codeOf, sentenceOf } = require('./errors');
const { isRented, soldAs } = require('./kinds');
const { partsOf } = require('./junction41');
const { saysGone } = require('./gone');
const { laterOf } = require('./later');
const { HELD, heldSentence } = require('./look-at');
const { OVER } = require('./steps');
const { isGone, noteGone, noteWayIn } = require('./way-in');

const KEPT_ANSWERS = 20;

/** What the seller signed as their answer to a dispute of the hire `ref`: `signed` where the text names the numbers and the words, with `line`, which a yes to it names. */
function answerIn(ref, text) {
  const { action, said, words, line } = readSignedAnswer(ref, text);
  return { action, ...(said && { signed: { ...said, words, line } }) };
}
/** The first line of the answer's words, where it says one of them. What an older version kept is only what it said. */
const HEADS = { refund: (s) => `Refund: ${s.refundPercent} %.`, rework: (s) => (s.currency === null ? 'Rework at no cost.' : `Rework for ${s.reworkCost} ${s.currency}.`), rejected: () => 'The dispute is rejected.' };
const headOf = (text) => (answerHead(text) ? String(text).split('\n')[0] : null);
const headIn = ({ head = null, said }) => head ?? (said ? HEADS[said.action](said) : '');

/**
 * @param {object} o
 * @param {object} o.me - this sovagent
 * @param {object} o.orders - buyer-order.js
 * @param {object} o.asks - asks.js
 * @param {object} o.steps - steps.js
 * @param {(o: object) => Promise<boolean|null>} o.checkSigned
 * @param {object} o.sovguard - sovguard.js
 */
function createReading({ me, orders, asks, steps, checkSigned, sovguard, log }) {
  const say = (hire, text) => log(`[HIRE] ${hire.jobId}: ${text}`);

  /** What comes, for a pass of the loop or of a command. Its words stay in the hire; here only what steps follow from. */
  const handlers = (hire) => ({
    async message(m) {
      const { kind, no, commit, text } = m;
      if (asks.isReason(kind)) await asks.keep(hire, m);
      if (kind === 'delivery' && hire.kind === 'computer') {
        const is = await noteWayIn(hire, { no, text });
        if (is) say(hire, `the computer that you rent ${is === 'first' ? 'is there' : 'is reached in another way now'}. How to get in: j41-dispatcher rental-access ${me.id} ${hire.jobId}`);
      }
      if (kind === 'chat' && hire.kind === 'computer' && saysGone(text)) await noteGone(hire, { no });
      if (kind === 'dispute_response') await hire.change((kept) => {
        kept.answers = [...(kept.answers ?? []).filter((a) => a.no !== no), { no, commit, head: headOf(text) }].slice(-KEPT_ANSWERS);
      });
    },
    async event({ event, isMine, isOwners, no, text }) {
      if (isMine) return;
      if (event === 'dispute_answered') {
        await hire.change((kept) => { if (!(kept.answered?.no > no)) kept.answered = { no, after: kept.answered && kept.answered.no !== no ? kept.answered.no : kept.answered?.after ?? 0, ...answerIn(hire.ref, text), ...(isOwners && { isOwners }) }; });
      }
      if (event === 'line_shown') say(hire, `the seller showed a line of this hire in its dispute. Junction41 can read that one now. Read it, and show your own: j41-dispatcher dispute show ${hire.jobId}`);
      if (event === 'keys_lost') say(hire, sentenceOf(new HireError('HIRE_KEYS_LOST_THERE')));
    },
    async notice({ code, no, why, hash }) { if (HELD.has(code)) say(hire, `${code} at ${no}: ${heldSentence(code, why)}. Read it: j41-dispatcher sealed show ${hire.jobId} --message ${hash}`); },
  });

  /** Why something that has to be there isn't: Junction41 leaves it out, or SovGuard has it. */
  async function named(hire, hash, kind, field) {
    const m = await hire.find(hash);
    if (!m || m.by !== 'seller' || m.kind !== kind) throw new HireError('DELIVERY_MISSING', { field });
    return m;
  }

  /** The files of one list of the seller: { files, code }. */
  async function filesOf(hire, hash) {
    if (!hash) return { files: [], code: null };
    const m = await named(hire, hash, 'file', 'its files');
    return { files: m.files ?? [], code: m.code ?? null, why: m.why ?? null, laterMs: m.laterMs, held: m.code ? hash : null };
  }

  /**
   * The delivery that counts now: { hash, commit, no, at, signedAt, text, files, flagged, check, code, why, held }. `code`: SovGuard holds its words or its
   * files back, and they aren't here; `why` is its reason, and `held` the number of the message. Throws where Junction41 shows none, or one that the seller didn't sign and send for this hire, or one that was sent back.
   */
  async function delivery(hire, job) {
    const line = await signedDelivery(hire, job);
    const { hash, commit, no, at, text = null, about, flagged = false, check = null, code: stopped = null, why = null, laterMs } = await named(hire, line.delivery, 'delivery', 'its message');
    const signedAt = new Date(line.ts * 1000).toISOString();
    if (stopped) return { hash, commit, no, at, signedAt, text, files: [], flagged, check, code: stopped, why, laterMs, held: hash };
    return { hash, commit, no, at, signedAt, text, flagged, check, ...await filesOf(hire, about?.manifest) };
  }

  /** The seller's signed line about the delivery that counts now. The chain isn't asked again who signed for the one that is `checked`. */
  async function signedDelivery(hire, job, checked) {
    const { delivery: is } = partsOf(job);
    if (!is) throw new HireError('DELIVERY_NONE');
    let line;
    try { line = parseDeliver(is.text); } catch { throw new HireError('DELIVERY_UNPROVEN'); }
    if (line.ref !== hire.ref) throw new HireError('DELIVERY_UNPROVEN');
    const isIts = line.delivery === checked || await checkSigned({ by: hire.facts().to, text: is.text, signature: is.signature, since: hire.kept().keysSince });
    if (isIts === false) throw new HireError('DELIVERY_UNPROVEN');
    if (isIts !== true) throw new HireError('DELIVERY_UNCHECKED', { laterMs: 60_000 });
    if ((hire.kept().sentBack ?? []).includes(line.delivery)) throw new HireError('DELIVERY_AGAIN');
    return line;
  }

  /**
   * Of data or a skill: the list of the parts that the seller sealed and signed for, held against the order: { terms, manifest, hash, signedAt }. `stored`: the parts
   * that Junction41 has, which have to be those. Before anything is paid nobody else looks at it: Junction41 can read neither. Throws where it isn't what was ordered.
   * `checked`: the hash of the one whose signature was looked at before.
   */
  async function saleDelivery(hire, job, stored, { checked } = {}) {
    const { delivery: hash, ts } = await signedDelivery(hire, job, checked);
    const m = await hire.find(hash, { isHeldToo: true });
    if (!m || m.by !== 'seller' || m.kind !== 'delivery') throw new HireError('DELIVERY_MISSING', { field: 'its message' });
    const { terms, manifest } = checkSealedSale({ ref: hire.ref, order: hire.orderText(), record: hire.kept().saleRecord, manifest: m.text });
    if (stored) checkStoredParts(manifest, stored);
    return { terms, manifest, hash, signedAt: ts };
  }

  /** The list of the files of that delivery, for whoever only fetches them. SovGuard isn't asked: nothing is opened or handed on. */
  async function deliveredFiles(hire, job) {
    if (!partsOf(job).delivery) return [];
    const { delivery: hash } = await signedDelivery(hire, job);
    const manifest = (await hire.find(hash, { isHeldToo: true }))?.about?.manifest;
    return (manifest && (await hire.find(manifest, { isHeldToo: true }))?.files) || [];
  }

  /**
   * How the dispute stands: { no, by, action, refundPercent, reworkCost, currency, until, code }. `code` null: it is pending, or Junction41 shows
   * the numbers that the seller wrote and signed for. `line`: what a yes to a signed rework names.
   */
  async function dispute(hire) {
    const { no, by, action, refundPercent, reworkCost, until } = await steps.disputeOf(hire.jobId);
    const line = hire.facts();
    const is = { no, by, action, refundPercent: action === 'refund' ? refundPercent : null, reworkCost: action === 'rework' ? reworkCost : null, currency: line.currency, until };
    if (action === 'pending') return { ...is, code: null };
    const { answered, answers = [] } = hire.kept();
    const { signed = null } = answered ?? {};
    const own = answered ? [{ no: answered.after }, { no: answered.no, action: answered.action, said: signed, words: signed?.words, line: signed?.line ?? null, isOwners: answered.isOwners }] : [];
    const stands = answerStands({ action, refund_percent: refundPercent, rework_cost: reworkCost }, {
      answers: own, words: answers.map((a) => ({ no: a.no, commit: a.commit, text: headIn(a) })), seller: line.to, payTo: line.payTo, currency: line.currency,
    });
    const code = stands ? stands.code : 'HIRE_ANSWER_DIFFERS'; // null: nobody here knows such an answer
    return { ...is, code, ...(!code && signed ? { line: signed.line } : {}) };
  }

  /** Everything new comes in, and what waits here goes out. Gives why it stopped, or null. */
  async function catchUp(hire, job) {
    if (!await orders.look(hire, job)) return null;
    await hire.push();
    const { code } = await hire.receive(handlers(hire), { waitMs: 5000 });
    return code;
  }

  /** An answer of one of the functions above, or the code of what it refuses. `retryable`: nobody could say it just now, and the same look finds it later. */
  const orCode = async (work) => { try { return await work(); } catch (e) { return { code: codeOf(e), sentence: sentenceOf(e), ...laterOf(e) }; } };

  /** What the seller answered in a dispute that is over. Null where nobody is said to have answered, and where Junction41 has deleted the texts that would show it. */
  async function settled(hire, stopped) {
    if (stopped === 'TEXTS_REMOVED') return null;
    const is = await orCode(() => dispute(hire));
    return is.action === 'refund' || is.action === 'rejected' ? is : null;
  }

  /** How the hire stands, for a person or a program: plain data. The words of the hire aren't in it. */
  async function state(hire, job) {
    const stopped = await orCode(() => catchUp(hire, job).then((code) => ({ code })));
    const { isLostThere, troubles, held, waits, missing } = await hire.status();
    const { sovguardToBuyer: toBuyer, sovguardToSeller: toSeller } = hire.facts();
    const isAnswered = hire.isAccepted;
    const has = isAnswered && partsOf(job).delivery ? await orCode(() => delivery(hire, job)) : null;
    const isDelivered = job.status === 'delivered';
    const until = reviewUntil(job);
    const open = isAnswered && (job.status === 'disputed' || job.status === 'rework') ? await orCode(() => dispute(hire)) : null;
    return {
      jobId: hire.jobId, ref: hire.ref, status: job.status, ...(hire.kind !== 'work' && { kind: soldAs(hire) }), ...(until && { reviewUntil: until }), ...(hire.kind === 'computer' && isGone(hire, job) && { isComputerGone: true }), ...(job.status === 'rework' && open?.until !== undefined && { disputeFrom: open.until }), sealed: true, sovguard: { toBuyer, toSeller, mine: sovguard.kindFor({ role: 'buyer', line: hire.facts(), guard: hire.guard }) }, ...(job.runBy && { runBy: job.runBy }), accepted: isAnswered,
      delivery: has ? { hash: has.hash ?? null, no: has.no ?? null, files: has.files?.length ?? 0, code: has.code ?? null, sentence: has.sentence ?? (has.code ? heldSentence(has.code, has.why) : null), ...(has.code && laterOf(has)) } : isDelivered ? await orCode(() => delivery(hire, job)) : null,
      dispute: !isAnswered ? null
        : open ? open
          : job.status === 'resolved' || job.status === 'resolved_rejected' ? await settled(hire, stopped.code) : null,
      asks: isAnswered && !OVER.has(job.status) ? await orCode(async () => await asks.open(hire)).then((a) => (Array.isArray(a) ? a : [])) : [],
      isSellerAway: isRented(hire) || isDelivered || job.status === 'disputed' || OVER.has(job.status), // whoever did the work has left: what is written now is read once the work is sent back
      keysLost: isLostThere ? 'seller' : null, alarm: hire.kept().alarm?.code ?? null, code: stopped.code ?? null,
      waits: steps.open(hire), held: held.map(({ hash, kind, code = 'SOVGUARD_STOPPED', why = null }) => ({ hash, kind, code, why, sentence: heldSentence(code, why) })), stopsAt: waits, missing, troubles: troubles.map((x) => x.code),
    };
  }

  return { handlers, delivery, saleDelivery, deliveredFiles, dispute, catchUp, state, orCode };
}

module.exports = { answerIn, createReading };
