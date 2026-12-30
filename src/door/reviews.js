'use strict';
/**
 * The review of a purchase that a program writes. Everybody can read one, it stands under the name of the sovagent that bought, and a program may have
 * its words from what a stranger delivered. So it waits for the owner, who reads all of it before their yes: harness-approvals.js has it in its queue.
 * `[door] reviews = "send"` in config.toml lets each one out by itself. Not one with words about a helper (`forHire`): whoever wrote them has read the
 * sealed task of a buyer, and it may have told them what to write. Stars alone go.
 *
 * A purchase has one. While it waits another text takes its place, under the next number: the owner answers to a number, so a yes is never to words that
 * they didn't read. That it may go is on the disk before it goes. Then it is sent until Junction41 has it, where the same review counts once.
 */
const { submitBuyerJobReview } = require('../buyer-review');
const { doorSetting } = require('../junction41-rules');
const { untrusted } = require('../untrusted');
const { callError } = require('./codes');
const { KEEP_MS } = require('./files');

const ID = /^rev_([0-9a-f]{32})_([1-9]\d{0,8})$/;
/** Refused now, and maybe not later: a payment that no block has yet, a name that is new, or an answer that got lost on its way. */
const MAY_COME = new Set(['NO_REVIEWABLE_JOB', 'IDENTITY_NOT_INDEXED', 'NONCE_REPLAY', 'INVALID_SIGNATURE']);
const FIRST_AGAIN_MS = 60_000;
const LONGEST_AGAIN_MS = 60 * 60_000;

const isReview = (id) => ID.test(String(id));
const idOf = (p) => `rev_${p.id.slice(4)}_${p.review.no}`;
/** What became of it, for the program: {state, rating, cause}, or null where there is none. A purchase of before has only the stars of one that was sent. */
const reviewOf = ({ review, reviewed }) => {
  if (review) return { state: review.state, rating: review.rating, cause: review.cause ?? null };
  return reviewed ? { state: 'sent', rating: reviewed, cause: null } : null;
};
/** What is kept, shown and sent is the same: without what nobody can see, and what a screen would do something else with. */
const readable = (text) => (text ?? '').split(/\r\n|\r|\n/).map((line) => untrusted(line, Infinity)).join('\n').trim() || null;
/** Is it possible now for the first time? One that waits can still be replaced. */
const canReview = (p) => p.state === 'completed' && !reviewOf(p) && !p.textsRemovedAt;

/** Junction41 or this computer will never take it: the code for it, or null. */
const neverOf = ({ code, status, why }) => {
  if (why) return MAY_COME.has(why) ? null : why;
  return code === 'PAY_NOT_BUYER' || (code === 'REVIEW_NOT_COMPLETED' && status) ? code : null;
};

/**
 * @param {object} o
 * @param {object} o.book
 * @param {(id: string, work: Function) => Promise} o.inTurn - one after the other, for each purchase
 * @param {(purchase: object) => Promise<{agent: object, keys: object}>} o.buyerOf - who bought: a review needs nothing else of a hire
 * @param {(harnessId: string) => boolean} o.harnessRevoked
 * @param {(purchase: object, type: string) => void} o.tell
 * @param {() => string} [o.setting] - `[door] reviews` of config.toml as it is now
 */
