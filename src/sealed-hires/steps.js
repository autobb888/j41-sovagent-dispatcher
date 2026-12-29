'use strict';
/**
 * The steps in a hire that need more than one request: a delivery, a request for more, the end, an answer to a dispute. The buyer's own
 * ones are in buyer-steps.js.
 *
 * What was decided is written into the hire before anything of it goes out (`steps` in what the hire keeps, encrypted). Then the
 * words go as a sealed message, and only when Junction41 has that the step itself: so the other side never has a step without
 * its words. A crash at any point is gone on with from what is written there, and each part is made so that it counts once.
 */
const { buildDeliver, parseDeliver } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { buildDisputeAnswerV1, buildDisputeRespondMessage, buildMoreV1, hireFee, readMoreV1, refundOf } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { HireError, codeOf, isNodeAway, sentenceOf } = require('./errors');
const { deliveryWith } = require('../sealed-measure');
const { fateOf, partsOf, waitOf } = require('./junction41');
const { promisedUntil } = require('../promised-work');
const { needFit } = require('./send');

/** Junction41 takes a signed step that is at most 10 minutes old. */
const FRESH_MS = 8 * 60_000;
const LOCK_WAIT_MS = 5000;
/** In these a step may still go on later; in all others of a hire that isn't open any more it never will. */
const OVER = new Set(['completed', 'cancelled', 'resolved', 'resolved_rejected', 'failed']);
/** Junction41's words for "not in this state of the job". */
const NOT_NOW = new Set(['INVALID_STATUS', 'INVALID_TIMESTAMP', 'PAYMENT_REQUIRED', 'REWORK_UNPAID', 'DELIVERY_FRAME_MISSING', 'REASON_FRAME_MISSING', 'WORDS_FRAME_MISSING', 'NOT_DISPUTED', 'DISPUTE_NOT_PENDING', 'CONFLICT']);
/** What this program itself refuses once is refused each time, but for this. After so many tries the step ends. */
const MAY_GO_LATER = new Set(['HIRE_FRAMES_WAITING']);
const TRIES = 3;
/** A request for money that isn't in its time isn't kept for another: it would come out of nowhere. */
const ASKS = new Set(['extension', 'budget']);
/** And of what the buyer decides only these: the state of the job is looked at before they say a word. */
const STILL = new Set(['INVALID_TIMESTAMP', 'REASON_FRAME_MISSING']);
/** These are nothing without their words: the other side can't check them then. All others go without words where there is no room for any. */
const NEED_WORDS = new Set(['delivery', 'send_back']);
/** The words that stand at the head of an answer to a dispute. What is signed for Junction41 names the numbers only in a hire with signed steps, so they stand here too. */
const ANSWERS = {
  refund: ({ refundPercent }) => `Refund: ${refundPercent} %.`,
  rework: ({ reworkCost, currency }) => (Number(reworkCost) > 0 ? `Rework for ${reworkCost} ${currency}.` : 'Rework at no cost.'),
  rejected: () => 'The dispute is rejected.',
};

/**
 * @param {object} o
 * @param {() => object} o.client
 * @param {(text: string) => Promise<string>} o.sign
 * @param {object} [o.book] - orders-book.js, for an answer to a dispute
 * @param {(tools: object) => object} [o.more] - the buyer's steps: what each does once its words are there
 * @param {(hire: object) => number} [o.endOf] - when the session of a hire ends, in ms (Infinity: nothing ends it): the files of a delivery wait no longer than that
 */
