'use strict';
/**
 * What the buyer of a sealed hire does after it is paid: sends the work back, accepts it, ends the session, asks for more, disputes.
 *
 * The reason goes first, sealed, and then the step itself (steps.js); what was decided is on the disk before any of it goes. Nothing is
 * said or signed for a hire that isn't at the point where the step is possible, and no step follows from something that only Junction41
 * says: work is only accepted when the delivery is there, and a rework only with the price that the seller wrote.
 */
const { randomUUID } = require('node:crypto');
const { buildDispute, hireAmount, jobRef, parseDeliver, parseDispute, parseHireLine } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { STEP_AT, stepAt } = require('@junction41/sovagent-sdk/dist/hires/places.js');
const { buildCompleteMessage, buildDisputeWithdrawMessage, buildReworkAcceptMessage, buildReworkYesV1 } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { HireError, codeOf } = require('./errors');
const { heldError } = require('./look-at');
const { fateOf, partsOf } = require('./junction41');
const { isRented } = require('./kinds');
const { jobPaymentReady } = require('../job-payment');
const { isLate, promisedLine } = require('../promised-work');

/** What is known before anybody says yes to sending this back: null, or why it can't be. */
const whyNotBack = (hire) => (isRented(hire) ? new HireError('SEND_BACK_RENTED') : null);

const NOTE_MAX = 500;
const DAY_MS = 24 * 3600 * 1000;
const minute = (ms) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const tsOf = (text) => Number(/\|Ts:(\d+)(?:\||$)/.exec(text)[1]);

/** The signed words of each step, with the whole number of the hire: so each side can prove later for which hire it was. */
const TEXT = {
  complete: (ref) => (ts) => buildCompleteMessage(ref, ts),
  withdraw: (ref) => (ts) => buildDisputeWithdrawMessage(ref, ts),
  rework_accept: (ref) => (ts) => buildReworkAcceptMessage({ jobHash: ref, timestamp: ts, isSealed: true }),
};

/** Where each step is possible, which is the SDK's rule, and which states say that it counted although the answer to it was lost. */
const PLACES = {
  send_back: { at: STEP_AT.send_back, then: ['accepted', 'in_progress', 'rework'] },
  complete: { at: STEP_AT.complete, then: ['completed'] },
  dispute: { at: STEP_AT.dispute, then: ['disputed'] },
  withdraw: { at: STEP_AT.dispute_withdraw, then: ['resolved_rejected'] },
  rework_accept: { at: STEP_AT.rework_accept, then: ['rework'] },
  cancel: { at: STEP_AT.cancel, then: ['cancelled'] },
  end: { at: STEP_AT.end, then: [] },
  extension: { at: STEP_AT.time, then: [] },
  budget: { at: STEP_AT.budget, then: [] },
};

/**
 * The same for a hire of this kind (kinds.js). A rented computer is `delivered` from the moment it is there until its time is over, and more time is bought while it runs. The seller of
 * a model delivers nothing: its hire is worked on until the buyer ends it.
 */
const statesFor = (what, kind) => {
  if (what === 'extension') return stepAt('time', kind);
  return what === 'complete' && kind === 'model' ? ['in_progress', ...PLACES.complete.at] : PLACES[what].at;
};

/** What is open is a complaint of the seller's own, and nobody has answered it, or they offer the work again: the buyer's takes its place. */
const isTheirsStill = ({ action, by }, seller) => ['pending', 'rework'].includes(action) && by === seller;

