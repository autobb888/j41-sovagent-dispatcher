'use strict';
/**
 * A rented computer in a sealed hire: what the seller's program does once the order is open and every check of a hire has passed (`ways` in seller.js).
 *
 * The buyer's own public key stands in the order. The computer is started with it when the hire is paid (../rental-worker.js), and what the buyer has to know to
 * get in, where it is, as whom, and the key that it shows, is the delivery: one sealed message. Nothing of it goes to Junction41 readable, or into the log. When it
 * changes, after a restart, one more such message goes out, and the last one counts.
 *
 * More time that is paid for is kept in the hire before the end of the rental moves. So a crash between the two costs the buyer nothing, and adds nothing twice.
 */
const { accessText, readOrderText } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { createHash } = require('node:crypto');
const { periodMinFromTurnaround } = require('../rental-period');
const { HireError, sentenceOf } = require('./errors');
const { codeIn } = require('./rentals');
const { OVER } = require('./steps');

/** In these the buyer has the computer, or gets it. */
const RUNS = new Set(['accepted', 'in_progress', 'rework']);
const LATER_MS = 60_000;

/**
 * @param {object} o
 * @param {(agentInfo: object) => Promise<number>} o.free - how many computers this sovagent could give now
 * @param {(agentInfo: object, job: object, o: {renterKey: string, periodMin: number, price: number}) => Promise<{skipped?: string}|void>} o.start - it is paid: starts it, and
 *   `isRunning` is true afterwards. `skipped`: not now, and why
 * @param {(jobId: string) => boolean} o.isRunning
 * @param {(jobId: string) => Promise<{at: object|string, hostKey: string, user: string}|null>} o.access - how it is reached now; null while nobody may
 * @param {(jobId: string) => boolean} o.isAccessNew - it may be reached in another way than the buyer was told
 * @param {(jobId: string) => void} o.told
 * @param {(jobId: string, more: {id: string, amount: string}) => boolean} o.extend - more time, and false where the computer can't have it any more. The same `id` again adds nothing
 * @param {(jobId: string) => Promise<void>} o.stop
 */