function createReviews({ book, inTurn, buyerOf, harnessRevoked, tell, audit, setting = () => doorSetting('reviews'), now = Date.now, log = () => {} }) {
  const again = new Map(); // purchase → when it is sent the next time, and how long that was
  /** Only this one word lets them out: anything else in the file, or no file that can be read, asks. */
  const goesByItself = () => { try { return setting() === 'send'; } catch { return false; } };
  const isLate = (p) => now() - Date.parse(p.endedAt) >= KEEP_MS;
  const isDue = ({ id, review }) => review.state === 'sending' && now() >= (again.get(id)?.at ?? 0);
  const iso = () => new Date(now()).toISOString();
  const note = (p, action, by, more = {}) => audit({ action, by, requestId: idOf(p), harnessId: p.harnessId, decision: action, ...more });

  function put(p, review) {
    const next = book.change(p.id, { review: { ...p.review, ...review } });
    tell(next, 'purchase.review');
    return next;
  }
  /** It is over, and its words go: Junction41 has them, or nobody needs them. */
  function end(p, state, cause = null) {
    again.delete(p.id);
    return put(p, { state, cause, text: null });
  }

  /** Sends one that may go. What can't be asked now is tried again by `tidy`. */
  async function send(id) {
    const p = book.get(id);
    if (harnessRevoked(p.harnessId)) return end(p, 'not_possible', 'PROGRAM_REVOKED');
    let is;
    try {
      const { agent, keys } = await buyerOf(p);
      is = await submitBuyerJobReview({ client: agent.client, keys, key: keys.key, jobId: p.jobId, rating: p.review.rating, message: p.review.text ?? undefined });
    } catch (e) { is = { ok: false, code: String(e.code ?? 'ERROR') }; }
    if (is.ok) return end(book.get(id), 'sent');
    const never = neverOf(is);
    if (never) return end(book.get(id), 'not_possible', never);
    const ms = Math.min((again.get(id)?.ms ?? FIRST_AGAIN_MS / 2) * 2, LONGEST_AGAIN_MS);
    again.set(id, { at: now() + ms, ms });
    log(`[Door] ${idOf(p)} isn't with Junction41 yet (${is.why ?? is.code}). It is sent again.`);
    return book.get(id);
  }

  /** The one that this number means, where it waits still. */
  function waiting(id) {
    const [, of, no] = ID.exec(String(id)) ?? [];
    const p = book.get(`pur_${of}`);
    if (!p?.review || p.review.no < Number(no)) throw callError('not_found', 'No such review');
    if (p.review.no > Number(no)) throw callError('wrong_state', `The program wrote another one since: ${idOf(p)}. Read that one first.`, { cause: 'replaced' });
    if (p.review.state !== 'waiting') throw callError('wrong_state', `This review waits for no answer any more (${p.review.state})`, { cause: 'not_pending' });
    return p;
  }
  /** For the owner: which one, and what became of it. */
  const answerOf = (p) => ({ id: idOf(p), purchaseId: p.id, ...reviewOf(p) });
  const answer = (work) => (id, { withRule = false, by = 'owner' } = {}) => inTurn(`pur_${ID.exec(String(id))?.[1]}`, async () => {
    const p = waiting(id);
    if (withRule) throw callError('bad_request', 'There is no rule for reviews. Say yes or no to this one. To let all of them out without a question: reviews = "send" under [door] in config.toml. With them go also the stars that your sovagent gives right after it read what the helper wrote, where one of yours hires helpers.');
    return answerOf(await work(p, by));
  });

  return {
    /** The program's own: it waits, takes the place of the one that waits, or is what became of the one before. */
    write(p, { rating, text: said }) {
      const { review } = p;
      const text = readable(said);
      if (reviewOf(p) && review?.state !== 'waiting') return p;
      if (review && review.rating === rating && review.text === text) return p;
      const made = { no: (review?.no ?? 0) + 1, rating, text, cause: null, at: iso() };
      if (isLate(p)) return put(p, { ...made, state: 'not_possible', cause: 'TOO_LATE', text: null });
      const isFree = goesByItself() && !(p.forHire && text);
      const next = put(p, { ...made, state: isFree ? 'sending' : 'waiting' });
      note(next, isFree ? 'allow' : 'queue', isFree ? 'setting' : 'system', { reason: 'review' });
      return isFree ? send(p.id) : next;
    },
    owner: {
      waiting: () => book.list((p) => p.review?.state === 'waiting').reverse(),
      approve: answer((p, by) => { note(p, 'approve', by, { decision: 'allow' }); put(p, { state: 'sending', at: iso() }); return send(p.id); }),
      deny: answer((p, by) => { note(p, 'deny', by, { reason: 'owner_denied' }); return end(p, 'refused'); }),
    },
    /** Each minute: what can't be any more ends, and what may go is sent again. */
    tidy() {
      for (const p of book.list((x) => ['waiting', 'sending'].includes(x.review?.state))) {
        if (isLate(p)) end(p, 'not_possible', 'TOO_LATE');
        else if (p.review.state === 'waiting' && harnessRevoked(p.harnessId)) end(p, 'not_possible', 'PROGRAM_REVOKED');
        else if (isDue(p)) inTurn(p.id, () => (isDue(book.get(p.id)) ? send(p.id) : null)).catch((e) => log(`[Door] ${idOf(p)}: ${e.code ?? e.name}`));
      }
    },
  };
}

module.exports = { createReviews, canReview, idOf, isReview, reviewOf };