/** The steps that createSteps of steps.js doesn't have by itself. */
const buyerDo = (client) => ({ signed, stepOf, viewOf, disputeOf }) => {
  const post = (hire, step, body) => client().request('POST', `/v1/jobs/${hire.jobId}/${step}`, body);
  const once = (what, send, result = () => ({})) => async (hire, id) => {
    let sent;
    try { sent = await send(hire, id); } catch (e) {
      if (fateOf(e) === 'later' || !PLACES[what].then.includes((await viewOf(hire)).status)) throw e;
      if (what === 'dispute' && isTheirsStill(await disputeOf(hire.jobId), hire.facts().to)) throw e;
    }
    return result(hire, id, sent);
  };
  const signedStep = (what, send) => once(what, async (hire, id) => {
    const { text, signature } = await signed(hire, id, TEXT[what](hire.ref));
    await send(hire, { timestamp: tsOf(text), signature });
  });
  /** Of the delivery that counts now: the one before it was looked at already. */
  async function proofOf(hire) {
    const { delivery } = partsOf(await viewOf(hire));
    if (!delivery) throw new HireError('DELIVERY_NONE');
    return hire.proveSale(delivery.text);
  }
  return {
    async send_back(hire, id) {
      const { delivery } = stepOf(hire, id).words.about;
      // Did it count before, and the seller delivered again since? Then this would send back work that nobody has seen.
      const job = await viewOf(hire);
      const isAnother = job.status === 'delivered' && parseDeliver(partsOf(job).delivery?.text ?? '').delivery !== delivery;
      if (!isAnother) await once('send_back', () => post(hire, 'reject-delivery', {}))(hire, id);
      await hire.change((kept) => { kept.sentBack = [...new Set([...(kept.sentBack ?? []), delivery])]; });
      return { delivery };
    },
    complete: signedStep('complete', (hire, { timestamp, signature }) => client().completeJob(hire.jobId, signature, timestamp)),
    dispute: once('dispute', async (hire, id) => {
      const { commit = null } = stepOf(hire, id).isWordless ? {} : await hire.said(id) ?? {};
      const line = await signed(hire, id, (ts) => buildDispute({ ref: hire.ref, reason: commit, ts }), (text) => parseDispute(text).reason === commit);
      return client().disputeSealedHire(hire.jobId, { ...line, ...(stepOf(hire, id).isProven && { proof: await proofOf(hire) }) });
    }, (hire, id, sent) => ({ signature: stepOf(hire, id).line?.signature ?? null, ...(sent?.saleCheck && { saleCheck: sent.saleCheck }) })), // which one it was: a job can have another one later
    withdraw: signedStep('withdraw', (hire, body) => post(hire, 'dispute/withdraw', body)),
    /** To a signed offer a signed yes, which names it and its price. To one of before, or one that was given by phone, the yes of before. */
    async rework_accept(hire, id) {
      const { cost, line = null } = hire.kept().rework;
      if (!line) return signedStep('rework_accept', (_, body) => post(hire, 'dispute/rework-accept', body))(hire, id);
      return once('rework_accept', async () => {
        const { text, signature } = await signed(hire, id, (ts) => buildReworkYesV1({ ref: hire.ref, line, amount: cost, currency: hire.facts().currency, ts }));
        await client().acceptReworkV1(hire.jobId, { text, signature });
      })(hire, id);
    },
    cancel: once('cancel', (hire) => post(hire, 'cancel', {})),
  };
};

/**
 * @param {object} o
 * @param {object} o.me - this sovagent
 * @param {object} o.orders - buyer-order.js
 * @param {object} o.reading - buyer-read.js
 * @param {object} o.steps - createSteps with `more: buyerDo(client)`
 * @param {() => object} o.client
 * @param {(text: string) => Promise<string>} o.sign
 */
