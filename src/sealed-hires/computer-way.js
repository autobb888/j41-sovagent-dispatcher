'use strict';
/**
 * A rented computer in a sealed hire: what the seller's program does once the order is open and every check of a hire has passed (`ways` in seller.js).
 *
 * The buyer's own public key stands in the order. The computer is started with it when the hire is paid (../rental-worker.js), and what the buyer has to know to
 * get in, where it is, as whom, and the key that it shows, is the delivery: one sealed message. Nothing of it goes to Junction41 readable, or into the log. When it
 * changes, after a restart, one more such message goes out, and the last one counts.
 *
 * More time that is paid for is kept in the hire before the end of the rental moves. So a crash between the two costs the buyer nothing, and adds nothing twice.
 * How long a computer stays after its time while more was agreed to: ../rental-end.js. Where it is gone all the same and that is paid, no other one is started, and both sides hear it once.
 *
 * A computer can be gone before its time: its machine stopped, or this program doesn't find it any more after a new start. No other one is started by itself either, and
 * both sides hear it once.
 */
const { accessText, readOrderText } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { createHash } = require('node:crypto');
const { periodMinFromTurnaround } = require('../rental-period');
const { givesTime } = require('../rental-end');
const { rentalExtensionGrant } = require('../rental-job');
const { partOf } = require('../work-payment-check');
const { HireError, codeOf, sentenceOf } = require('./errors');
const { codeIn } = require('./rentals');
const { OVER } = require('./steps');

