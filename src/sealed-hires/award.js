'use strict';
/**
 * The award of a bounty that this sovagent posted: one sealed hire for each winner (`J41-JOB|v:4`), never one that Junction41 can read. What is
 * ordered stands in the bounty's own signed line, its price and its words, and Junction41 is believed in none of it. For each winner the same is
 * looked at as before every other order: the seller's key from both sources, the listing on the chain, the price (buyer-order.js).
 *
 * All orders are signed before the first goes out, and they go in one request. Each is on this computer before, under a number that is made of the
 * bounty and the application. So the same award again, after a lost answer or a program that ended, sends the same bytes, and Junction41 knows
 * them again: nobody is hired twice. Nothing is paid here. Each hire is paid like every other, once, when its winner has taken it.
 */
const { checkedBountyOrders } = require('@junction41/sovagent-sdk/dist/hires/bounty.js');
const { awardFor, bountyDiffers } = require('@junction41/sovagent-sdk/dist/hires/bounty-line.js');
const { checkedOrderFacts } = require('@junction41/sovagent-sdk/dist/hires/order.js');
const { HIRE_TEXT_MAX } = require('@junction41/sovagent-sdk/dist/sealed-hire/index.js');
const { bountyWords } = require('@junction41/sovagent-sdk/dist/signing/bounty-v1.js');
const { HireError, codeOf, sentenceOf } = require('./errors');
const { agreedOf, checkAgreed } = require('./buyer-order');
const { fateOf, waitOf } = require('./junction41');

/** So many sellers are asked about beside each other. */
const AT_ONCE = 5;
/** These are about one winner: the others can be hired. Every other refusal is about this computer, and holds for all of them. */
const isAboutSeller = (e) => (e instanceof HireError || e?.name === 'SealedHireError') && /^(?:SELLER_|NOT_SEALED$|PAY_NOBODY$|SOVGUARD_OTHER_SIDE$)/.test(e.code);
/** Of a winner, or of the whole award: an order is sealed for a key that the winner's program doesn't have any more. */
const KEY_CHANGED = 'SELLER_KEY_CHANGED';
const idOf = (bounty, applicantId) => `award:${bounty.id}:${applicantId}`;

/**
 * @param {object} o
 * @param {object} o.orders - createOrders of the poster
 * @param {() => object} o.client
 * @param {{iAddress: string}} o.me
 */