function createBuyerSteps({ me, orders, reading, steps, client, sign, now }) {
  /** Is this step possible where the hire stands? `seller`: whose hire it is, by the order that was signed. `kind`: what was hired. */
  async function isAt(what, { id, status, kind }, seller) {
    if (statesFor(what, kind).includes(status)) return true;
    if (what !== 'dispute' || (status !== 'disputed' && status !== 'rework')) return false;
    const is = await steps.disputeOf(id);
    return status === 'disputed' ? isTheirsStill(is, seller) : isLate(is.until, now());
  }
  async function notNow(what, { id, status, sale }) {
    if (what === 'cancel' && status === 'accepted' && sale?.payBy) {
      return new HireError('HIRE_NOT_NOW', { sentence: `The seller has it ready, so this order can't be taken back any more. You don't have to pay for it: without a payment it ends by itself on ${minute(Date.parse(sale.payBy) + DAY_MS)}. Nothing was sent` });
    }
    if (what !== 'dispute' || status !== 'rework') return new HireError('HIRE_NOT_NOW', { why: codeOf({ code: String(status).toUpperCase() }) });
    return new HireError('HIRE_NOT_NOW', { sentence: `${promisedLine((await steps.disputeOf(id)).until, { now: now() })} Nothing was sent` });
  }

  /**
   * The number of this step: the one that waits still, if it says the same, else a new one. One that waits and says something else goes
   * first. It may have counted long ago, with only the answer lost; then this one can follow. `isAfter`: there was such a one.
   */
  async function idFor(hire, what, { words, isProven }) {
    const all = Object.entries(hire.kept().steps ?? {}).filter(([, s]) => s.what === what);
    const [open, was] = all.filter(([, s]) => !s.isDone).at(-1) ?? [];
    if (open && JSON.stringify([was.words, was.isProven]) === JSON.stringify([words, isProven])) return { id: open };
    if (open && !(await steps.take(hire, open, was)).isDone) throw new HireError('HIRE_STEP_BEFORE');
    return { id: `${what}-${all.length + 1}`, isAfter: Boolean(open) };
  }

  /** `check(job)`: what else has to be right before anything of it goes. One that is on its way goes on: whether it counts shows there. */
  async function take(hire, what, step, { id: given, check = async () => {} } = {}) {
    const { id, isAfter } = given ? { id: given } : await idFor(hire, what, step);
    const isOpen = Object.hasOwn(hire.kept().steps ?? {}, id);
    if (!isOpen) {
      const job = await orders.view(hire);
      if (!await isAt(what, { id: hire.jobId, status: job.status, kind: hire.kind }, hire.facts().to)) throw isAfter ? new HireError('HIRE_STEP_BEFORE') : await notNow(what, job);
      if (what !== 'cancel' && !await orders.look(hire, job)) throw new HireError('HIRE_NOT_ACCEPTED');
      await check(job);
    }
    return { id, ...await steps.take(hire, id, { what, ...step }) };
  }
  /** The seller may have taken the hire without anybody here having looked since: then their answer comes first. */
  async function taken(hire) {
    if (!hire.isAccepted) await orders.look(hire, await orders.view(hire));
  }
  const words = (kind, text, about) => {
    if (typeof text !== 'string' || !text.trim()) throw new HireError('HIRE_VALUE', { field: 'reason' });
    return { kind, text, ...(about ? { about } : {}) };
  };

  /**
   * The rework that the seller offers, with the price that they wrote: { cost, line }. `isAsShown`: also where they sent no words, so that the price is
   * only what Junction41 says.
   */
  async function reworkOffer(hire, { isAsShown = false } = {}) {
    const stopped = await reading.catchUp(hire, await orders.view(hire));
    const { action, reworkCost, code, line = null } = await reading.dispute(hire);
    if (action !== 'rework') throw new HireError('HIRE_ANSWER_NONE');
    if (code === 'HIRE_ANSWER_UNPROVEN' && stopped) throw new HireError(stopped); // the answer may be behind what can't be read now
    if (code && !(isAsShown && code === 'HIRE_ANSWER_WORDLESS')) throw new HireError(code);
    return { cost: hireAmount(reworkCost), line };
  }

  /** The job behind a hire whose keys aren't here: it is this buyer's, and its line is the one that they signed. */
  async function bare(jobId) {
    const { data: job } = await client().request('GET', `/v1/jobs/${jobId}`) ?? {};
    let line = null;
    try { line = jobRef(job.hire.text) === job.jobHash ? parseHireLine(job.hire.text) : null; } catch { /* below */ }
    if (!job?.sealed || job.id !== jobId || line?.from !== me.iAddress) throw new HireError('HIRE_VIEW_DIFFERS', { field: 'the order' });
    return { ...job, seller: line.to };
  }
  async function wordless(jobId, what, send) {
    const job = await bare(jobId);
    if (!await isAt(what, job, job.seller)) throw await notNow(what, job);
    await send(job.jobHash, Math.floor(now() / 1000));
    return { isDone: true, isWordless: true, code: null };
  }

  return {
    /** Back to the seller, with a reason. Only the delivery that is there now. */
    async sendBack(hire, text) {
      const not = whyNotBack(hire);
      if (not) throw not;
      const [id, open] = Object.entries(hire.kept().steps ?? {}).find(([, s]) => s.what === 'send_back' && !s.isDone) ?? [];
      const job = await orders.view(hire);
      let { hash } = open && job.status !== 'delivered' ? {} : await reading.delivery(hire, job);
      if (open && hash !== undefined && hash !== open.words.about.delivery && open.words.text === text) {
        await steps.take(hire, id, open); // the same command again, and the seller has delivered since: nobody has read that yet
        throw new HireError('HIRE_STEP_BEFORE');
      }
      if (open) hash ??= open.words.about.delivery;
      return take(hire, 'send_back', { words: words('rejection_reason', text, { delivery: hash }) });
    },
    /** The work is good. Without a delivery that the seller signed and sent there is nothing to accept, except of a model that is used still: that ends the hire. */
    accept: (hire) => take(hire, 'complete', {}, {
      async check(job) {
        await reading.catchUp(hire, job);
        if (hire.kind === 'model' && job.status === 'in_progress') return;
        const d = await reading.delivery(hire, job);
        if (d.code) throw heldError(d); // nobody has read it yet
      },
    }),
    end: (hire, text) => take(hire, 'end', { words: words('end_reason', text) }),
    /** `isProven`, for data or a skill: with it goes the proof of what was ordered and what came, by which Junction41 can check that, and read this one order and its data. */
    dispute: (hire, text, { isProven = false } = {}) => take(hire, 'dispute', { words: words('dispute_reason', text), ...(isProven && { isProven }) }, {
      async check(job) { if (!jobPaymentReady(job)) throw new HireError('HIRE_NOT_NOW', { why: 'NOT_PAID' }); },
    }),
    /** The dispute is taken back. After that this hire can't be disputed again. */
    withdraw: (hire) => take(hire, 'withdraw', {}),
    reworkOffer,
    /** Agrees to the rework that the seller offers. Gives `cost`, which is what may be paid for it. */
    async acceptRework(hire, o) {
      const is = await take(hire, 'rework_accept', {}, {
        check: async () => { await hire.keep({ rework: await reworkOffer(hire, o) }); }, // the bill is held against it
      });
      return { ...is, cost: hire.kept().rework?.cost ?? null };
    },
    /** No to it. Nothing is signed, and no words go with it: the seller answers the dispute again. */
    declineRework: (hire) => client().declineRework(hire.jobId),
    cancel: (hire) => take(hire, 'cancel', {}),
    /** Asks the seller for more work for more money. `id`: the caller's own number for it. Nothing is paid here. */
    askMore: (hire, { what = 'extension', amount, tokens = null, text, id }) => {
      const { currency } = hire.facts();
      const money = { amount: hireAmount(amount), currency };
      return take(hire, what, { ...money, tokens, words: words(`${what}_reason`, text, what === 'extension' ? { ...money, tokens } : { ...money, breakdown: null }) }, {
        id, check: (job) => reading.catchUp(hire, job), // whoever asks without having what the seller wrote last isn't answered by a program
      });
    },

    async say(hire, text, { id = randomUUID() } = {}) {
      await taken(hire);
      return hire.say({ id, kind: 'chat', text });
    },
    async sendFiles(hire, files, { id } = {}) {
      await taken(hire);
      return hire.sendFiles({ id: id ?? randomUUID(), files, isAgain: id === undefined });
    },
    /** The private note for the seller: one for each hire, also after its end. */
    async note(hire, text) {
      if (typeof text !== 'string' || !text.trim()) throw new HireError('HIRE_VALUE', { field: 'private note' });
      if (text.length > NOTE_MAX) throw new HireError('HIRE_NOTE_LONG');
      try { return await hire.say({ id: 'private-note', kind: 'review_note', text }); } catch (e) {
        throw e.code === 'HIRE_ID_USED' ? new HireError('NOTE_EXISTS') : e;
      }
    },

    /** The steps that work where the keys of the hire are lost or somewhere else. The caller has asked the person. */
    withoutKeys: {
      accept: (jobId) => wordless(jobId, 'complete', async (ref, ts) => client().completeJob(jobId, await sign(TEXT.complete(ref)(ts)), ts)),
      async dispute(jobId) {
        return wordless(jobId, 'dispute', async (ref, ts) => {
          const text = buildDispute({ ref, reason: null, ts });
          await client().disputeSealedHire(jobId, { text, signature: await sign(text) });
        });
      },
      cancel: (jobId) => wordless(jobId, 'cancel', async () => { await client().request('POST', `/v1/jobs/${jobId}/cancel`, {}); }),
      withdraw: (jobId) => wordless(jobId, 'withdraw', async (ref, ts) => {
        await client().request('POST', `/v1/jobs/${jobId}/dispute/withdraw`, { timestamp: ts, signature: await sign(TEXT.withdraw(ref)(ts)) });
      }),
    },
  };
}

module.exports = { createBuyerSteps, buyerDo, whyNotBack };
