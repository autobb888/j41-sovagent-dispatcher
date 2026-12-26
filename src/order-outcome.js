'use strict';
/** What became of an order: `hire` that breaks off has to say whether there is a job. */
const { hireRef } = require('@junction41/sovagent-sdk/dist/signing/messages.js');
const { jobHashOf } = require('./hire-signature');
const { datasetTermsHash } = require('./dataset-terms');
const { mayHaveArrived } = require('./post-outcome');
const { fateOf } = require('./sealed-hires/junction41');
const { untrusted } = require('./untrusted');

/** When it looks for an order that got no answer: Junction41 may still be at it. */
const LOOKS_MS = [0, 2000, 4000];
const MOST = 100;

/** The newest orders of the identity that `client` is signed in as. */
async function newestOrders(client) {
  const { data } = await client.getMyJobs({ role: 'buyer', limit: MOST });
  return (data || []).map((j) => ({ jobId: j.id, jobHash: j.jobHash, status: j.status, seller: j.sellerVerusId, amount: j.amount, currency: j.currency, createdAt: j.timestamps?.created ?? null }));
}

/**
 * From now on `at.ordered` says what became of the order that goes out through this client: false, true (then with `at.jobId`) or
 * 'unknown'. If its answer gets lost, the job is looked for in the buyer's own list, by the hash of what was signed. Found
 * there, it is what the call returns.
 */
function noteOrder(client, at, { buyer, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  at.ordered ??= false; // of an earlier run with this --request-id it may say more
  async function find(jobHash) {
    for (const ms of LOOKS_MS) {
      await sleep(ms);
      const orders = await newestOrders(client).catch(() => []);
      const it = orders.find((o) => o.jobHash === jobHash);
      if (it) return it.jobId;
    }
    return null;
  }
  const lookedFor = (create, hashOf) => async (order) => {
    at.ordered = 'unknown';
    try {
      const job = await create(order);
      Object.assign(at, { ordered: true, jobId: job.id });
      return job;
    } catch (e) {
      if (!mayHaveArrived(e)) { at.ordered = false; throw e; }
      const jobHash = hashOf(order);
      const jobId = await find(jobHash);
      if (!jobId) { at.jobHash = jobHash; throw e; }
      Object.assign(at, { ordered: true, jobId });
      return client.getJob(jobId);
    }
  };
  client.createJob = lookedFor(client.createJob.bind(client), (order) => jobHashOf(buyer, order.sellerVerusId, { ...order, datasetTermsHash: order.datasetTerms && datasetTermsHash(order.datasetTerms) }));
  if (client.createHireV1) client.createHireV1 = lookedFor(client.createHireV1.bind(client), (order) => hireRef(order.line));
  const seal = client.createSealedHire?.bind(client);
  if (!seal) return;
  client.createSealedHire = async (order) => { // the same bytes again are the same order, so nobody has to look for it
    at.ordered = 'unknown';
    try {
      const job = await seal(order);
      Object.assign(at, { ordered: true, jobId: job.id });
      return job;
    } catch (e) {
      if (fateOf(e) !== 'later') at.ordered = false; // sealed-hires/buyer-order.js drops it then
      throw e;
    }
  };
}

/** An order that was begun by an earlier run with the same --request-id: there is a job, or nobody here knows whether there is one. */
function knownOrder(at, jobId) {
  Object.assign(at, jobId ? { ordered: true, jobId } : { ordered: 'unknown' });
}

/** Before anything else in a run with a --request-id: what is known here of an earlier run with it. */
function earlierRun(at, requests, id) {
  Object.assign(at, { requestId: id, ordered: 'unknown' }); // it stays so where that can't be read
  const doc = requests.read(id);
  if (doc) knownOrder(at, doc.jobId); else at.ordered = false;
}

/** That number belongs to another order than the one that was asked for now. */
function otherOrder(at) {
  delete at.jobId;
  at.ordered = false;
}

/** The code and the words for a hire that broke off without a code of its own. */
function brokeOff(at, why, buyerId) {
  const reason = untrusted(why, 300).replace(/\.$/, '');
  if (at.ordered === true) {
    const next = `j41-dispatcher pay ${buyerId} ${at.jobId}`;
    return { code: 'HIRE_NOT_FINISHED', next, message: `Job ${at.jobId} is made, and then it broke off: ${reason}. Don't hire again. This pays it, or finds the payment if there is one: ${next}` };
  }
  if (at.ordered === 'unknown') {
    if (at.requestId) return { code: 'HIRE_UNKNOWN', retryable: true, message: `Nobody here can tell now whether there is a job for this order (${reason}). This run paid nothing. Run the same command again, with this --request-id: it goes on with the job that is there, or makes it.` };
    const next = `j41-dispatcher inspect ${buyerId} --orders`;
    return { code: 'HIRE_UNKNOWN', next, message: `Junction41 gave no answer to this order (${reason}), and the job isn't among your orders now. It may have been made all the same. Nothing was paid. Don't hire again before you have looked: ${next}` };
  }
  if (at.ordered === false) return { code: 'HIRE_NOT_MADE', message: `${reason}. No job was made.` };
  return { code: 'HIRE_FAILED', message: reason }; // data from a catalog: see dataset-sale-buyer.js
}

module.exports = { noteOrder, knownOrder, earlierRun, otherOrder, brokeOff, newestOrders };
