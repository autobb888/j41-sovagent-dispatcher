'use strict';
/**
 * One sovagent's sealed hires, as the buyer. The commands, the running dispatcher and other programs on this computer all call these
 * functions. What they give is plain data or a hire (hire.js), and what they refuse is a HireError with a fixed code.
 *
 *   plan(wish) → order()          asks the seller's two sources, then orders (buyer-order.js)
 *   award({ bountyId, … })        the award of a bounty of this sovagent's: a hire for each winner (award.js)
 *   find(jobId, job), view(hire)  the hire behind a job, and its job as it is now
 *   payable(hire)                 the look at everything before money goes; `paying(hire)` is Junction41's client with that in it
 *   state(hire, job)              how it stands: accepted, delivered, asked, disputed, lost (buyer-read.js)
 *   delivery, dispute, catchUp    one of these, with its words
 *   wayIn(hire)                   how a rented computer is reached now
 *   relayOf(hire)                 only where the relay lets its buyer in now
 *   say, sendFiles, note          (buyer-steps.js)
 *   sendBack, accept, end, dispute…, withdraw, acceptRework, cancel, askMore, agree
 *   withoutKeys                   what is left where the hire's keys are gone
 *   handlers, goOn                for the running dispatcher: what comes, and what waits
 */
const { createKeyChecker, j41Source } = require('../access-contract-keycheck');
const { createRequests } = require('../hire-requests');
const { createSealedBuyerSigner } = require('../sign-broker');
const { createAsks } = require('./asks');
const { createAward } = require('./award');
const { createOrders } = require('./buyer-order');
const { createReading } = require('./buyer-read');
const { buyerDo, createBuyerSteps } = require('./buyer-steps');
const { HireError, codeOf, sentenceOf } = require('./errors');
const { isAmount } = require('./order-check');
const { createKnownSellers, createSellerSays } = require('./seller-says');
const { createSteps } = require('./steps');
const { createWayIn } = require('./way-in');

/** In these the seller may have delivered, and the buyer hasn't said that they want it done anew. */
const DELIVERED = new Set(['delivered', 'disputed', 'completed', 'resolved', 'resolved_rejected']);