function createAward({ orders, client, me }) {
  const forget = (all) => Promise.all(all.map(({ hire, id }) => orders.forget(hire, id)));

  /** The orders `made` go out in one request, as the same bytes each time. Gives who was hired, who wasn't and why, and those of whom nothing was said. */
  async function send(bounty, made) {
    let is;
    try { is = await client().selectBountyClaimants(bounty.id, { orders: made.map(({ applicantId, hire }) => ({ applicantId, ...hire.order() })) }); } catch (e) {
      const why = codeOf(e);
      if (fateOf(e) === 'later' || why === 'HTTP_ERROR') throw new HireError('AWARD_WAITS', { why, laterMs: waitOf(e) ?? undefined });
      await forget(made); // Junction41 looks first whether it has one of them, so it has none
      throw new HireError('AWARD_NOT_TAKEN', { why });
    }
    const left = (is.refused ?? []).filter((r) => made.some((m) => m.applicantId === r.applicantId));
    const hired = [];
    for (const one of is.jobsCreated ?? []) {
      const jobId = one?.id ?? one;
      const job = await client().getJob(jobId).catch(() => null); // `find` knows it again by its order, whenever it is asked for
      const m = made.find(({ hire }) => hire.ref === job?.jobHash);
      if (!m) continue;
      await orders.number(m.hire, job);
      hired.push({ applicantId: m.applicantId, applicant: m.applicant, jobId });
    }
    const gone = made.filter((m) => left.some((r) => r.applicantId === m.applicantId) && !hired.some((h) => h.applicantId === m.applicantId));
    await forget(gone);
    return { hired, left, open: made.filter((m) => !gone.includes(m) && !hired.some((h) => h.applicantId === m.applicantId)) };
  }

  /** What the hire of this winner would be. Throws where they can't be hired for it. */
  async function planFor(bounty, wish, { applicantId, applicant, order }) {
    if (applicant !== wish(applicantId).seller) throw bountyDiffers('an application is somebody else\'s');
    const { service } = checkedOrderFacts(order, applicant);
    const plan = await orders.plan({ requestId: idOf(bounty, applicantId), ...wish(applicantId), service });
    if (!plan.isSealed) throw new HireError('NOT_SEALED');
    return { applicantId, applicant, id: idOf(bounty, applicantId), plan };
  }

  async function plansFor(bounty, wish, applicantIds) {
    const facts = checkedBountyOrders(await client().getBountyOrders(bounty.id, applicantIds), applicantIds);
    if (facts.line !== bounty.line) throw bountyDiffers('its two answers don\'t name the same line');
    const [plans, left] = [[], [...facts.refused]];
    for (let i = 0; i < facts.winners.length; i += AT_ONCE) {
      const some = facts.winners.slice(i, i + AT_ONCE);
      const asked = await Promise.allSettled(some.map((winner) => planFor(bounty, wish, winner)));
      asked.forEach(({ value, reason }, n) => {
        if (value) plans.push(value);
        else if (!isAboutSeller(reason)) throw reason;
        else left.push({ applicantId: some[n].applicantId, applicant: some[n].applicant, code: reason.code, message: sentenceOf(reason) });
      });
    }
    return { plans, left };
  }

  /** Every order is signed before one goes: when one can't be, none has gone. */
  async function signAll(plans) {
    const made = [];
    try { for (const { plan, ...one } of plans) made.push({ ...one, hire: await plan.make() }); } catch (e) { await forget(made); throw e; }
    return made;
  }

  /** `plans` as orders. Where Junction41 doesn't take one because of its winner's key, `left` has that winner too, also where it took none of them. */
  async function sendNew(bounty, plans) {
    try { return await send(bounty, await signAll(plans)); } catch (e) {
      if (e.code !== 'AWARD_NOT_TAKEN' || e.why !== KEY_CHANGED) throw e;
      return { hired: [], left: plans.map(({ applicantId, applicant }) => ({ applicantId, applicant, code: KEY_CHANGED })), open: [] };
    }
  }

  /** Nothing else has changed since these were agreed to. */
  function isAgreed(plans, anew) {
    try { for (const { applicantId, plan } of anew) checkAgreed(agreedOf(plans.find((p) => p.applicantId === applicantId).plan), agreedOf(plan)); } catch { return false; }
    return true;
  }

  /** They are hired. For a winner who has a new key that is read again, looked at like the first time, and they are ordered from once more, once. A person is asked again where more has changed. */
  async function hire(bounty, wish, plans, agree) {
    const is = await sendNew(bounty, plans);
    const isOld = (r) => r.code === KEY_CHANGED;
    const old = is.left.filter(isOld).map((r) => r.applicantId);
    if (!old.length) return is;
    const { plans: anew, left } = await plansFor(bounty, wish, old);
    const others = is.left.filter((r) => !isOld(r));
    if (!anew.length || ((left.length || !isAgreed(plans, anew)) && !await agree({ plans: anew, left }))) return { ...is, left: [...others, ...left] };
    const more = await sendNew(bounty, anew);
    const why = sentenceOf(new HireError(KEY_CHANGED));
    return { hired: [...is.hired, ...more.hired], left: [...others, ...left, ...more.left.map((r) => (isOld(r) ? { ...r, message: why } : r))], open: [...is.open, ...more.open] };
  }

  /** Of this bounty the applications whose order was signed here, and of which Junction41 hasn't said yet that they are hired. */
  const unheardOf = (bounty) => (bounty.applications ?? []).map((a) => a.id).filter((applicantId) => {
    try { const hire = orders.madeAs(idOf(bounty, applicantId)); return Boolean(hire) && !hire.jobId; } catch { return false; } // its keys aren't here: the same order can't go again
  });

  /**
   * @param {object} o
   * @param {string} o.bountyId
   * @param {string[]} o.applicantIds - the ids of the applications
   * @param {(o: {plans: object[], left: object[]}) => Promise<boolean>} o.agree - before anything is signed: who would be hired now, and who can't be and why
   * @returns {Promise<{hired: object[], left: object[], open: object[]}|null>} `hired`: { applicant, jobId, isAgain? }; `left`: { applicant, code, message };
   *   `open`: Junction41 didn't say what became of them. Null: nobody agreed, and nothing was signed
   */
  async function award({ bountyId, applicantIds, agree }) {
    const chosen = [...new Set(applicantIds)];
    const bounty = await client().getBounty(bountyId);
    if (!bounty.line) throw new HireError('BOUNTY_HAS_NO_LINE'); // an order names the bounty by the hash of its line
    if (bountyWords(bounty.title, bounty.description).length > HIRE_TEXT_MAX) throw new HireError('BOUNTY_TOO_LONG');
    const wishes = new Map(chosen.map((applicantId) => {
      const seller = bounty.applications?.find((a) => a.id === applicantId)?.applicant_verus_id;
      const { bountyHash: hash, ...rest } = awardFor(bounty, { from: me.iAddress, to: seller });
      return [applicantId, { seller, ...rest, bounty: hash }];
    }));
    const wish = (applicantId) => wishes.get(applicantId);

    const all = { hired: [], left: [], open: [] };
    const take = (is) => { for (const k of Object.keys(all)) all[k].push(...is[k]); };
    const [before, fresh] = [[], []];
    for (const applicantId of chosen) {
      const [id, { seller: applicant, bounty: hash }] = [idOf(bounty, applicantId), wish(applicantId)];
      const hire = orders.madeAs(id);
      if (!hire) { fresh.push(applicantId); continue; }
      const { to, bountyHash } = hire.facts();
      if (to !== applicant || bountyHash !== hash) throw new HireError('REQUEST_ID_USED');
      if (hire.jobId) all.hired.push({ applicantId, applicant, jobId: hire.jobId, isAgain: true });
      else before.push({ applicantId, applicant, id, hire });
    }
    // Signed by an earlier award that never heard what became of it. They go first and alone, for with others beside them it would be another award.
    if (before.length) {
      try {
        const is = await send(bounty, before);
        const isAnew = ({ code }) => [KEY_CHANGED, 'NOT_AWARDED'].includes(code); // their key is another one by now, or the others of that award were hired, and this place is open
        fresh.push(...is.left.filter(isAnew).map((r) => r.applicantId));
        take({ ...is, hired: is.hired.map((h) => ({ ...h, isAgain: true })), left: is.left.filter((r) => !isAnew(r)) });
      } catch (e) {
        if (e.code !== 'AWARD_NOT_TAKEN' || !['INVALID_TIMESTAMP', KEY_CHANGED].includes(e.why)) throw e;
        fresh.push(...before.map((m) => m.applicantId)); // they never got there, and are too old by now, or for a key that is gone
      }
    }
    if (!fresh.length) return all;

    const { plans, left } = await plansFor(bounty, wish, fresh);
    all.left.push(...left);
    if (!await agree({ plans, left }) || !plans.length) return all.hired.length || all.open.length ? all : null;
    take(await hire(bounty, wish, plans, agree));
    return all;
  }

  return { award, unheardOf };
}

module.exports = { createAward };
