'use strict';
/** What became of an order: `hire` that breaks off has to say whether there is a job. */
const { jobHashOf } = require('./hire-signature');
const { datasetTermsHash } = require('./dataset-terms');
const { mayHaveArrived } = require('./post-outcome');
const { untrusted } = require('./untrusted');

/** When it looks for an order that got no answer: Junction41 may still be at it. */
const LOOKS_MS = [0, 2000, 4000];
const MOST = 100;

/** The newest orders of the identity that `client` is signed in as. */
async function newestOrders(client) {
  const { data } = await client.getMyJobs({ role: 'buyer', limit: MOST });
  return (data || []).map((j) => ({ jobId: j.id, jobHash: j.jobHash, status: j.status, seller: j.sellerVerusId, amount: j.amount, currency: j.currency, createdAt: j.createdAt }));
}

/**
 * From now on `at.ordered` says what became of the order that goes out through this client: false, true (then with `at.jobId`) or
 * 'unknown'. If its answer gets lost, the job is looked for in the buyer's own list, by the hash of what was signed. Found
 * there, it is what createJob returns.
 */
function noteOrder(client, at, { buyer, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  at.ordered = false;
  const create = client.createJob.bind(client);
  async function find(jobHash) {
    for (const ms of LOOKS_MS) {
      await sleep(ms);
      const orders = await newestOrders(client).catch(() => []);
      const it = orders.find((o) => o.jobHash === jobHash);
      if (it) return it.jobId;
    }
    return null;
  }
  client.createJob = async (order) => {
    at.ordered = 'unknown';
    try {
      const job = await create(order);
      Object.assign(at, { ordered: true, jobId: job.id });
      return job;
    } catch (e) {
      if (!mayHaveArrived(e)) { at.ordered = false; throw e; }
      const jobHash = jobHashOf(buyer, order.sellerVerusId, { ...order, datasetTermsHash: order.datasetTerms && datasetTermsHash(order.datasetTerms) });
      const jobId = await find(jobHash);
      if (!jobId) { at.jobHash = jobHash; throw e; }
      Object.assign(at, { ordered: true, jobId });
      return client.getJob(jobId);
    }
  };
}

/** The code and the words for a hire that broke off without a code of its own. */
function brokeOff(at, why, buyerId) {
  const reason = untrusted(why, 300).replace(/\.$/, '');
  if (at.ordered === true) {
    const next = `j41-dispatcher pay ${buyerId} ${at.jobId}`;
    return { code: 'HIRE_NOT_FINISHED', next, message: `Job ${at.jobId} is made, and then it broke off: ${reason}. Don't hire again. This pays it, or finds the payment if there is one: ${next}` };
  }
  if (at.ordered === 'unknown') {
    const next = `j41-dispatcher inspect ${buyerId} --orders`;
    return { code: 'HIRE_UNKNOWN', next, message: `Junction41 gave no answer to this order (${reason}), and the job isn't among your orders now. It may have been made all the same. Nothing was paid. Don't hire again before you have looked: ${next}` };
  }
  if (at.ordered === false) return { code: 'HIRE_NOT_MADE', message: `${reason}. No job was made.` };
  return { code: 'HIRE_FAILED', message: reason }; // data from a catalog: see dataset-sale-buyer.js
}

module.exports = { noteOrder, brokeOff, newestOrders };
