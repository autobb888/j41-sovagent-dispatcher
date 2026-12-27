'use strict';
/**
 * What the seller of a sealed hire sends, for the buyer: messages, files, the delivery, what they ask for, and their answer to a dispute.
 *
 * Junction41 says that work was delivered, or how a dispute was answered. Both only count with what the seller signed and sealed: a
 * delivery is the message that the seller's signed line names, and the percentage or the price of an answer stands at the head of its
 * words, and in what they signed for it where the hire has signed steps. Where these don't fit, that is said, and nothing follows from it.
 */
const { parseDeliver } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { readDisputeAnswerV1, stepHash } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { sameCurrency } = require('../dataset-price');
const { reviewUntil } = require('../review-window');
const { HireError, codeOf, sentenceOf } = require('./errors');
const { partsOf } = require('./junction41');
const { HELD, heldSentence } = require('./look-at');
const { OVER } = require('./steps');

const KEPT_ANSWERS = 20;

/** The first line of an answer to a dispute, as steps.js writes it, or null where it says none of them. */
function headOf(text) {
  const [head] = String(text).split('\n');
  const [, percent] = /^Refund: (\d{1,3}(?:\.\d{1,2})?) %\.$/.exec(head) ?? [];
  if (percent !== undefined) return { action: 'refund', refundPercent: Number(percent), reworkCost: null, currency: null };
  const [, cost, currency] = /^Rework for (\d{1,12}(?:\.\d{1,8})?) (\S{1,64})\.$/.exec(head) ?? [];
  if (cost !== undefined) return { action: 'rework', refundPercent: null, reworkCost: cost, currency };
  if (head === 'Rework at no cost.') return { action: 'rework', refundPercent: null, reworkCost: '0', currency: null };
  return head === 'The dispute is rejected.' ? { action: 'rejected', refundPercent: null, reworkCost: null, currency: null } : null;
}

/**
 * What the seller signed as their answer. In a hire with signed steps the text names the numbers and the words (`signed`, with `line`, which a yes to it
 * names); before that only what was decided. One that can't be read decides nothing.
 */
function answerIn(text) {
  if (text.startsWith('J41-DISPUTE-RESPOND|')) return { action: /\|Action:([a-z]+)\|/.exec(text)?.[1] };
  let is;
  try { is = readDisputeAnswerV1(text); } catch { return {}; }
  const { action, percent, amount, currency, wordsHash } = is;
  return { action, signed: { action, refundPercent: percent, reworkCost: action === 'rework' ? amount : null, currency, words: wordsHash, line: stepHash(text) } };
}

/** Does Junction41 say the same as the seller wrote? */
function isAnswer(is, said, line) {
  if (is.action !== said.action) return false;
  if (said.action === 'refund') return is.refundPercent === said.refundPercent;
  if (said.action === 'rejected') return true;
  return Number(is.reworkCost) === Number(said.reworkCost) && (said.currency === null || sameCurrency(said.currency, line.currency));
}

/**
 * @param {object} o
 * @param {object} o.orders - buyer-order.js
 * @param {object} o.asks - asks.js
 * @param {object} o.steps - steps.js
 * @param {(o: object) => Promise<boolean|null>} o.checkSigned
 * @param {object} o.sovguard - sovguard.js
 */
