'use strict';
/**
 * What the lists need of the running dispatcher: hires that it holds back, open disputes, what nobody can order, and Junction41's list of jobs for each of its
 * sovagents. Nothing is asked before somebody looks, and the answers are kept for a minute, because the menu asks often. With many disputes a look asks about some,
 * and the next one goes on from there.
 */
const { unwrapDispute } = require('../dispute-sweep');
const { payUntil, paymentSeen, waitsForPay } = require('../hire-pay');
const { readPages } = require('../job-pages');
const { isLate, promisedIn } = require('../promised-work');
const { listHeldHires } = require('../held-hires');
const { NOT_INVITED, saysNoAt } = require('../not-invited');
const { untrusted } = require('../untrusted');

const KEEP_MS = 60_000;
const AT_ONCE = 5;
/** So many disputes of one sovagent are asked about in one look. Junction41 answers 30 such questions a minute, and one that nobody answers stays open without an end. */
const ASKED_AT_A_LOOK = 20;
/** So many sovagents from whom nobody can order are looked at in one look: each takes the chain and two questions to Junction41. */
const STOPPED_AT_A_LOOK = 20;

/**
 * Of a complaint that waits for its answer, once Junction41 says that the time for that is over. `staysOpen`: the hire was paid and something was delivered, so
 * silence never ends it (rule 7.3). Any other may end by itself: a free one, one without a delivery or whose promised work didn't come, and data that was checked.
 */
function overdueIn(job, answer, d, until, now) {
  const isOver = typeof answer?.deadline_passed === 'boolean' ? answer.deadline_passed : isLate(until, now);
  if (until === null || !isOver) return {};
  const isChecked = Boolean(answer?.check ?? job.sale?.check);
  return { isOverdue: true, endedAt: until, staysOpen: Boolean(job.delivery) && job.payment?.verified === true && Number(job.amount) > 0 && d.outcome !== 'work_missing' && !isChecked };
}

/** Whose time runs in a dispute, and until when. */
const clockOf = (answer) => [answer?.deadline_owner ?? unwrapDispute(answer)?.deadline_owner, answer?.deadline_at ?? unwrapDispute(answer)?.deadline_at ?? null];

/** Of a hire of this buyer: when the seller's time to answer its complaint ended, where that complaint stays open however long they take. Any other dispute: null. */
function unansweredSince(job, answer, now) {
  const d = unwrapDispute(answer);
  const [owner, until] = clockOf(answer);
  if (job.status !== 'disputed' || !d || (d.action ?? 'pending') !== 'pending' || owner === 'buyer' || d.raised_by === job.sellerVerusId) return null;
  const { staysOpen, endedAt } = overdueIn(job, answer, d, until, now);
  return staysOpen ? endedAt : null;
}

/** Until when the owner can pick the buyer of a sealed hire. Then it is declined. */
function untilOf({ code, orderedAt }) {
  const at = code === NOT_INVITED ? saysNoAt(orderedAt, true) : null;
  return at === null ? {} : { until: new Date(at).toISOString() };
}

/**
 * @param {object} o
 * @param {object} o.state - the dispatcher's
 * @param {(agentInfo: object) => Promise<{client: object}>} o.sessionOf
 * @param {() => object|null} [o.book] - the purchases of the local door (door/book.js)
 * @param {(ids: string[]) => Promise<{id: string, canBe: boolean|null, text: string, todo?: string}[]>} [o.hiresNow] - can something be ordered from these now (sealed-hires/can-be-hired.js)?
 */
