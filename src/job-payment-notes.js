'use strict';
/**
 * Which transactions paid for jobs, so that none pays for two things, and none goes back twice.
 *
 * Junction41 can name a payment for a second job, or a real payment of the buyer, made for a job, as late money of an access contract. The node shows
 * such a payment, so before work begins for it, and before it goes back, it is looked for here. Noted are the transactions that a job or an extension has
 * on record, in every one this dispatcher reads from Junction41: a job's payment and its fee, those of extensions, and a second payment that went back.
 * (Junction41 does not tell a seller the transaction that paid to wake a paused job, once the job is awake.)
 * A payment that is only seen (`paymentsSeen`), that Junction41 couldn't place (`paymentAmbiguities`) or that it owes back (`paidTwice`) is on no
 * job's record, and can still move to another one. So it is not noted.
 *
 * A note is a reason to ask, and no answer: versions before 3.2 noted what was only seen or unplaced, too, for the job that they read first. Where there
 * is a note for another job, Junction41 is asked whether that one has the payment on record. If it has, both can't be right, and whoever asked holds.
 * If it hasn't, the note is taken back, unless this program itself began that job with this payment (`paid-for`, work-payment-check.js).
 *
 * One file per month, <dispatcher dir>/job-payments/YYYY-MM.txt, with a line `<txid> <job id>`, and `<txid> <job id> not` where it was taken back. Only ever
 * appended to, and read only for a question, from the month before the payment could be made on (all of them when no node can say when
 * the payment was made), and by the first note after a start.
 *
 * Once a note could not be written, this process does not know which payments are missing: every contract refund is held
 * until it is started again and has read its jobs anew.
 */
const fs = require('fs');
const path = require('path');
const { fileOf } = require('./job-parties');
const { DISPATCHER_DIR } = require('./refund-ledger');

const DIR = path.join(DISPATCHER_DIR, 'job-payments');
const HEX64 = /^[0-9a-f]{64}$/i;
const LINE = /^([0-9a-f]{64}) ([\w-]{1,64})( not)?$/;
const MONTH = /^(\d{4}-\d{2})\.txt$/;
/** What this process has noted, as `<txid> <job id>`, so that a poll does not write the same every minute. */
const NOTED_MAX = 50_000;
const noted = new Set();
let started = false; // the notes of this month, from before this process, are in `noted`
let lost = null; // why a note could not be written
const monthOf = (ms) => new Date(ms).toISOString().slice(0, 7);

/** The transactions that a job has on record, or an extension ({agentTxid, feeTxid}). */
function recordOf(x) {
  const pay = x.payment || {};
  const legs = [x, ...(x.strandedExtensionPayments || []), ...(x.strandedReactivationPayments || [])];
  const named = (pay.paidTwice || []).filter((p) => p?.status === 'refunded');
  return [pay.txid, pay.platformFeeTxid, ...named.map((p) => p && p.txid), ...legs.flatMap((l) => (l ? [l.agentTxid, l.feeTxid] : []))]
    .filter((t) => typeof t === 'string' && HEX64.test(t)).map((t) => t.toLowerCase());
}

/** What one month's file says, in its order: {txid, job, isNot}. */
const load = (file) => fs.readFileSync(path.join(DIR, file), 'utf8').split('\n').map((line) => LINE.exec(line)).filter(Boolean).map(([, txid, job, not]) => ({ txid, job, isNot: Boolean(not) }));

/** Appended with a new line first: one torn by a crash spoils nothing after it. */
function write(lines, now) {
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  fs.appendFileSync(path.join(DIR, `${monthOf(now())}.txt`), lines.map((line) => `\n${line}`).join(''), { mode: 0o600 });
}