const createComputerWay = ({ free, start, isRunning, access, isAccessNew, told, extend, stop }) => (agentInfo) => ({ sealed, published, client, answer, say, kick, stage, due, settle, take }) => {
  const starting = new Map(); // of those that are being started: { error } once that failed
  const done = new Set(); // of those that wait for no computer and never will again: another kind, over, or they had theirs
  let turn = Promise.resolve(); // two orders that come together aren't both taken for the last computer

  /** How many are taken here and have no computer yet, most because nobody has paid. Junction41 cancels those in the end. */
  async function spokenFor(but) {
    let n = 0;
    for (const { ref, role, jobId } of sealed.list()) {
      if (role !== 'seller' || !jobId || jobId === but || done.has(ref)) continue;
      let its = null;
      try { its = sealed.open(ref); } catch { continue; } // its keys are lost, so it gets no computer
      const { signature, computer } = its?.kind === 'computer' ? its.kept() : {};
      // One without the seller's yes may have it in a moment, so it is looked at again the next time.
      if (its?.kind !== 'computer' || computer?.isDone || OVER.has((await sealed.junction41().job(jobId))?.status)) done.add(ref); else if (signature) n += 1;
    }
    return n;
  }
  const note = (hire, more) => hire.change((kept) => { kept.computer = { ...kept.computer, ...more }; });

  async function begin(hire) {
    if (hire.kept().signature) { await answer(hire); return; } // the yes is signed, so it stands
    const { service, termsHash } = hire.facts();
    const listing = await published.listing(service, { termsHash });
    if (!listing || listing.termsHash !== termsHash) throw new HireError('HIRE_ORDER_TERMS', { laterMs: LATER_MS });
    const periodMin = periodMinFromTurnaround(listing.entry.turnaround);
    if (!periodMin) throw new HireError('HIRE_COMPUTER_NO_TIME', { laterMs: LATER_MS });
    if (await free(agentInfo) <= await spokenFor(hire.jobId)) throw new HireError('HIRE_COMPUTER_TAKEN', { laterMs: LATER_MS });
    await note(hire, { periodMin });
    await answer(hire);
  }

  /** Did somebody pay for this round? Only then a computer is started: for the hire, for one whose first payment died, or for doing it again at a price (`due` has looked at the payment). */
  const isPaidFor = ({ because }, job) => /^paid\b/.test(because) || (because.startsWith('rework') && Number(job.reworkCost) > 0);

  /** It is started beside the rest: a computer takes minutes, and the buyer's messages don't wait for it. */
  function begun(hire, job) {
    const { error } = starting.get(hire.ref) ?? {};
    if (error) { starting.delete(hire.ref); throw error; }
    if (starting.has(hire.ref)) return;
    const { ssh: renterKey } = readOrderText('computer', hire.orderText());
    starting.set(hire.ref, {});
    stage(job.id, 'starting');
    startIt(hire, job, renterKey).then(() => starting.delete(hire.ref), (error) => starting.set(hire.ref, { error })).finally(() => kick(job.id));
  }
  async function startIt(hire, job, renterKey) {
    const { computer: { periodMin } } = hire.kept();
    let is = null;
    try { is = await start(agentInfo, job, { renterKey, periodMin, price: Number(hire.facts().amount) }); } catch (e) {
      // Junction41 keeps the first time that this was said, and tells the buyer once: from then on their money can go back.
      await client().reportWorkerAttachFailed(job.id, 'COMPUTER_NOT_STARTED').catch(() => {});
      throw new HireError('HIRE_COMPUTER_NOT_STARTED', { why: codeIn(e) });
    }
    if (!isRunning(job.id)) throw new HireError('HIRE_COMPUTER_WAITS', { why: is?.skipped, laterMs: LATER_MS });
    await note(hire, { isDone: true });
  }

  /** The buyer gets the way in: as the delivery of this round, and once more where it is another one now. */
  async function tell(hire, round) {
    const is = await access(hire.jobId);
    if (!is) return;
    const text = accessText(is);
    const { access: was = null, steps = {} } = hire.kept();
    const id = round && `delivery-${round.no}`;
    if (round && !Object.hasOwn(steps, id)) {
      await hire.keep({ access: { text, no: was?.no ?? 0 } });
      const { isDone, why } = await take(hire, id, { what: 'delivery', round: round.no, words: { kind: 'delivery', text } });
      if (!isDone) throw new HireError('HIRE_STEP_LATER', { why });
      say(hire, 'the computer runs, and its buyer has the way in.');
    } else if (was && was.text !== text) {
      const no = was.no + 1;
      const { sent, why } = await hire.say({ id: `access-${no}-${createHash('sha256').update(text).digest('hex').slice(0, 8)}`, kind: 'delivery', text, about: { manifest: null } });
      if (!sent) throw new HireError('HIRE_STEP_LATER', { why });
      await hire.keep({ access: { text, no } });
      say(hire, 'the computer is reached in another way now, and its buyer was told.');
    }
    told(hire.jobId);
  }

  /**
   * What was paid for on top is in the time of the computer that runs now: each part once, also in one that had to be started anew. A payment that died meanwhile counts
   * for nothing, and again once it is there. Gives what the owner has to see, or null.
   */
  async function addTime(hire) {
    const more = Object.entries(hire.kept().more ?? {});
    if (!more.length) return null;
    const paid = new Set((await client().getExtensions(hire.jobId)).filter(({ status }) => status === 'paid').map(({ id }) => id));
    return more.filter(([id]) => paid.has(id)).map(([id, amount]) => extend(hire.jobId, { id, amount })).every(Boolean) ? null : new HireError('HIRE_COMPUTER_NO_MORE');
  }

  return {
    begin(hire) {
      const its = turn.then(() => begin(hire));
      turn = its.catch(() => {});
      return its;
    },
    async goOn(hire, job, { isAsked }) {
      const held = await settle(hire, job, isAsked, async ({ key, step }) => {
        if (step.what === 'more') await hire.change((kept) => { (kept.more ??= {})[key.replace(/^more-/, '')] = step.amount; });
      });
      const isOn = isRunning(job.id);
      const round = RUNS.has(job.status) ? await due(hire, job) : null;
      if (round && !isOn) {
        if (isPaidFor(round, job)) begun(hire, job);
        else if (hire.kept().computer.toldOver !== round.no) {
          await note(hire, { toldOver: round.no });
          say(hire, sentenceOf(new HireError('HIRE_COMPUTER_OVER')));
        }
      }
      let late = null;
      if (isOn) {
        if (round || isAccessNew(job.id)) await tell(hire, round);
        late = await addTime(hire);
        stage(job.id, 'working');
      } else if (!round) stage(job.id, job.status);
      return held ?? late;
    },
    async over(hire, job) {
      await stop(job.id);
      starting.delete(hire.ref);
      await note(hire, { isDone: true });
    },
    async came(hire) { say(hire, `the buyer wrote something. Read it: j41-dispatcher sealed show ${hire.jobId}`); },
    no: (code, job) => (code === 'HIRE_ORDER_FORM' && job.serviceType === 'gpu-rental' ? async () => {
      await client().declineJob(job.id, { reason: 'terms_invalid' });
      return { reason: 'terms_invalid' };
    } : null),
  };
};

module.exports = { createComputerWay };