function createRunning({ state, sessionOf, book = () => null, hiresNow = async () => [], now = Date.now }) {
  const agents = () => (state.agents || []).filter((a) => a?.id);
  const clientOf = async (id) => (await sessionOf(agents().find((a) => a.id === id))).client;
  const jobsOf = async (id, { limit, offset, status, role = 'seller' }) => (await (await clientOf(id)).getMyJobs({ role, limit, offset, ...(status && { status }) }))?.data ?? [];
  const allOf = (id, asked) => readPages((page) => jobsOf(id, { ...asked, ...page }), { pageSize: 100, maxPages: 3 });

  const answered = new Map(); // the sovagent's id -> of each hire: what it was when it was asked about, the answer, and when that was
  /**
   * What Junction41 says about the disputes of these hires, as far as it is known. New and changed ones are asked about at once, the others in their turn: an answer
   * that was given at Junction41 changes nothing in the list of hires.
   */
  async function answersOf(id, client, jobs) {
    const before = answered.get(id) ?? new Map();
    const known = new Map(jobs.map((job) => {
      const is = [job.status, job.timestamps?.updated].join();
      const old = before.get(job.id);
      return [job.id, old?.is === is ? old : { is, answer: null, at: 0 }];
    }));
    answered.set(id, known);
    let why = null;
    for (const [jobId, one] of [...known].sort(([, a], [, b]) => a.at - b.at).slice(0, ASKED_AT_A_LOOK)) {
      one.at = now(); // also one that fails: the next look begins with the others
      try { one.answer = await client.getDispute(jobId); } catch (e) { why = untrusted(e.message, 200); break; }
    }
    const left = [...known.values()].filter((one) => !one.answer).length;
    return { answerOf: (job) => known.get(job.id).answer, why: why ?? (left ? `${left} more are asked about in the next minutes` : null) };
  }

  /**
   * What waits for this sovagent's owner. `is`: 'answer', the buyer disputes a hire and waits for an answer; 'own', the seller did, and it is open; 'late', this seller promised the work again
   * and its time for that is over; 'missing', another one did for a hire of this sovagent's own; 'unanswered', this
   * sovagent complained as the buyer, the seller's time to answer is over, and the complaint stays open. What the owner's programs bought stands in their purchases.
   */
  async function disputesOf(id) {
    const client = await clientOf(id);
    const found = [];
    const notAsked = [];
    const programs = new Set((book()?.list() ?? []).map((p) => p.jobId));
    const selling = await allOf(id, { status: 'disputed,rework' });
    const buying = await allOf(id, { role: 'buyer', status: 'disputed,rework' });
    const bought = buying.jobs.filter((job) => !programs.has(job.id));
    if (selling.hasMore || buying.hasMore) notAsked.push({ what: `older disputes of ${id}`, why: `only the newest ${selling.hasMore ? selling.jobs.length : buying.jobs.length} are read` });
    const { answerOf, why } = await answersOf(id, client, [...selling.jobs, ...bought]);
    if (why) notAsked.push({ what: `the disputes of ${id}`, why });
    const add = (is, job, more) => found.push({ is, jobId: job.id, agentId: id, until: null, since: null, amount: job.amount, currency: job.currency, serviceType: job.serviceType ?? null, buyer: job.buyerVerusId ?? null, seller: job.sellerVerusId ?? null, isSealed: Boolean(job.sealed), ...more });
    const lateSince = (job, d) => {
      const { disputeFrom = null } = promisedIn(job, d);
      return isLate(disputeFrom, now()) ? disputeFrom : null;
    };
    for (const job of selling.jobs) {
      const answer = answerOf(job);
      const d = unwrapDispute(answer);
      const [owner, until] = clockOf(answer);
      if (job.status === 'rework') {
        const late = lateSince(job, { deadline_owner: owner, deadline_at: until });
        if (late) add('late', job, { since: late });
      } else if (d && (d.action ?? 'pending') === 'pending' && owner !== 'buyer') { // else it was answered, or the buyer is to answer
        if (d.raised_by && d.raised_by === job.sellerVerusId && job.sellerVerusId !== job.buyerVerusId) add('own', job, { since: d.created_at ?? null });
        else add('answer', job, { until, since: d.created_at ?? null, ...overdueIn(job, answer, d, until, now()) });
      }
    }
    for (const job of bought) {
      const answer = answerOf(job);
      const late = lateSince(job, answer);
      if (late) add('missing', job, { since: late });
      const since = unansweredSince(job, answer, now());
      if (since) add('unanswered', job, { since });
    }
    return { found, notAsked };
  }

  /** Those from whom nobody can order, by what Junction41 says with every poll or by this dispatcher itself. Nobody else is looked at. Why, and what helps, is looked up anew. */
  async function lookAtOrders() {
    const since = (id) => state.sellerNotices?.ordersSince(id) ?? null;
    const ids = agents().map((a) => a.id).filter((id) => since(id) !== null || state.canTake?.notNow(id).length);
    const is = ids.length ? await hiresNow(ids.slice(0, STOPPED_AT_A_LOOK)) : [];
    const left = ids.length - STOPPED_AT_A_LOOK;
    return {
      items: is.filter((one) => one.canBe === false).map(({ id, text, todo }) => ({ agentId: id, text, todo, since: since(id) })),
      notAsked: [
        ...is.filter((one) => one.canBe === null).map(({ id, text }) => ({ what: `whether ${id} can be ordered from`, why: text })),
        ...(left > 0 ? [{ what: `whether ${left} more can be ordered from`, why: 'all of them: j41-dispatcher doctor' }] : []),
      ],
    };
  }

  const orderOf = ({ id: jobId, ...job }, more) => ({
    jobId, serviceType: job.serviceType ?? null, amount: job.amount, currency: job.currency ?? null, buyer: job.buyerVerusId ?? null, seller: job.sellerVerusId ?? null, since: job.timestamps?.accepted ?? null, until: payUntil(job, now()), ...more,
  });
  /** What this sovagent ordered, its seller has taken and nobody has paid. What the owner's programs order the local door pays. One whose payment is on its way, or fits two orders, isn't paid again: `pay` refuses it too. */
  async function unpaidOf(id) {
    const programs = new Set((book()?.list() ?? []).map((p) => p.jobId));
    const { jobs } = await allOf(id, { role: 'buyer', status: 'accepted' });
    return { found: jobs.filter((job) => waitsForPay(job) && !paymentSeen(job, `hire:${job.id}`) && !programs.has(job.id)).map((job) => orderOf(job, { is: 'ordered', agentId: id })), notAsked: [] };
  }

  /** Asks for each sovagent, some at a time. One that can't be asked hides no other. */
  async function each(what, of) {
    const items = [];
    const notAsked = [];
    const todo = agents().map((a) => a.id);
    await Promise.all(Array.from({ length: AT_ONCE }, async () => {
      for (let id = todo.shift(); id; id = todo.shift()) {
        try {
          const is = await of(id);
          items.push(...is.found);
          notAsked.push(...is.notAsked);
        } catch (e) { notAsked.push({ what: `${what} of ${id}`, why: untrusted(e.message, 200) }); }
      }
    }));
    return { items, notAsked };
  }
  /** What was asked counts for a minute. */
  function kept(look) {
    let last = null;
    return () => {
      if (!last || now() - last.at > KEEP_MS) last = { at: now(), is: look() };
      return last.is;
    };
  }

  const ordered = kept(() => each('the unpaid orders', unpaidOf));

  return {
    /** One that has been away for a while needs somebody, whatever the reason (node-gate.js). */
    node: () => { const s = state.verusNode?.state() ?? null; return s && state.nodeGate?.isAway() ? { ...s, isRed: true } : s; },
    book,
    agentIds: () => agents().map((a) => a.id),
    jobsOf,
    /** Paid ones say so. Those that Junction41 can't read are among them. */
    held: () => [
      ...listHeldHires(state, now()),
      ...(state.sealedHires?.list() ?? []).filter((h) => h.code && !['over', 'elsewhere', 'not_taken', 'declined', 'failed'].includes(h.stage)).map((h) => ({ ...h, sealed: true, since: h.since ? new Date(h.since).toISOString() : null, ...untilOf(h) })),
    ],
    disputes: kept(() => each('the disputes', disputesOf)),
    notOrdered: kept(lookAtOrders),
    /** Computers that stopped before their time was over, in hires that are still open. */
    gone: () => (state.sealedHires?.list() ?? []).filter((h) => h.gone),
    /** Orders that were taken and that nobody has paid: what was ordered from here, and what a computer here is kept for. */
    async unpaid() {
      const { items, notAsked } = await ordered();
      const computers = (state.sealedHires?.keptUnpaid() ?? []).map(({ agentId, job }) => orderOf(job, { is: 'kept', agentId }));
      return { items: [...items, ...computers], notAsked };
    },
  };
}

module.exports = { createRunning, unansweredSince };
