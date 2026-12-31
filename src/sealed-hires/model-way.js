'use strict';
/**
 * Calls of a model in a sealed hire: what the seller's program does once the order is open and every check of a hire has passed (`ways` in seller.js).
 *
 * The buyer calls the model at the seller's own address (../proxy-handler.js), with a key that the seller's program gives them. When the hire is paid, that door gets the hire's
 * file (../session-allowance.js): whose it is, what was paid, and the prices and limits of the day it was ordered. From then on no call asks Junction41, and what was used
 * is right after a new start too. What is paid for on top is added there.
 *
 * Nothing is delivered at the start: Junction41 closes a hire some time after its delivery, and what the buyer has paid and not used would be gone. The buyer ends it when they
 * have what they wanted. Only a complaint that ends with "I do it again" needs a delivery: that is a message which says that the model answers again.
 */
const { watchUnpaid } = require('../payment-signal');
const { HireError } = require('./errors');
const { satsOf } = require('./order-check');
const { tellUsage } = require('./usage');

/** In these the buyer may call, once it is paid. After a complaint only when both agreed that it goes on. */
const RUNS = new Set(['accepted', 'in_progress', 'paused', 'delivered']);
const LATER_MS = 60_000;
const AGAIN = 'The model answers your calls again, for what is left of what you paid. This hire closes by itself when the time to complain is over, so use it before that.';

const isPrice = (n) => Number.isFinite(n) && n > 0;
/** The models of a listing with what their tokens cost, or null where one has no price: nobody could count its calls. */
function pricesIn({ modelPricing }) {
  const models = (Array.isArray(modelPricing) ? modelPricing : []).map((m) => ({ model: m?.model, inputTokenRate: Number(m?.inputTokenRate), outputTokenRate: Number(m?.outputTokenRate) }));
  return models.length && models.every((m) => typeof m.model === 'string' && m.model && isPrice(m.inputTokenRate) && isPrice(m.outputTokenRate)) ? models : null;
}

/**
 * @param {object} o
 * @param {(agentInfo: object) => Promise<string|null>} o.trouble - why nobody could call this sovagent's model now, as a code
 * @param {(o: {agentId: string, jobId: string, sealed: object, isKnown: boolean}) => {ok: boolean, code?: string}} o.open - writes what the door goes by. `isKnown`: it was written before
 * @param {(o: {agentId: string, jobId: string}) => object} o.close - it is over for good
 * @param {(agentId: string, jobId: string) => {calls: number, input: number, output: number}|null} o.used
 */
const createModelWay = ({ trouble, open, close, used }) => (agentInfo) => ({ published, client, answer, say, stage, due, settle, take }) => {
  const agentId = agentInfo.id;
  const note = (hire, more) => hire.change((kept) => { kept.model = { ...kept.model, ...more }; });

  /** What was paid until now: the order, what came on top of it, and what doing it again cost. A payment that died counts for nothing until it is there again. */
  async function paidFor(hire) {
    const { more = {}, model } = hire.kept();
    const asked = Object.entries(more);
    const paid = asked.length ? new Set((await client().getExtensions(hire.jobId)).filter(({ status }) => status === 'paid').map(({ id }) => id)) : null;
    const all = [hire.facts().amount, ...asked.filter(([id]) => paid.has(id)).map(([, amount]) => amount), ...Object.values(model.again ?? {})];
    return all.reduce((sum, amount) => sum + Number(satsOf(amount)), 0);
  }

  /** The door goes by this from now on. */
  async function write(hire, isOpen) {
    const { model } = hire.kept();
    const { ok, code } = open({
      agentId, jobId: hire.jobId, isKnown: Boolean(model.isWritten),
      sealed: { buyer: hire.facts().from, paidSats: await paidFor(hire), isOpen, models: model.models, limits: model.limits, isOffer: model.isOffer },
    });
    if (!ok) throw new HireError(code === 'SESSION_STATE_MISSING' ? 'HIRE_MODEL_BOOK' : 'HIRE_STEP_LATER', { why: code, laterMs: LATER_MS });
    if (!model.isWritten) await note(hire, { isWritten: true });
  }

  return {
    async begin(hire) {
      if (!hire.kept().signature) {
        const { service, termsHash } = hire.facts();
        const listing = await published.listing(service, { termsHash });
        if (!listing || listing.termsHash !== termsHash) throw new HireError('HIRE_ORDER_TERMS', { laterMs: LATER_MS });
        const models = pricesIn(listing.entry);
        if (!models) throw new HireError('HIRE_MODEL_NO_PRICE', { laterMs: LATER_MS });
        const why = await trouble(agentInfo);
        if (why) throw new HireError('HIRE_MODEL_UNREADY', { why, laterMs: LATER_MS });
        await note(hire, { models, limits: listing.entry.rateLimits ?? {}, isOffer: listing.form === 'offer' });
      }
      await answer(hire); // once the yes is signed it stands
    },

    async goOn(hire, job, { isAsked }) {
      const held = await settle(hire, job, isAsked, async ({ key, step }) => {
        if (step.what === 'more') await hire.change((kept) => { (kept.more ??= {})[key.replace(/^more-/, '')] = step.amount; });
      });
      const isAgain = job.status === 'rework';
      const round = isAgain || RUNS.has(job.status) ? await due(hire, job) : null;
      if (isAgain && round && Number(job.reworkCost) > 0) await hire.change((kept) => { (kept.model.again ??= {})[round.no] = String(job.reworkCost); });
      const { round: last, model } = hire.kept();
      const isOpen = !watchUnpaid(job) && (isAgain ? Boolean(round) : Boolean(last) && RUNS.has(job.status));
      if (last || model.isWritten) await write(hire, isOpen);
      if (isOpen && !model.isOpened) {
        await note(hire, { isOpened: true });
        await client().request('POST', `/v1/jobs/${job.id}/worker-attached`, {}).catch(() => {}); // the calls go on without it
        say(hire, 'paid. Its buyer can call the model.');
      }
      if (isAgain && round) {
        const { isDone, why } = await take(hire, `delivery-${round.no}`, { what: 'delivery', round: round.no, words: { kind: 'delivery', text: AGAIN } });
        if (!isDone) throw new HireError('HIRE_STEP_LATER', { why });
        say(hire, 'its buyer can call the model again.');
      }
      stage(job.id, isOpen ? 'working' : job.status);
      return held;
    },

    async over(hire, job) {
      const { model } = hire.kept();
      if (!model?.isWritten) return;
      if (job.status === 'failed') { await write(hire, false); return; } // its payment died, and can be made once more
      const { ok, code } = close({ agentId, jobId: hire.jobId });
      if (!ok) throw new HireError('HIRE_STEP_LATER', { why: code, laterMs: LATER_MS });
      const { calls = 0, input = 0, output = 0 } = used(agentId, hire.jobId) ?? {};
      await tellUsage(client, hire, { promptTokens: input, completionTokens: output, totalTokens: input + output, llmCalls: calls });
    },
    async came(hire) { say(hire, `the buyer wrote something. Read it: j41-dispatcher sealed show ${hire.jobId}`); },
    no: (code, job) => (code === 'HIRE_ORDER_FORM' && job.serviceType === 'api-endpoint' ? async () => {
      await client().declineJob(job.id, { reason: 'terms_invalid' });
      return { reason: 'terms_invalid' };
    } : null),
  };
};

module.exports = { createModelWay, pricesIn };