/** In these the buyer has the computer, or gets it. */
const RUNS = new Set(['accepted', 'in_progress', 'rework']);
const LATER_MS = 60_000;
const inUtc = (ms) => `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const GONE = (ends) => `This computer is gone before its time was over: you had paid for it until ${inUtc(ends)}. Its machine stopped, and no other one is started by itself. You can ask for money back: write here, or open a dispute while the hire is still open.`;
const BACK = 'All of it goes back to you once the seller says yes: it stands in their list of refunds, and you don\'t have to ask for it. If it doesn\'t come, write here';
const PAID_LATE = (amount, currency) => `You paid ${amount} ${currency} for more time, and no time could be given for it, because there is no computer for this hire any more. No other one is started by itself. ${BACK}, or open a dispute while the hire is still open.`;
const PAID_UNSEEN = (amount, currency) => `You paid ${amount} ${currency} for more time, and no time could be given for it: this program can't see that payment yet, and the computer was taken back at the end that it had. No other one is started by itself. Once the payment shows, all of it can go back to you: it stands in the seller's list of refunds, and you don't have to ask for it. If it doesn't come, write here, or open a dispute while the hire is still open.`;
const PAID_SHORT = (paid, { amount, currency }) => `You paid ${paid} ${currency} for more time, and no time could be given for it: it buys no whole period. One period of this computer costs ${amount} ${currency}. Your computer runs on until the end that it had. ${BACK}.`;
/** Does this buy more time? Only whole periods are sold, each at the price of the hire. */
const buysTime = (hire, amount) => Boolean(rentalExtensionGrant({ amount, periodAmount: hire.facts().amount, periodMin: 1 }));

/**
 * @param {object} o
 * @param {(agentInfo: object) => Promise<number>} o.free - how many computers this sovagent could give now
 * @param {(agentInfo: object, job: object, o: {renterKey: string, periodMin: number, price: number}) => Promise<{skipped?: string}|void>} o.start - it is paid: starts it, and
 *   `isRunning` is true afterwards. `skipped`: not now, and why
 * @param {(jobId: string) => boolean} o.isRunning
 * @param {(jobId: string) => Promise<{at: object|string, hostKey: string, user: string}|null>} o.access - how it is reached now; null while nobody may
 * @param {(jobId: string) => boolean} o.isAccessNew - it may be reached in another way than the buyer was told
 * @param {(jobId: string) => void} o.told
 * @param {(jobId: string, at: number) => void} o.delivered - Junction41 took its delivery then: its time counts from there. Again: nothing more
 * @param {(jobId: string, more: {id: string, amount: string}) => boolean} o.extend - more time, and false where the computer can't have it any more. The same `id` again adds nothing
 * @param {(jobId: string, id: string) => boolean} o.isAdded - that time is in the lease, also in one that is over
 * @param {(jobId: string) => boolean} o.isGone - there is certainly no computer for this hire, and `endsAt(jobId)`: when its time ends or ended, null where nobody knows that any more
 * @param {(jobId: string) => Promise<void>} o.stop
 * @param {(agentInfo: object, jobId: string, part: object, why: string) => void} o.giveBack - puts what was paid for this part of a hire into the owner's list of refunds. Again for the same one: nothing more
 */
const createComputerWay = ({ free, start, isRunning, access, isAccessNew, told, delivered, extend, isAdded, isGone, endsAt, stop, giveBack }) => (agentInfo) => ({ sealed, published, client, now, answer, say, kick, again, stage, due, settle, unseen, take }) => {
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
    await note(hire, { isDone: true, gone: null });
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

  /** A message of this program to the buyer, once under each `id`. It is kept, and goes when it can. Where it never can, the owner still has to hear the rest. */
  const tellBuyer = (hire, id, text) => hire.say({ id, kind: 'chat', text }).catch((e) => say(hire, `${codeOf(e)}: its buyer couldn't be told what comes next here.`));

  /**
   * What was paid for on top is in the time of the computer that runs now: each part once, also in one that had to be started anew. A payment that died meanwhile counts
   * for nothing, and again once it is there. Gives what the owner has to see, or null.
   */
  async function addTime(hire) {
    const { computer: { added = [] } } = hire.kept();
    const open = openParts(hire);
    if (!open.length) return null;
    const paid = await paidParts(hire);
    const has = open.filter(([id, amount]) => paid.has(id) && extend(hire.jobId, { id, amount })).map(([id]) => id);
    if (String(has) !== String(added)) await note(hire, { added: has });
    const isLeft = ([id]) => paid.has(id) && !has.includes(id);
    for (const [id, amount] of open.filter((part) => isLeft(part) && !buysTime(hire, part[1]))) {
      await tellForNothing(hire, partOf('more', paid.get(id), { price: amount }), PAID_SHORT(amount, hire.facts()), 'HIRE_COMPUTER_PAID_SHORT', `the buyer paid ${amount} ${hire.facts().currency} for more time, and that buys no whole period`);
    }
    return openParts(hire).some(isLeft) ? new HireError('HIRE_COMPUTER_NO_MORE', { laterMs: LATER_MS }) : null;
  }
  /** What was paid for on top, without what was told already as paid for nothing. */
  const openParts = (hire) => Object.entries(hire.kept().more ?? {}).filter(([id]) => !hire.kept().computer.late?.includes(id));
  const paidParts = async (hire) => new Map((await client().getExtensions(hire.jobId)).filter(({ status }) => status === 'paid').map((row) => [row.id, row]));
  const hasTime = (hire, id) => hire.kept().computer.added?.includes(id) || isAdded(hire.jobId, id);

  /** What was paid for on top, and counts, and there was no computer any more to give time on. */
  async function tellLate(hire) {
    const open = openParts(hire).filter(([id]) => !hasTime(hire, id));
    if (!open.length) return;
    const paid = await paidParts(hire);
    for (const [id, amount] of open.filter(([id]) => paid.has(id))) {
      const { currency } = hire.facts();
      await tellForNothing(hire, partOf('more', paid.get(id), { price: amount }), PAID_LATE(amount, currency), 'HIRE_COMPUTER_PAID_LATE', `the buyer paid ${amount} ${currency} for more time, and there is no computer for this hire any more to give it on`);
    }
  }
  /** More time was paid for that can't be given. Both sides hear it once, it isn't tried again, and the money is on the owner's list to go back. */
  async function tellForNothing(hire, part, words, code, what) {
    await tellBuyer(hire, `late-${part.id}`, words);
    giveBack(agentInfo, hire.jobId, part, `${what}, so no time came of it`);
    say(hire, `${code}: ${what}. ${sentenceOf(new HireError(code))}`);
    await note(hire, { late: [...hire.kept().computer.late ?? [], part.id] });
  }
  /** Junction41 calls it paid, the Verus node here doesn't show the payment, and the computer is gone. So it can't begin any more, also once the node does. */
  async function tellUnseen(hire) {
    const { currency } = hire.facts();
    for (const part of unseen(hire).filter(({ id }) => !hire.kept().computer.late?.includes(id) && !hasTime(hire, id))) {
      await tellForNothing(hire, part, PAID_UNSEEN(part.price, currency), 'HIRE_COMPUTER_PAID_UNSEEN', `Junction41 says that the buyer paid ${part.price} ${currency} for more time, your Verus node doesn't show that payment, and there is no computer for this hire any more`);
    }
  }

  /** After a new start this is all that is known of one that is gone. */
  async function noteEnd(hire) {
    const until = endsAt(hire.jobId);
    if (until && until !== hire.kept().computer.until) await note(hire, { until });
  }

  /** It is gone, and its time isn't over. */
  async function tellGone(hire, ends) {
    if (!hire.kept().computer.gone) await note(hire, { gone: { id: `gone-${hire.kept().round?.no ?? 0}`, ends, isTold: false } }); // the words stay the same, whenever they go out
    const { gone } = hire.kept().computer;
    if (gone.isTold) return;
    await tellBuyer(hire, gone.id, GONE(gone.ends));
    say(hire, `HIRE_COMPUTER_GONE: ${sentenceOf(new HireError('HIRE_COMPUTER_GONE'))}`);
    await note(hire, { gone: { ...gone, isTold: true } });
  }

  /** The hire had its computer, and has none now. */
  async function afterIt(hire) {
    const { computer: { until } } = hire.kept();
    if (!until) return; // no version that writes down what it added has seen it run
    if (!isGone(hire.jobId)) { // this program is just starting, and may take it up again
      if (until > now() || openParts(hire).length) again(hire.jobId, LATER_MS);
      return;
    }
    const ends = endsAt(hire.jobId) ?? until;
    if (ends > now()) await tellGone(hire, ends);
    await tellLate(hire);
    await tellUnseen(hire);
  }
  /** Did it have one that nobody has to pay for once more first? */
  const hadOne = ({ round, failedIn, computer }) => Boolean(computer?.isDone) && !(round && failedIn === round.no);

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
      const isComing = Boolean(round) && !isOn && isPaidFor(round, job);
      if (round && !isOn) {
        if (isComing) begun(hire, job);
        else if (hire.kept().computer.toldOver !== round.no) {
          await note(hire, { toldOver: round.no });
          say(hire, sentenceOf(new HireError('HIRE_COMPUTER_OVER')));
        }
      }
      let late = null;
      if (isOn) {
        await noteEnd(hire);
        if (round || isAccessNew(job.id)) await tell(hire, round);
        delivered(job.id, hire.kept().delivery?.at);
        late = givesTime(job.status) ? await addTime(hire) : null;
        await noteEnd(hire);
        stage(job.id, 'working');
      } else if (!round) stage(job.id, job.status);
      if (!isOn && !isComing && hadOne(hire.kept())) await afterIt(hire);
      return held ?? late;
    },
    async over(hire, job) {
      await stop(job.id);
      starting.delete(hire.ref);
      await note(hire, { isDone: true });
    },
    /** Why also the owner can't agree to this: the code, or null. */
    whyNever: (hire, { what, amount }) => (what === 'extension' && !buysTime(hire, amount) ? 'HIRE_COMPUTER_NO_PERIOD' : null),
    async came(hire) { say(hire, `the buyer wrote something. Read it: j41-dispatcher sealed show ${hire.jobId}`); },
    no: (code, job) => (code === 'HIRE_ORDER_FORM' && job.serviceType === 'gpu-rental' ? async () => {
      await client().declineJob(job.id, { reason: 'terms_invalid' });
      return { reason: 'terms_invalid' };
    } : null),
  };
};

module.exports = { createComputerWay };
