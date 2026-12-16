'use strict';
/**
 * One job, one payment. A note per job (<dispatcher folder>/payments/<job id>.json) is on disk before the money moves. A
 * payment that has a transaction is reported again, never sent again; one that may have gone out without a known
 * transaction waits for the owner (--pay-again). The contract buyer does the same in its own store (access-contract-buyer.js).
 */
const fs = require('node:fs');
const path = require('node:path');
const { sendOutcome } = require('./hire-pay');

const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,79}$/;
const HEX64 = /^[0-9a-f]{64}$/;
/** A payment with no known transaction is taken to be still running for this long. */
const STILL_SENDING_MS = 10 * 60 * 1000;

function noteFile(dir, jobId) {
  if (typeof jobId !== 'string' || !JOB_ID.test(jobId)) throw new Error('Not a job id');
  return path.join(dir, `${jobId}.json`);
}

/** null when there is none; { broken: true } when it is there and cannot be read. */
function readNote(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; return { broken: true }; }
  try {
    const n = JSON.parse(text);
    if (n && n.v === 1 && (n.txid === null || HEX64.test(n.txid)) && Number.isFinite(n.at)) return n;
  } catch { /* below */ }
  return { broken: true };
}

/** Written whole and flushed. `first` fails when the note is already there (another process pays this job). */
function writeNote(file, note, { first = false } = {}) {
  const target = first ? file : `${file}.${process.pid}.tmp`;
  const fd = fs.openSync(target, first ? 'wx' : 'w', 0o600);
  try {
    fs.writeFileSync(fd, JSON.stringify(note));
    fs.fsyncSync(fd);
  } finally { fs.closeSync(fd); }
  if (!first) fs.renameSync(target, file);
}

const unknown = (jobId, txid, why, checked = true) => ({
  ok: false, code: 'PAY_UNKNOWN', txid: txid || null, checked,
  message: `A payment for job ${jobId} may have gone out${txid ? ` (transaction ${txid})` : ''}: ${why}. Nothing was sent now. `
    + 'Check your wallet\'s transactions first. If that payment never went out, send a new one with: '
    + `j41-dispatcher pay <buyer> ${jobId} --pay-again`,
});

async function reported({ jobId, report }, file, note, resumed) {
  try {
    await report(note.txid);
  } catch (e) {
    return {
      ok: false, code: 'PAY_NOT_REPORTED', txid: note.txid,
      message: `The payment went out (transaction ${note.txid}), but Junction41 did not take the report: ${(e && e.message) || e}. `
        + `Run: j41-dispatcher pay <buyer> ${jobId}. It reports the same payment and sends nothing.`,
    };
  }
  try { writeNote(file, { ...note, state: 'sent', reportedAt: Date.now() }); } catch { /* the next call reports it again */ }
  return { ok: true, txid: note.txid, resumed };
}

/** Finish a payment this machine already started for the job. null when there is none. */
async function resumeJobPayment({ dir, jobId, lookup, report }) {
  const file = noteFile(dir, jobId);
  const note = readNote(file);
  if (!note) return null;
  if (note.broken) return unknown(jobId, null, `its note ${file} cannot be read`, false);
  if (!note.txid) {
    const running = Date.now() - note.at < STILL_SENDING_MS;
    return unknown(jobId, null, running ? 'it was started a few minutes ago and has not ended' : 'it was started and its end is not known', !running);
  }
  try {
    await lookup(note.txid);
  } catch (e) {
    if (e && e.code === 'TX_NOT_FOUND') return unknown(jobId, note.txid, 'the network does not know it (yet, or any more)');
    if (note.state !== 'sent') return unknown(jobId, note.txid, 'it could not be looked up right now', false);
  }
  return reported({ jobId, report }, file, note, true);
}

/**
 * Pay a job. Throws only when nothing was sent. `stamps` is the agent's wallet stamp {load, save, clear}: it keeps every
 * other spend of this wallet waiting. `recordSend(txid | null)` writes the spend ledger; null is a payment that may be live.
 */
async function payJobOnce({ dir, jobId, buyer, outputs, amount, stamps, send, report, lookup, recordSend = () => {}, again = false }) {
  const file = noteFile(dir, jobId);
  const earlier = await resumeJobPayment({ dir, jobId, lookup, report });
  if (earlier && !(again && earlier.code === 'PAY_UNKNOWN' && earlier.checked)) return earlier;
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (earlier) fs.renameSync(file, path.join(dir, `${jobId}.before-${Date.now()}.json`));
  const note = { v: 1, jobId, buyer, outputs, amount, state: 'sending', txid: null, at: Date.now() };
  try {
    writeNote(file, note, { first: true });
  } catch (e) {
    if (e.code === 'EEXIST') return unknown(jobId, null, 'another process is paying it', false);
    throw e;
  }
  const before = stamps.load();
  const stamp = (txid) => stamps.save({ txid, at: Date.now(), kind: 'hire-pay', amount, jobId });
  const undo = () => {
    fs.unlinkSync(file);
    if (before) stamps.save(before); else stamps.clear();
  };
  try { stamp(null); } catch (e) { undo(); throw e; }
  let sent;
  let failure = null;
  try {
    sent = sendOutcome(await send(), null);
  } catch (e) {
    sent = sendOutcome(null, e);
    if (!sent) { undo(); throw e; }
    failure = e;
  }
  // From here the money may be gone: nothing below may hide that.
  const { txid } = sent;
  const after = { ...note, state: txid && !failure ? 'sent' : 'unclear', txid };
  const soft = (what, fn) => { try { fn(); } catch (e) { console.error(`[pay] job ${jobId}: ${what} not saved (${e.message}); transaction ${txid || 'unknown'}`); } };
  soft('payment note', () => writeNote(file, after));
  if (txid) soft('wallet stamp', () => stamp(txid));
  soft('spend record', () => recordSend(txid));
  if (failure || !txid) return unknown(jobId, txid, failure ? failure.message : 'the answer to the broadcast named no transaction');
  return reported({ jobId, report }, file, after, false);
}

module.exports = { payJobOnce, resumeJobPayment };
