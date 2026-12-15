'use strict';
/**
 * Fix batch W3 (fix round 1, 4): which transactions paid for jobs.
 *
 * Junction41 can name a real payment of the buyer, made for a job, as late money of an access contract. The node shows
 * such a payment, so before a contract refund is sent it is looked for here (contract-refund-check.js). Noted are the
 * transactions in every job and extension this dispatcher reads from Junction41: a job's payment and its fee, a payment
 * seen and not confirmed yet, and those of extensions. (Junction41 does not tell a seller the transaction that paid to wake a
 * paused job, once the job is awake.)
 *
 * One file per month, <dispatcher dir>/job-payments/YYYY-MM.txt, with a line `<txid> <job id>`: only ever appended to, and
 * read only when a contract refund is checked, from the month of the contract on.
 */
const fs = require('fs');
const path = require('path');
const { DISPATCHER_DIR } = require('./refund-ledger');

const DIR = path.join(DISPATCHER_DIR, 'job-payments');
const HEX64 = /^[0-9a-f]{64}$/i;
const LINE = /^([0-9a-f]{64}) (\S{1,64})$/;
const MONTH = /^(\d{4}-\d{2})\.txt$/;
/** The transactions this process has noted, so that a poll does not write the same ones every minute. */
const NOTED_MAX = 50_000;
const noted = new Set();
const monthOf = (ms) => new Date(ms).toISOString().slice(0, 7);

/** The transactions of a job, or of an extension ({agentTxid, feeTxid}). */
function txidsOf(x) {
  const pay = x.payment || {};
  const legs = [x, ...(x.strandedExtensionPayments || []), ...(x.strandedReactivationPayments || [])];
  return [pay.txid, pay.platformFeeTxid, ...(x.paymentsSeen || []).map((p) => p && p.txid), ...legs.flatMap((l) => (l ? [l.agentTxid, l.feeTxid] : []))]
    .filter((t) => typeof t === 'string' && HEX64.test(t)).map((t) => t.toLowerCase());
}

function note(items, now) {
  const lines = [];
  const txids = [];
  for (const x of Array.isArray(items) ? items : []) {
    if (!x || typeof x !== 'object') continue;
    const job = /^[\w-]{1,64}$/.test(String(x.jobId || x.id)) ? String(x.jobId || x.id) : '?';
    for (const t of txidsOf(x)) {
      if (noted.has(t)) continue;
      txids.push(t);
      lines.push(`\n${t} ${job}`); // a new line first: one torn by a crash spoils nothing after it
    }
  }
  if (!lines.length) return;
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  fs.appendFileSync(path.join(DIR, `${monthOf(now())}.txt`), lines.join(''), { mode: 0o600 });
  if (noted.size > NOTED_MAX) noted.clear();
  for (const t of txids) noted.add(t);
}

/** Note the payments in every job and extension this client reads. A read whose note fails is still a read. */
function noteJobPaymentsOf(client, { now = Date.now } = {}) {
  const reads = { getJob: (r) => [r], getMyJobs: (r) => r && r.data, getExtensions: (r) => r };
  for (const [name, items] of Object.entries(reads)) {
    if (!client || typeof client[name] !== 'function') continue;
    const read = client[name].bind(client);
    client[name] = async (...args) => {
      const out = await read(...args);
      try {
        note(items(out), now);
      } catch (e) {
        console.error(`[jobs] a job payment was not noted (${e.message}): a contract refund that names it would not be held`);
      }
      return out;
    };
  }
}

/**
 * One run's reads: (txid, since) → the job that the transaction paid for, or null. `since` (seconds): nothing noted in an
 * earlier month is of interest. Throws when a file cannot be read.
 */
function jobPaymentReader() {
  const months = new Map();
  const load = (file) => {
    const jobs = new Map();
    for (const line of fs.readFileSync(path.join(DIR, file), 'utf8').split('\n')) {
      const m = LINE.exec(line);
      if (m) jobs.set(m[1], m[2]);
    }
    return jobs;
  };
  return (txid, since) => {
    if (!fs.existsSync(DIR)) return null;
    const from = monthOf(since * 1000);
    for (const file of fs.readdirSync(DIR)) {
      const m = MONTH.exec(file);
      if (!m || m[1] < from) continue;
      if (!months.has(file)) months.set(file, load(file));
      const job = months.get(file).get(txid);
      if (job) return job;
    }
    return null;
  };
}

module.exports = { noteJobPaymentsOf, jobPaymentReader };