function createSteps({ client, sign, book, now, more = () => ({}), endOf = () => Infinity }) {
  const seconds = () => Math.floor(now() / 1000);
  const later = (code, laterMs = null, said = null) => ({ isDone: false, code: 'HIRE_STEP_LATER', why: code, laterMs, said });
  /** Of who signs only: why nobody does. */
  const saidBy = (e) => (isNodeAway(e) ? sentenceOf(e) : null);
  const note = (hire, id, more) => hire.change((kept) => { Object.assign(kept.steps[id], more); });
  const stepOf = (hire, id) => (Object.hasOwn(hire.kept().steps ?? {}, id) ? hire.kept().steps[id] : null);
  /** A job has one dispute at a time, and Junction41 counts them. `by`: who raised it, buyer or seller. `until`: how long the seller has for a rework (promised-work.js). */
  async function disputeOf(jobId) {
    const d = await client().getDispute(jobId);
    return { no: Number(d?.dispute_cycle) || 1, action: d?.action ?? 'pending', refundPercent: Number(d?.refund_percent) || 0, reworkCost: Number(d?.rework_cost) || 0, by: d?.raised_by ?? null, until: promisedUntil(d) };
  }
  /** What became of an answer: 'open' it can go, 'this' Junction41 has it, 'other' its dispute was answered otherwise or is over. */
  function answerAt(is, { no, action, refundPercent, reworkCost }) {
    if (is.no !== no) return 'other';
    if (is.action === 'pending') return 'open';
    return is.action === action && (action !== 'refund' || is.refundPercent === Number(refundPercent)) && (action !== 'rework' || is.reworkCost === (Number(reworkCost) || 0)) ? 'this' : 'other';
  }
  const viewOf = (hire) => client().request('GET', `/v1/jobs/${hire.jobId}`).then((r) => r?.data ?? {});

  /** A signed text, new when the one that was made is getting old. */
  async function signed(hire, id, build, isFit = () => true) {
    const { text, signature, at } = stepOf(hire, id).line ?? {};
    if (text && now() - at <= FRESH_MS && isFit(text)) return { text, signature };
    const fresh = build(seconds());
    const line = { text: fresh, signature: await sign(fresh), at: now() };
    await note(hire, id, { line });
    return line;
  }
  const tsOf = (text) => Number(/\|Ts:(\d+)$/.exec(text)[1]);

  /** The rows of one kind that this side asked for. */
  const rowsOf = async (hire, what, mine) => {
    const list = what === 'budget'
      ? (await client().request('GET', `/v1/jobs/${hire.jobId}/budget-requests`))?.data
      : await client().getExtensions(hire.jobId);
    return (Array.isArray(list) ? list : []).filter((r) => r && r.kind !== 'rework' && mine(r));
  };

  /** Asks for money once: what stood there before is written down, so that after a crash the row that was made is known again. */
  async function askOnce(hire, id, what, mine, post) {
    const step = stepOf(hire, id);
    const ids = async () => (await rowsOf(hire, what, mine)).map((r) => r.id);
    if (step.before) {
      const made = (await ids()).find((r) => !step.before.includes(r));
      if (made) return made;
      if (step.isPosted) return null; // it counted, and was answered before anybody here saw it
    } else await note(hire, id, { before: await ids() });
    const row = await post();
    const rowId = row?.id ?? row?.data?.id ?? null;
    await note(hire, id, { isPosted: true, rowId });
    return rowId;
  }

  /** The number of a step's words, which its signed text names. Null where they couldn't be said. */
  const wordsOf = async (hire, id) => (stepOf(hire, id).isWordless ? null : (await hire.said(id)).commit);
  /** Asks for more. Where both programs read the steps with a text of their own (`signedSteps`), it is signed: the amount, the time that it buys, and which words. */
  async function askMore(hire, id, what) {
    const { amount, tokens } = stepOf(hire, id);
    const { currency } = hire.facts();
    const isSigned = Number(amount) > 0 && (await viewOf(hire)).signedSteps === true;
    if (!isSigned) return what === 'time' ? client().requestExtension(hire.jobId, Number(amount), undefined, tokens ?? undefined) : client().requestBudget(hire.jobId, { amount: Number(amount), currency });
    const { minutes } = await client().getExtensionInvoice(hire.jobId, Number(amount));
    const wordsHash = await wordsOf(hire, id);
    const { text, signature } = await signed(hire, id, (ts) => buildMoreV1({ ref: hire.ref, what, amount, fee: hireFee(amount), currency, minutes, wordsHash, ts }), (was) => readMoreV1(was).minutes === minutes);
    return client().requestMoreV1(hire.jobId, { text, signature, ...(tokens ? { estimatedTokens: tokens } : {}) });
  }

  const DO = {
    async delivery(hire, id) {
      const { hash, commit } = await hire.said(id);
      const names = (text) => parseDeliver(text).delivery === hash;
      const line = await signed(hire, id, (ts) => buildDeliver({ ref: hire.ref, delivery: hash, ts }), names);
      try { await client().deliverSealedHire(hire.jobId, line); } catch (e) {
        if (codeOf(e) !== 'INVALID_STATUS') throw e;
        const { delivery } = partsOf(await viewOf(hire));
        if (!delivery || !names(delivery.text)) throw e;
      }
      const { round } = stepOf(hire, id);
      await hire.change((kept) => { kept.delivery = { round, hash, commit, at: now() }; });
      return { hash };
    },
    async extension(hire, id) {
      const { from, to } = hire.facts();
      const me = hire.role === 'buyer' ? from : to;
      return { rowId: await askOnce(hire, id, 'extension', (r) => r.requester === me, () => askMore(hire, id, 'time')) };
    },
    async budget(hire, id) {
      return { rowId: await askOnce(hire, id, 'budget', (r) => r.requester === (hire.role === 'buyer' ? 'buyer' : 'agent'), () => askMore(hire, id, 'budget')) };
    },
    async end(hire) {
      try { await client().requestEndSession(hire.jobId); } catch (e) {
        if (codeOf(e) !== 'INVALID_STATUS' || (await viewOf(hire)).status === 'in_progress') throw e; // else it ended meanwhile
      }
      return {};
    },
    async answer(hire, id) {
      const { action, refundPercent, reworkCost, isSigned = false, paid = null } = stepOf(hire, id);
      const is = { ref: hire.ref, jobId: hire.jobId, action, refundPercent, reworkCost };
      const wordsHash = isSigned ? await wordsOf(hire, id) : null;
      const { text, signature } = await signed(hire, id, (ts) => (isSigned ? answerText({ ...is, paid, currency: hire.facts().currency, wordsHash, ts }) : respondText({ ref: hire.ref, action, ts })));
      await respond({ ...is, isSigned, text, signature });
      return {};
    },
  };

  const MORE = more({ signed, stepOf, viewOf, disputeOf });

  /** The whole number of the job, as Junction41 wants it in a sealed hire: with it each side can prove what was answered for which hire. */
  const respondText = ({ ref, action, ts }) => buildDisputeRespondMessage({ jobHash: ref, action, timestamp: ts, isSealed: true });
  /** The same in a hire with signed steps: with the share, and what it is of `paid`, or the price of a rework. */
  const answerText = ({ ref, action, refundPercent, reworkCost, paid, currency, wordsHash, ts }) => buildDisputeAnswerV1({
    ref, action, percent: action === 'refund' ? refundPercent : null, amount: { refund: () => refundOf(paid, refundPercent), rework: () => reworkCost || 0, rejected: () => null }[action](), currency: action === 'rejected' ? '' : currency, wordsHash, ts,
  });
  async function respond({ ref, jobId, action, refundPercent, reworkCost, isSigned, text, signature }) {
    await book.answered(ref, { action, refundPercent, reworkCost }); // before it goes: a refund is held against it
    if (isSigned) { await client().answerDisputeV1(jobId, { text, signature }); return; }
    const timestamp = tsOf(text);
    await client().request('POST', `/v1/jobs/${jobId}/dispute/respond`, {
      action, ...(action === 'refund' ? { refundPercent } : {}), ...(action === 'rework' ? { reworkCost: Number(reworkCost) || 0 } : {}), timestamp, signature,
    });
  }

  /** Goes on with one step. { isDone, code, … } */
  async function go(hire, id) {
    const letGo = await hire.hold('step', { waitMs: LOCK_WAIT_MS });
    try {
      const step = stepOf(hire, id);
      if (step.isDone) return { isDone: true, code: step.code ?? null, ...step.result };
      const { what, words, files } = step;
      if (what === 'answer') { // before its words: they would say what isn't so
        let is;
        try { is = answerAt(await disputeOf(hire.jobId), step); } catch (e) { return later(codeOf(e), waitOf(e)); }
        if (is !== 'open') {
          await finish(hire, id, { code: is === 'this' ? null : 'HIRE_DISPUTE_ANSWERED', result: {} });
          if (is === 'other') throw new HireError('HIRE_DISPUTE_ANSWERED');
          return { isDone: true, code: null };
        }
      }
      let manifest = null;
      if (files?.length) {
        const sent = await hire.sendFiles({ id: `${id}-files`, files, isOne: true, by: endOf(hire), since: step.at });
        if (!sent.sent) return later(sent.why, sent.laterMs);
        manifest = sent.hash;
      }
      if (words && !step.isWordless) {
        const about = words.kind === 'delivery' ? { manifest } : words.about ?? undefined;
        let sent = await hire.said(id); // a list of files may have another hash by now: what was said stays as it was
        if (!sent?.sent) {
          try { sent = await hire.say({ id, kind: words.kind, text: words.text, about }); } catch (e) {
            // They can't read it any more. The step doesn't need the words.
            if (e.code !== 'HIRE_KEYS_LOST_THERE' && e.code !== 'FRAMES_FULL') throw e;
            if (NEED_WORDS.has(what)) {
              await finish(hire, id, { code: e.code, result: {} });
              throw e;
            }
            await note(hire, id, { isWordless: true });
            sent = { sent: true };
          }
        }
        if (!sent.sent) return later(sent.why, sent.laterMs);
      }
      let result;
      try { result = await (DO[what] ?? MORE[what])(hire, id); } catch (e) {
        const code = codeOf(e);
        if (e instanceof HireError || e?.name === 'SealedHireError' || e?.syscall) throw e;
        if (fateOf(e) === 'later' || (Object.hasOwn(MORE, what) ? STILL : NOT_NOW).has(code) && !ASKS.has(what)) return later(code, waitOf(e), saidBy(e));
        await finish(hire, id, { code, result: {} }); // Junction41 will never take it
        throw e;
      }
      await finish(hire, id, { code: null, result });
      return { isDone: true, code: null, ...result };
    } finally { letGo(); }
  }

  /** What was said stands in the hire; here only what became of the step stays. */
  const finish = (hire, id, { code, result }) => hire.change((kept) => {
    const { what, at, no, round, amount, currency, tokens, rowId } = kept.steps[id];
    kept.steps[id] = { what, at, no, round, amount, currency, tokens, rowId: result.rowId ?? rowId, isDone: true, code, result };
  });

  return {
    /** Decides on a step and does it as far as it goes now. The same `id` again is the same step. */
    async take(hire, id, step) {
      const { words, files } = step;
      if (words) needFit(words.kind, words.text, words.kind === 'delivery' ? deliveryWith(files ?? []) : words.about);
      await hire.change((kept) => {
        kept.steps ??= {};
        if (Object.hasOwn(kept.steps, id)) {
          const was = kept.steps[id];
          if (was.what !== step.what || (!was.isDone && JSON.stringify(was.words) !== JSON.stringify(step.words))) throw new HireError('HIRE_ID_USED');
          return;
        }
        kept.steps[id] = { ...step, at: now(), isDone: false };
      });
      return go(hire, id);
    },
    /** Takes a step back that never went out: its words weren't said. */
    async drop(hire, id) {
      if (await hire.said(id)) throw new HireError('HIRE_ID_USED');
      await hire.change((kept) => { if (kept.steps?.[id] && !kept.steps[id].isDone) delete kept.steps[id]; });
    },
    /** Goes on with all that a crash or a refusal left. `status`: the job's. Gives what has to wait still. */
    async goOn(hire, status) {
      const waits = [];
      for (const [id, step] of Object.entries(hire.kept().steps ?? {})) {
        if (step.isDone) continue;
        if (OVER.has(status)) { await finish(hire, id, { code: 'INVALID_STATUS', result: {} }); continue; }
        try {
          const is = await go(hire, id);
          if (!is.isDone) waits.push({ id, what: step.what, code: is.why, laterMs: is.laterMs, said: is.said });
        } catch (e) {
          const isSame = e?.name === 'SealedHireError' && !MAY_GO_LATER.has(e.code);
          const tries = (step.tries ?? 0) + 1;
          if (isSame && tries >= TRIES) await finish(hire, id, { code: codeOf(e), result: {} });
          else if (isSame) await note(hire, id, { tries });
          waits.push({ id, what: step.what, code: codeOf(e), laterMs: waitOf(e), said: saidBy(e) });
        }
      }
      return waits;
    },
    open: (hire) => Object.entries(hire.kept().steps ?? {}).filter(([, s]) => !s.isDone).map(([id, { what, at }]) => ({ id, what, at })),
    ANSWERS,
    disputeOf,
    answerAt,
    /** The same answer where the keys of the hire are lost: without words. */
    async answerWithoutWords({ ref, jobId, action, refundPercent = null, reworkCost = null, isSigned = false, paid = null, currency }) {
      const text = isSigned ? answerText({ ref, action, refundPercent, reworkCost, paid, currency, wordsHash: null, ts: seconds() }) : respondText({ ref, action, ts: seconds() });
      await respond({ ref, jobId, action, refundPercent, reworkCost, isSigned, text, signature: await sign(text) });
    },
  };
}

module.exports = { createSteps, OVER };
