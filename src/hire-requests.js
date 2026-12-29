'use strict';
/**
 * `--request-id`: a program's own number for an order, so that the same command again makes no second hire. What was ordered with it
 * is written down before anybody hears of the order, in <sovagent>/hire-requests/, one small file for each number.
 */
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { ifThere, makeFolder, ownTmp, replace } = require('./disk-files');
const { holdFile } = require('./file-lock');

const ID = /^[\x21-\x7e]{1,200}$/;
/** Sealing an order and asking the chain about its seller takes seconds. */
const WAIT_MS = 30_000;

const no = (code, message) => Object.assign(new Error(`${code}: ${message}`), { code });

/** @param {string} agentDir - the sovagent's own folder */
function createRequests(agentDir) {
  const root = path.join(agentDir, 'hire-requests');
  const fileOf = (id) => path.join(root, `${createHash('sha256').update(id).digest('hex')}.json`);
  return {
    isId: (id) => ID.test(String(id)),
    /** What was written down for this number, or null. Throws where that can't be read: then nobody knows whether there was an order. */
    read(id) {
      const text = ifThere(() => fs.readFileSync(fileOf(id), 'utf8'));
      if (text === null) return null;
      let doc = null;
      try { doc = JSON.parse(text); } catch { /* below */ }
      if (doc?.v !== 1) throw no('REQUESTS_DAMAGED', 'What was ordered with this --request-id can\'t be read. Nothing was ordered now.');
      return doc;
    },
    write: (id, doc) => replace(fileOf(id), JSON.stringify({ v: 1, ...doc }), { tmp: ownTmp(fileOf(id)) }),
    remove: (id) => fs.rmSync(fileOf(id), { force: true }),
    /** One program at a time orders with this number. */
    async hold(id, work) {
      makeFolder(root);
      const letGo = await holdFile(`${fileOf(id)}.lock`, { timeoutMs: WAIT_MS, staleMs: 2000 });
      if (!letGo) throw no('HIRE_BUSY', 'Another program orders with this --request-id just now.');
      try { return await work(); } finally { letGo(); }
    },
  };
}

/** Junction41 took nothing, and won't. */
const isRefused = (e) => { const status = Number(e?.statusCode); return status >= 400 && status < 500 && ![401, 408, 429].includes(status); };

/**
 * An order that Junction41 can read, of a computer or a model, made once for each number. A sealed one has its own way (sealed-hires/buyer-order.js): its bytes are
 * the same each time, and Junction41 knows them again.
 *
 * Here it doesn't, so before the first try it is written down which jobs this buyer had. After a program that ended in between, a new
 * job with just these terms is the one that was made.
 * @param {object} requests - createRequests
 * @param {object} o
 * @param {string} o.id
 * @param {{sellerVerusId: string, serviceId: string, amount: number, currency: string, description: string}} o.wish
 * @param {() => Promise<object[]>} o.mine - the newest jobs of this buyer
 * @param {(jobId: string) => Promise<object>} o.getJob
 * @param {(() => Promise<object>)|null} o.create - null: it only looks for the one that was ordered. If there is none it gives null, and the number is free
 * @param {(jobId: string|null) => void} [o.onKnown] - an earlier run ordered with this number: the job, or null where it ended before it knew
 * @returns {Promise<{job: object, isAgain: boolean}>}
 */
async function orderOnce(requests, { id, wish, mine, getJob, create, onKnown = () => {} }) {
  const order = createHash('sha256').update(JSON.stringify(wish)).digest('hex'); // its text isn't kept here
  return requests.hold(id, async () => {
    const doc = requests.read(id);
    if (doc && doc.order !== order) throw no('REQUEST_ID_USED', 'This --request-id was used for another order. Nothing was ordered.');
    if (doc?.jobId) onKnown(doc.jobId);
    if (doc?.jobId) return { job: await getJob(doc.jobId), isAgain: true };
    if (doc) onKnown(null);
    const jobs = await mine();
    const isIt = (j) => !doc.before.includes(j.id) && j.sellerVerusId === wish.sellerVerusId && Number(j.amount) === wish.amount && j.currency === wish.currency
      && (j.serviceId ?? null) === wish.serviceId && (j.description ?? wish.description) === wish.description;
    const made = doc && jobs.find(isIt);
    if (!made && !create) {
      if (doc) requests.remove(id);
      return null;
    }
    if (!doc) requests.write(id, { order, before: jobs.map((j) => j.id) });
    let job = made;
    try { job ??= await create(); } catch (e) {
      if (isRefused(e)) requests.remove(id);
      throw e;
    }
    requests.write(id, { order, jobId: job.id });
    return { job: made ? await getJob(job.id) : job, isAgain: Boolean(made) };
  });
}

module.exports = { createRequests, orderOnce };