function note(items, now) {
  if (!started) {
    // Else a restart would write every payment of the jobs it reads again.
    try { for (const { txid, job, isNot } of load(`${monthOf(now())}.txt`)) noted[isNot ? 'delete' : 'add'](`${txid} ${job}`); } catch { /* none yet; or written once more */ }
    started = true;
  }
  const lines = new Set();
  for (const x of Array.isArray(items) ? items : []) {
    const job = String(x?.jobId || x?.id);
    if (!x || !/^[\w-]{1,64}$/.test(job)) continue;
    for (const t of recordOf(x)) if (!noted.has(`${t} ${job}`)) lines.add(`${t} ${job}`);
  }
  if (!lines.size) return;
  write([...lines], now);
  if (noted.size > NOTED_MAX) noted.clear();
  for (const line of lines) noted.add(line);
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
        if (!lost) console.error(`[jobs] a job payment was not noted (${e.message}): contract refunds are held until this dispatcher is restarted`);
        lost = lost || e.message;
      }
      return out;
    };
  }
}

/** Junction41 didn't say what another job has on record: it is asked again. */
class NoAnswer extends Error {}

/** Did this program begin that job with this payment? Then it stays that one's, whatever Junction41 has on record later. */
function beganWith(dir, job, txid) {
  try {
    const { onTop = {}, ...hire } = JSON.parse(fs.readFileSync(fileOf(dir, 'paid-for', job), 'utf8'));
    return [hire, ...Object.values(onTop)].some((is) => is.txid === txid && is.by === 'node');
  } catch { return false; }
}

/**
 * One run's questions: (txid, since, except) → another job that this payment was made for, or null. `since` (seconds): nothing noted more
 * than a month earlier is of interest (the month before it is read too: the two clocks can stand on either side of its
 * end); 0: every month is read. `except`: the job that asks. Throws when a file cannot be read, once this process could not write a note, and NoAnswer
 * where Junction41 doesn't say what the other job has on record.
 * @param {() => object|Promise<object>} client - Junction41's, signed in as the sovagent that asks
 */
function jobPaymentReader(client, { now = Date.now } = {}) {
  const months = new Map();
  const records = new Map();

  function notedFor(txid, since) {
    if (lost) throw new Error(`a job payment could not be written down (${lost}); restart the dispatcher once that is fixed`);
    const jobs = new Set();
    if (!fs.existsSync(DIR)) return jobs;
    const at = new Date(since * 1000);
    const from = monthOf(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() - 1, 1));
    for (const file of fs.readdirSync(DIR).sort()) {
      const m = MONTH.exec(file);
      if (!m || m[1] < from) continue;
      if (!months.has(file)) {
        try { months.set(file, load(file)); } catch (e) { throw new Error(`the record of job payments could not be read (${e.message})`); }
      }
      for (const is of months.get(file)) if (is.txid === txid) jobs[is.isNot ? 'delete' : 'add'](is.job);
    }
    return jobs;
  }

  /** What Junction41 has on record for that job. Null where this sovagent isn't told of it: then the note stands. */
  async function recordAt(job) {
    if (records.has(job)) return records.get(job);
    let has;
    try {
      const j41 = await client();
      const is = await j41.getJob(job);
      if (is?.id !== job) throw new Error('it answered with another job');
      const more = typeof j41.getExtensions === 'function' ? await j41.getExtensions(job) : [];
      has = [is, ...(Array.isArray(more) ? more.filter(Boolean) : [])].flatMap(recordOf);
    } catch (e) {
      if (![403, 404].includes(e?.statusCode)) throw new NoAnswer(`Junction41 did not say whether that payment was made for job ${job} (${String(e?.message || e).slice(0, 160)})`);
      has = null;
    }
    records.set(job, has);
    return has;
  }

  return async (txid, since, except = null) => {
    for (const job of notedFor(txid, since)) {
      if (job === except) continue;
      if (beganWith(DISPATCHER_DIR, job, txid)) return job;
      const has = await recordAt(job);
      if (!has || has.includes(txid)) return job;
      try { write([`${txid} ${job} not`], now); noted.delete(`${txid} ${job}`); } catch { /* asked again the next time */ }
    }
    return null;
  };
}

module.exports = { beganWith, noteJobPaymentsOf, jobPaymentReader, NoAnswer };