function createReading({ orders, asks, steps, checkSigned, sovguard, log }) {
  const say = (hire, text) => log(`[HIRE] ${hire.jobId}: ${text}`);

  /** What comes, for a pass of the loop or of a command. Its words stay in the hire; here only what steps follow from. */
  const handlers = (hire) => ({
    async message(m) {
      const { kind, no, commit, text } = m;
      if (asks.isReason(kind)) await asks.keep(hire, m);
      if (kind === 'dispute_response') await hire.change((kept) => {
        kept.answers = [...(kept.answers ?? []).filter((a) => a.no !== no), { no, commit, said: headOf(text) }].slice(-KEPT_ANSWERS);
      });
    },
    async event({ event, isMine, isOwners, no, text }) {
      if (isMine) return;
      if (event === 'dispute_answered') {
        await hire.change((kept) => { if (!(kept.answered?.no > no)) kept.answered = { no, after: kept.answered && kept.answered.no !== no ? kept.answered.no : kept.answered?.after ?? 0, ...answerIn(text), ...(isOwners && { isOwners }) }; });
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
    return { files: m.files ?? [], code: m.code ?? null, why: m.why ?? null, held: m.code ? hash : null };
  }

  /**
   * The delivery that counts now: { hash, commit, no, at, signedAt, text, files, flagged, check, code, why, held }. `code`: SovGuard holds its words or its
   * files back, and they aren't here; `why` is its reason, and `held` the number of the message. Throws where Junction41 shows none, or one that the seller didn't sign and send for this hire, or one that was sent back.
   */
  async function delivery(hire, job) {
    const line = await signedDelivery(hire, job);
    const { hash, commit, no, at, text = null, about, flagged = false, check = null, code: stopped = null, why = null } = await named(hire, line.delivery, 'delivery', 'its message');
    const signedAt = new Date(line.ts * 1000).toISOString();
    if (stopped) return { hash, commit, no, at, signedAt, text, files: [], flagged, check, code: stopped, why, held: hash };
    return { hash, commit, no, at, signedAt, text, flagged, check, ...await filesOf(hire, about?.manifest) };
  }

  /** The seller's signed line about the delivery that counts now. */
  async function signedDelivery(hire, job) {
    const { delivery: is } = partsOf(job);
    if (!is) throw new HireError('DELIVERY_NONE');
    let line;
    try { line = parseDeliver(is.text); } catch { throw new HireError('DELIVERY_UNPROVEN'); }
    if (line.ref !== hire.ref) throw new HireError('DELIVERY_UNPROVEN');
    const isIts = await checkSigned({ by: hire.facts().to, text: is.text, signature: is.signature, since: hire.kept().keysSince });
    if (isIts === false) throw new HireError('DELIVERY_UNPROVEN');
    if (isIts !== true) throw new HireError('DELIVERY_UNCHECKED', { laterMs: 60_000 });
    if ((hire.kept().sentBack ?? []).includes(line.delivery)) throw new HireError('DELIVERY_AGAIN');
    return line;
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
    if (!answered) return { ...is, code: 'HIRE_ANSWER_UNPROVEN' };
    if (answered.action !== action) return { ...is, code: 'HIRE_ANSWER_DIFFERS' };
    const { signed = null } = answered;
    // What an unsigned number says isn't its owner's word.
    if (!signed && line.payTo.startsWith('i') && line.payTo !== line.to && !answered.isOwners && Number(is.reworkCost ?? 0) > 0) return { ...is, code: 'HIRE_ANSWER_DIFFERS' };
    if (signed && !isAnswer(is, signed, line)) return { ...is, code: 'HIRE_ANSWER_DIFFERS' };
    const words = signed ? answers.find((a) => a.commit === signed.words) : answers.filter((a) => a.no < answered.no && a.no > answered.after).at(-1);
    if (!words && !signed) return { ...is, code: 'HIRE_ANSWER_WORDLESS' };
    if (words && !(words.said && isAnswer(is, words.said, line))) return { ...is, code: 'HIRE_ANSWER_DIFFERS' };
    return { ...is, code: null, ...(signed ? { line: signed.line } : {}) };
  }

  /** Everything new comes in, and what waits here goes out. Gives why it stopped, or null. */
  async function catchUp(hire, job) {
    if (!await orders.look(hire, job)) return null;
    await hire.push();
    const { code } = await hire.receive(handlers(hire), { waitMs: 5000 });
    return code;
  }

  /** An answer of one of the functions above, or the code of what it refuses. */
  const orCode = async (work) => { try { return await work(); } catch (e) { return { code: codeOf(e), sentence: sentenceOf(e) }; } };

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
      jobId: hire.jobId, ref: hire.ref, status: job.status, ...(until && { reviewUntil: until }), ...(job.status === 'rework' && open?.until !== undefined && { disputeFrom: open.until }), sealed: true, sovguard: { toBuyer, toSeller, mine: sovguard.kindFor({ role: 'buyer', line: hire.facts(), guard: hire.guard }) }, ...(job.runBy && { runBy: job.runBy }), accepted: isAnswered,
      delivery: has ? { hash: has.hash ?? null, no: has.no ?? null, files: has.files?.length ?? 0, code: has.code ?? null, sentence: has.sentence ?? (has.code ? heldSentence(has.code, has.why) : null) } : isDelivered ? await orCode(() => delivery(hire, job)) : null,
      dispute: !isAnswered ? null
        : open ? open
          : job.status === 'resolved' || job.status === 'resolved_rejected' ? await settled(hire, stopped.code) : null,
      asks: isAnswered && !OVER.has(job.status) ? await orCode(async () => await asks.open(hire)).then((a) => (Array.isArray(a) ? a : [])) : [],
      isSellerAway: isDelivered || job.status === 'disputed' || OVER.has(job.status), // whoever did the work has left: what is written now is read once the work is sent back
      keysLost: isLostThere ? 'seller' : null, alarm: hire.kept().alarm?.code ?? null, code: stopped.code ?? null,
      waits: steps.open(hire), held: held.map(({ hash, kind, code = 'SOVGUARD_STOPPED', why = null }) => ({ hash, kind, code, why, sentence: heldSentence(code, why) })), stopsAt: waits, missing, troubles: troubles.map((x) => x.code),
    };
  }

  return { handlers, delivery, deliveredFiles, dispute, catchUp, state, orCode };
}

module.exports = { answerIn, createReading, headOf };
