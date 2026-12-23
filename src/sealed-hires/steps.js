'use strict';
/**
 * The seller's steps in a hire that need more than one request: a delivery, a request for more, the end, an answer to a dispute.
 *
 * What was decided is written into the hire before anything of it goes out (`steps` in what the hire keeps, encrypted). Then the
 * words go as a sealed message, and only when Junction41 has that the step itself: so the other side never has a step without
 * its words. A crash at any point is gone on with from what is written there, and each part is made so that it counts once.
 */
const { buildDeliver, parseDeliver } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { HireError, codeOf } = require('./errors');
const { fateOf, partsOf, waitOf } = require('./junction41');

/** Junction41 takes a signed step that is at most 10 minutes old. */
const FRESH_MS = 8 * 60_000;
const LOCK_WAIT_MS = 5000;
/** In these a step may still go on later; in all others of a hire that isn't open any more it never will. */
const OVER = new Set(['completed', 'cancelled', 'resolved', 'resolved_rejected', 'failed']);
/** Junction41's words for "not in this state of the job". */
const NOT_NOW = new Set(['INVALID_STATUS', 'PAYMENT_REQUIRED', 'REWORK_UNPAID', 'DELIVERY_FRAME_MISSING', 'REASON_FRAME_MISSING', 'NO_DISPUTE', 'DISPUTE_NOT_FOUND']);
/** The words that stand at the head of an answer to a dispute. What is signed for Junction41 doesn't name the numbers, so they stand here too. */
const ANSWERS = {
  refund: ({ refundPercent }) => `Refund: ${refundPercent} %.`,
  rework: ({ reworkCost, currency }) => (Number(reworkCost) > 0 ? `Rework for ${reworkCost} ${currency}.` : 'Rework at no cost.'),
  rejected: () => 'The dispute is rejected.',
};

/**
 * @param {object} o
 * @param {() => object} o.client
 * @param {(text: string) => Promise<string>} o.sign
 * @param {object} o.book - orders-book.js
 */
function createSteps({ client, sign, book, now }) {
  const seconds = () => Math.floor(now() / 1000);
  const later = (code, laterMs = null) => ({ isDone: false, code: 'HIRE_STEP_LATER', why: code, laterMs });
  const note = (hire, id, more) => hire.change((kept) => { Object.assign(kept.steps[id], more); });
  const stepOf = (hire, id) => (Object.hasOwn(hire.kept().steps ?? {}, id) ? hire.kept().steps[id] : null);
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
      const { amount, tokens } = stepOf(hire, id);
      const me = hire.facts().to;
      return { rowId: await askOnce(hire, id, 'extension', (r) => r.requester === me, () => client().requestExtension(hire.jobId, Number(amount), undefined, tokens ?? undefined)) };
    },
    async budget(hire, id) {
      const { amount, currency } = stepOf(hire, id);
      return { rowId: await askOnce(hire, id, 'budget', (r) => r.requester === 'agent', () => client().requestBudget(hire.jobId, { amount: Number(amount), currency })) };
    },
    async end(hire) {
      try { await client().requestEndSession(hire.jobId); } catch (e) {
        if (codeOf(e) !== 'INVALID_STATUS' || (await viewOf(hire)).status === 'in_progress') throw e; // else it ended meanwhile
      }
      return {};
    },
    async answer(hire, id) {
      const { action, refundPercent, reworkCost } = stepOf(hire, id);
      const { text, signature } = await signed(hire, id, (ts) => respondText({ ref: hire.ref, action, ts }));
      await respond({ ref: hire.ref, jobId: hire.jobId, action, refundPercent, reworkCost, timestamp: tsOf(text), signature });
      return {};
    },
    async withdrawal(hire, id) {
      const { text, signature } = await signed(hire, id, (ts) => `J41-DISPUTE-WITHDRAW|Job:${hire.ref}|Ts:${ts}`);
      await client().request('POST', `/v1/jobs/${hire.jobId}/dispute/withdraw`, { timestamp: tsOf(text), signature });
      return {};
    },
  };

  /** The whole number of the job, as Junction41 wants it in a sealed hire: with it each side can prove what was answered for which hire. */
  const respondText = ({ ref, action, ts }) => `J41-DISPUTE-RESPOND|Job:${ref}|Action:${action}|Ts:${ts}`;
  async function respond({ ref, jobId, action, refundPercent, reworkCost, timestamp, signature }) {
    await book.answered(ref, { action, refundPercent, reworkCost }); // before it goes: a refund is held against it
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
      let manifest = null;
      if (files?.length) {
        const sent = await hire.sendFiles({ id: `${id}-files`, files });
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
            await note(hire, id, { isWordless: true });
            sent = { sent: true };
          }
        }
        if (!sent.sent) return later(sent.why, sent.laterMs);
      }
      let result;
      try { result = await DO[what](hire, id); } catch (e) {
        const code = codeOf(e);
        if (e instanceof HireError || e?.name === 'SealedHireError' || e?.syscall) throw e;
        if (fateOf(e) === 'later' || NOT_NOW.has(code)) return later(code, waitOf(e));
        await finish(hire, id, { code, result: {} }); // Junction41 will never take it
        throw e;
      }
      await finish(hire, id, { code: null, result });
      return { isDone: true, code: null, ...result };
    } finally { letGo(); }
  }

  /** What was said stands in the hire; here only what became of the step stays. */
  const finish = (hire, id, { code, result }) => hire.change((kept) => {
    const { what, at, round, amount, currency, tokens, rowId } = kept.steps[id];
    kept.steps[id] = { what, at, round, amount, currency, tokens, rowId: result.rowId ?? rowId, isDone: true, code, result };
  });

  return {
    /** Decides on a step and does it as far as it goes now. The same `id` again is the same step. */
    async take(hire, id, step) {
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
    /** Goes on with all that a crash or a refusal left. `status`: the job's. Gives what has to wait still. */
    async goOn(hire, status) {
      const waits = [];
      for (const [id, step] of Object.entries(hire.kept().steps ?? {})) {
        if (step.isDone) continue;
        if (OVER.has(status)) { await finish(hire, id, { code: 'INVALID_STATUS', result: {} }); continue; }
        try {
          const is = await go(hire, id);
          if (!is.isDone) waits.push({ id, what: step.what, code: is.why, laterMs: is.laterMs });
        } catch (e) { waits.push({ id, what: step.what, code: codeOf(e), laterMs: waitOf(e) }); }
      }
      return waits;
    },
    open: (hire) => Object.entries(hire.kept().steps ?? {}).filter(([, s]) => !s.isDone).map(([id, { what, at }]) => ({ id, what, at })),
    ANSWERS,
    /** The same answer where the keys of the hire are lost: without words. */
    async answerWithoutWords({ ref, jobId, action, refundPercent = null, reworkCost = null }) {
      const text = respondText({ ref, action, ts: seconds() });
      await respond({ ref, jobId, action, refundPercent, reworkCost, timestamp: tsOf(text), signature: await sign(text) });
    },
    async withdrawWithoutWords({ ref, jobId }) {
      const ts = seconds();
      await client().request('POST', `/v1/jobs/${jobId}/dispute/withdraw`, { timestamp: ts, signature: await sign(`J41-DISPUTE-WITHDRAW|Job:${ref}|Ts:${ts}`) });
    },
  };
}

module.exports = { createSteps, OVER };
