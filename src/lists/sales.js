'use strict';
/**
 * What the sovagents of this computer sold: work, data, GPUs and models, the newest first. It comes from Junction41's list for each
 * sovagent, a page at a time and only when somebody looks. What was paid back comes from the refunds that this dispatcher noted.
 */
const path = require('node:path');
const { readRefundLedger } = require('../refund-ledger');
const { untrusted } = require('../untrusted');

const KIND = { agent: 'work', dataset: 'data', 'gpu-rental': 'gpu', 'api-endpoint': 'model' };
const PAGE = 50;
const MOST = 100; // Junction41 gives no more at once
const AT_ONCE = 5;
/** Its place in the list of a sovagent that has no more. */
const DONE = -1;

const said = (v, most = 80) => (v == null ? null : untrusted(v, most));
const whenOf = (job) => job.timestamps?.created ?? null;

/** What was paid back to each job, by what this dispatcher noted: {jobId: amount}. */
function paidBack(dir) {
  const ledger = readRefundLedger(path.join(dir, 'pending-refunds.json'), path.join(dir, 'refunded-jobs.json'));
  if (!ledger) return null;
  const sums = new Map();
  for (const [key, e] of Object.entries(ledger.entries)) {
    if (e?.status !== 'refunded' && !ledger.refunded.has(key)) continue;
    const jobId = key.startsWith('stranded:') ? e.strandedJobId : e.part?.jobId ?? key;
    if (jobId && Number(e.refundAmount) > 0) sums.set(jobId, (sums.get(jobId) ?? 0) + Number(e.refundAmount));
  }
  return sums;
}

function saleOf(agentId, job, back) {
  const { payment = {} } = job;
  const theirs = back?.get(job.id) ?? (payment.sellerRefund?.status === 'refunded' ? Number(payment.sellerRefund.amount) : 0);
  return {
    key: `sale:${job.id}`, id: job.id, agentId, what: KIND[job.serviceType] ?? 'work', buyer: said(job.buyerVerusId), state: said(job.status, 40), price: job.amount == null ? null : String(job.amount),
    currency: said(job.currency, 40), paid: payment.verified === true, paidBack: theirs > 0 ? String(Number(theirs.toFixed(8))) : null, at: whenOf(job),
  };
}

/** Where the next page begins, for each sovagent. */
const placeOf = (next) => {
  if (!next) return {};
  try {
    const at = JSON.parse(Buffer.from(String(next), 'base64url').toString());
    if (at && typeof at === 'object' && !Array.isArray(at) && Object.values(at).every((n) => Number.isSafeInteger(n) && n >= DONE)) return at;
  } catch { /* below */ }
  throw Object.assign(new Error('`next` is what the page before gave. Leave it out for the first page'), { status: 400 });
};

/**
 * @param {object} o
 * @param {string} o.dir - the dispatcher's folder
 * @param {string[]|null} o.agentIds - null: the dispatcher doesn't run
 * @param {(agentId: string, page: {limit: number, offset: number}) => Promise<object[]>} o.jobsOf - Junction41's list for a sovagent as the seller, the newest first
 * @param {string} [o.since] - a time; none that are older
 * @param {string} [o.next] @param {number} [o.limit]
 * @param {Function} o.addWarnings - as in attention.js: about the buyers
 * @returns {Promise<{items: object[], next: string|null, notAsked: {what: string, why: string}[]}>}
 */
async function collect({ dir, agentIds, jobsOf, since = null, next = null, limit = PAGE, whyNot = 'the dispatcher isn\'t running', addWarnings = async (rows) => rows }) {
  const place = placeOf(next);
  const notAsked = [];
  if (!agentIds) return { items: [], next: null, notAsked: [{ what: 'your sales', why: whyNot }] };
  const from = since === null ? null : Date.parse(since);
  if (Number.isNaN(from)) throw Object.assign(new Error('`since` is a day, such as 2026-12-01'), { status: 400 });
  const many = Math.max(1, Math.min(Number(limit) || PAGE, MOST));
  const back = paidBack(dir);
  if (!back) notAsked.push({ what: 'what was paid back', why: 'the file of the refunds can\'t be read: see `j41-dispatcher refunds list`' });

  const found = [];
  const todo = agentIds.filter((id) => place[id] !== DONE);
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    for (let id = todo.shift(); id; id = todo.shift()) {
      try {
        const jobs = await jobsOf(id, { limit: many, offset: place[id] ?? 0 });
        jobs.forEach((job, i) => {
          if (from === null || !(Date.parse(whenOf(job)) < from)) found.push({ id, i, at: whenOf(job) ?? '', job });
        });
        // Older than `since`, or fewer than asked: nothing comes after these.
        const isLast = jobs.length < many || (from !== null && Date.parse(whenOf(jobs.at(-1))) < from);
        place[id] = { offset: place[id] ?? 0, isLast, given: found.filter((f) => f.id === id).length };
      } catch (e) { // left out of the pages that follow too, or `next` would never end
        notAsked.push({ what: `the sales of ${id}`, why: said(e.message, 200) });
        place[id] = DONE;
      }
    }
  }));
  found.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : a.id === b.id ? a.i - b.i : a.id < b.id ? -1 : 1));
  const shown = found.slice(0, many);
  for (const id of agentIds) {
    if (typeof place[id] !== 'object') continue;
    const { offset, isLast, given } = place[id];
    const taken = shown.filter((f) => f.id === id).length;
    place[id] = isLast && taken === given ? DONE : offset + taken;
  }
  const isMore = agentIds.some((id) => place[id] !== undefined && place[id] !== DONE);
  return { items: await addWarnings(shown.map(({ id, job }) => saleOf(id, job, back)), (s) => s.buyer), next: isMore ? Buffer.from(JSON.stringify(place)).toString('base64url') : null, notAsked };
}

module.exports = { collect, PAGE };