/** @param {object} o - see createOrders; also `log` */
function createBuyer(o) {
  const { sealed, client, sign, checkSigned, log, now = Date.now } = o;
  const { me } = sealed;
  const orders = createOrders(o);
  const steps = createSteps({ client, sign, now, more: buyerDo(client) });
  const asks = createAsks({ client, sign, checkSigned, now, mayExtend: () => 'no' });
  const reading = createReading({ me, orders, asks, steps, checkSigned, sovguard: o.sovguard, log });
  const { dispute: open, ...does } = createBuyerSteps({ me, orders, reading, steps, client, sign, now });
  const told = new Map(); // hire -> what was said of it last
  const brought = new Map(); // hire -> how it stood when the files of its delivery were fetched, or 'now'

  /** The files of a delivery come here by themselves, sealed: Junction41 deletes them some days after the end, and the hire may end without the buyer. */
  async function bringFiles(hire, job) {
    const at = `${job.status} ${job.sealed.last}`;
    if (hire.kind === 'data' || !DELIVERED.has(job.status) || !hire.isAccepted || ['now', at].includes(brought.get(hire.ref))) return;
    brought.set(hire.ref, 'now');
    let is = null;
    try {
      const count = await hire.bringHere(await reading.deliveredFiles(hire, await orders.view(hire)));
      if (count) log(`[HIRE] ${job.id} (bought by ${me.id}): the files of the delivery are here, sealed as they came. Open them: j41-dispatcher artifacts ${me.id} ${job.id} --out <folder>`);
      is = at;
    } catch (e) {
      if (codeOf(e) === 'HIRE_FILE_ABSENT') is = at; // asking again brings nothing
      if (codeOf(e) !== 'HIRE_BUSY') throw e;
    } finally { if (is) brought.set(hire.ref, is); else brought.delete(hire.ref); }
  }

  /** Is the bill for a rework the one that was agreed to? */
  function checkRework(hire, { reworkInvoice: bill }) {
    if (bill && !(hire.kept().rework?.cost && isAmount(bill.amount, hire.kept().rework.cost))) throw new HireError('HIRE_AMOUNT_DIFFERS');
  }

  /**
   * Junction41's client for the ways of paying that every hire goes. Each look at this job is the look before money goes, and a request for
   * more goes with its reason in the hire. `text` is that reason, `id` the caller's number for it.
   */
  const paying = (hire, { text, tokens = null, id } = {}) => new Proxy(client(), {
    get(is, name) {
      if (name === 'getJob') return async (jobId) => {
        if (jobId !== hire.jobId) throw new HireError('HIRE_OTHER_JOB');
        const job = await orders.payable(hire);
        checkRework(hire, job);
        return job;
      };
      // One from here that isn't known here was asked for by somebody else.
      if (name === 'getExtensions') return async (jobId) => {
        const mine = Object.values(hire.kept().steps ?? {}).map((s) => s.rowId);
        return (await is.getExtensions(jobId)).filter((r) => r?.requester !== me.iAddress || mine.includes(r.id));
      };
      if (name === 'requestExtension') return async (jobId, amount) => {
        const asked = await does.askMore(hire, { amount, tokens, text, id });
        if (!asked.isDone) throw new HireError('HIRE_STEP_LATER', { why: asked.why, laterMs: asked.laterMs ?? undefined });
        return { id: asked.rowId, amount: String(amount), status: 'pending' };
      };
      const value = Reflect.get(is, name, is);
      return typeof value === 'function' ? value.bind(is) : value;
    },
  });

  return {
    me,
    sealed,
    ...orders,
    ...createAward({ orders, client, me }),
    ...reading,
    ...does,
    openDispute: open,
    /** How a rented computer is reached now, with the files for `ssh` (way-in.js). */
    ...createWayIn({ orders, reading, client, now }),
    paying,
    sovguard: o.sovguard,
    /** The extension that was asked for with this number of the caller's, or null. */
    askedAs: (hire, id) => hire.kept().steps?.[id]?.rowId ?? null,
    asks: (hire) => asks.open(hire),
    /** Yes to what the seller asks for. Gives what is paid for it, see asks.js. */
    agree: (hire, rowId) => asks.agree(hire, rowId),
    /** No to it. */
    decline: (hire, rowId) => asks.decide(hire, rowId, false),
    waiting: (hire) => steps.open(hire),

    /** A job of a list: what waits here goes on, and the seller's answer is checked as soon as it is there. */
    async goOn(job) {
      if (!job?.sealed || job.buyerVerusId !== me.iAddress || typeof job.jobHash !== 'string') return;
      let is = null;
      try {
        const hire = await orders.find(job.id, job);
        if (!hire) return;
        if (!hire.isAccepted && job.sealed.accepted) await orders.look(hire, await orders.view(hire));
        await steps.goOn(hire, job.status);
        await bringFiles(hire, job);
      } catch (e) { is = e; }
      const code = is && codeOf(is);
      if (code && code !== told.get(job.jobHash)) log(`[HIRE] ${job.id} (bought by ${me.id}) ${code}: ${sentenceOf(is)}`);
      told.set(job.jobHash, code);
    },
  };
}

/**
 * The buyer of one sovagent, over its folder.
 * @param {object} o
 * @param {object} o.sealed - createSealedHires of this sovagent
 * @param {object} o.key - its key (sign-broker.js)
 * @param {string} o.dir - its folder
 * @param {() => object} o.node - the Verus node of [chain]
 * @param {string} o.sellersIn - the dispatcher's folder: who takes sealed hires is known for all of its sovagents
 * @param {object} o.sovguard - sovguard.js, for this sovagent
 */
function buyerFor({ sealed, key, dir, network, node, client, checkSigned, sellersIn, noteSeller, sovguard, log, now }) {
  const known = createKnownSellers({ dir: sellersIn });
  const checkerFor = (state) => createKeyChecker({ j41: j41Source(client()), chainvue: node(), client: client(), state, network, now: () => Math.floor(now() / 1000) });
  return createBuyer({
    sealed, client, checkSigned, sovguard, noteSeller, log, now, requests: createRequests(dir), sign: createSealedBuyerSigner({ key, buyer: sealed.me.iAddress }).signMessage,
    sellerSays: createSellerSays({ network, node, client, known, checkerFor, now }),
  });
}

module.exports = { createBuyer, buyerFor };
