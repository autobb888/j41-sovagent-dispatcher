'use strict';
/**
 * One job, one payment. A note per job (<dispatcher folder>/payments/<job id>.json) is on disk before the money moves. A
 * payment that has a transaction is reported again, never sent again; one that may have gone out without a known
 * transaction waits for the owner (--pay-again, or --txid). One process pays a job at a time, and one payment leaves a
 * wallet at a time. Extensions use it too (buyer-extend.js). The contract buyer does the same in its own store.
 */
const fs = require('node:fs');
const path = require('node:path');
const { planHirePayment, sendOutcome } = require('./hire-pay');
const { acquireFileLock, releaseFileLock } = require('./file-lock');

const ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,79}$/;
const HEX64 = /^[0-9a-f]{64}$/;
/** How long after a cut-off send nobody may pay again: Junction41's own watcher normally finds the payment meanwhile. */
const SETTLE_MS = 10 * 60 * 1000;

const asId = (id) => {
  if (typeof id !== 'string' || !ID.test(id)) throw new Error('Not a job id');
  return id;
};
const noteFile = (dir, id) => path.join(dir, `${asId(id)}.json`);
/** The folder for the payment notes of one job's extensions. */
const extensionNotes = (dir, jobId) => path.join(dir, `extensions-${asId(jobId)}`);

/** null when there is none; { broken: true, at } when it is there and cannot be read. */
function readNote(file) {
  let text;
  let at = Date.now();
  try {
    at = fs.statSync(file).mtimeMs;
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    return e.code === 'ENOENT' ? null : { broken: true, at };
  }
  try {
    const n = JSON.parse(text);
    if (n && n.v === 1 && (n.txid === null || HEX64.test(n.txid)) && Number.isFinite(n.at)) return n;
  } catch { /* below */ }
  return { broken: true, at };
}

/** Whole and flushed, or not there at all. `first` fails when there is one already. */
function writeNote(file, note, { first = false } = {}) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(note));
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    if (first) fs.linkSync(tmp, file); else fs.renameSync(tmp, file);
  } finally { fs.rmSync(tmp, { force: true }); }
}

const retired = (dir, id) => {
  try { return fs.readdirSync(dir).filter((f) => f.startsWith(`${id}.before-`)); } catch { return []; }
};
/** How many times a payment of this job was started here. */
const attemptsOf = (dir, id) => retired(dir, id).length + (readNote(noteFile(dir, id)) ? 1 : 0);

/** The notes of a folder that are not finished: [{ id, ...note }], a broken one with broken: true. */
function openPayments(dir) {
  let names;
  try { names = fs.readdirSync(dir); } catch { return []; }
  return names.filter((f) => /^[A-Za-z0-9-]+\.json$/.test(f))
    .map((f) => ({ id: f.slice(0, -5), ...readNote(path.join(dir, f)) }))
    .filter((n) => !n.reportedAt);
}

const told = (p) => ({
  what: `job ${p.jobId}`,
  again: `j41-dispatcher pay ${p.buyer} ${p.jobId} --pay-again`,
  report: `j41-dispatcher pay ${p.buyer} ${p.jobId}`,
  ...p.hint,
});

function unknown(p, txid, why, { mayPayAgain = true, sentNow = false } = {}) {
  const t = told(p);
  return {
    ok: false, code: 'PAY_UNKNOWN', txid: txid || null, mayPayAgain,
    message: `A payment for ${t.what} may have gone out${txid ? ` (transaction ${txid})` : ''}: ${why}. ${sentNow ? '' : 'Nothing was sent now. '}`
      + `Check your wallet's transactions first. If that payment never went out, send a new one with: ${t.again}`,
  };
}

/** One process at a time; null when another one holds it. */
async function locked(lockPath, lockMs, fn) {
  const token = await acquireFileLock(lockPath, { timeoutMs: lockMs, staleMs: Math.floor(lockMs / 2) });
  if (!token) return null;
  try { return await fn(); } finally { releaseFileLock(lockPath, token); }
}
const busy = (p, what) => ({ ok: false, code: 'PAY_BUSY', txid: null, retryable: true, message: `${what} Nothing was sent now; try again in a minute.` });
const ofJob = (p, fn) => {
  const file = noteFile(p.dir, p.jobId);
  return locked(`${file}.lock`, p.lockMs || 2000, () => fn(file)).then((r) => (r === null ? busy(p, `Another process is paying ${told(p).what} right now.`) : r.result));
};

async function reported(p, file, note, resumed) {
  const t = told(p);
  try {
    await p.report(note.txid);
  } catch (e) {
    const why = (e && e.message) || String(e);
    const final = e && e.statusCode >= 400 && e.statusCode < 500 && ![404, 408, 425, 429].includes(e.statusCode) && e.code !== 'TX_NOT_FOUND';
    return {
      ok: false, code: 'PAY_NOT_REPORTED', txid: note.txid, mayPayAgain: false,
      message: `The payment went out (transaction ${note.txid}), but Junction41 ${final ? 'refused' : 'did not take'} the report: ${why}. `
        + `Do not pay again. Run: ${t.report}. It reports the same payment and sends nothing.${final ? ' If it is refused again, show support this transaction.' : ''}`,
    };
  }
  try { writeNote(file, { ...note, state: 'sent', reportedAt: Date.now() }); } catch { /* the next call reports it again */ }
  // The wallet was held for a payment with no known transaction: now it has one, and is freed when that is seen.
  const held = p.stamps ? p.stamps.load() : null;
  if (held && held.jobId === p.jobId && !held.txid) { try { p.stamps.save({ ...held, txid: note.txid }); } catch { /* it ends by itself */ } }
  return { ok: true, txid: note.txid, resumed };
}

/** 'seen', 'gone' (the network does not know it, or its block was dropped), or 'no answer'. */
async function seen(lookup, txid) {
  try {
    const st = await lookup(txid);
    return st && st.orphaned === true ? 'gone' : 'seen';
  } catch (e) {
    return e && e.code === 'TX_NOT_FOUND' ? 'gone' : 'no answer';
  }
}

async function resume(p, file) {
  let note = readNote(file);
  if (p.platformTxid) {
    if (!note || note.broken) {
      return { ok: false, code: 'PAY_ALREADY_SENT', txid: p.platformTxid, mayPayAgain: false,
        message: `Junction41 already has a payment for ${told(p).what} (transaction ${p.platformTxid}). Nothing was sent now.` };
    }
    // It found the payment before we could report it.
    if (note.txid !== p.platformTxid) note = { ...note, txid: p.platformTxid };
    return reported(p, file, note, true);
  }
  if (!note) return null;
  const settled = Date.now() - note.at >= SETTLE_MS;
  const soon = settled ? '' : ' (Junction41 may still find it: wait ten minutes)';
  if (note.broken) return unknown(p, null, `its note ${file} cannot be read${soon}`, { mayPayAgain: settled });
  if (!note.txid) return unknown(p, null, `it was cut off while it was being sent${soon}`, { mayPayAgain: settled });
  const st = await seen(p.lookup, note.txid);
  if (st === 'gone') return unknown(p, note.txid, 'the network does not know it (yet, or any more)');
  if (st === 'no answer' && note.state !== 'sent') return unknown(p, note.txid, 'it could not be looked up right now', { mayPayAgain: false });
  return reported(p, file, note, true);
}

/** Finish a payment this machine already started for the job. null when there is none. */
const resumeJobPayment = (p) => (fs.existsSync(noteFile(p.dir, p.jobId)) || p.platformTxid
  ? ofJob(p, async (file) => ({ result: await resume(p, file) })) : Promise.resolve(null));

/** The owner found the payment's transaction: look it up, keep it, report it. Sends nothing. */
async function adoptPayment(p) {
  if (!HEX64.test(String(p.txid || ''))) throw new Error('Not a transaction id');
  return ofJob(p, async (file) => {
    const note = readNote(file);
    if (note && note.state === 'sent' && note.txid) return { result: await resume(p, file) };
    const st = await seen(p.lookup, p.txid);
    if (st !== 'seen') return { result: unknown(p, p.txid, st === 'gone' ? 'the network does not know it' : 'it could not be looked up right now', { mayPayAgain: false }) };
    const kept = { v: 1, jobId: p.jobId, buyer: p.buyer, outputs: (note && note.outputs) || null, amount: p.amount, state: 'sent', txid: p.txid, at: Date.now() };
    writeNote(file, kept);
    return { result: await reported(p, file, kept, true) };
  });
}

/**
 * Pay a job. Throws only when nothing was sent. `stamps` is the agent's wallet stamp { load, save, clear, lockPath }: it
 * keeps every other spend of this wallet waiting. `recordSend(txid | null)` writes the spend ledger; null is a payment
 * that may be live. `again` sends a new payment in place of one whose end is not known; `force` ignores the stamp.
 */
async function payJobOnce(p) {
  return ofJob(p, async (file) => {
    const earlier = await resume(p, file);
    if (earlier && !(p.again && earlier.mayPayAgain)) return { result: earlier };
    const inWallet = () => send(p, file, Boolean(earlier));
    const r = p.stamps.lockPath ? await locked(p.stamps.lockPath, p.lockMs || 2000, inWallet) : await inWallet();
    if (r === null) return { result: busy(p, 'Another payment is leaving this wallet right now.') };
    return { result: r.refused || (r.unclear ? r.unclear : await reported(p, file, r.note, false)) };
  });
}

async function send(p, file, replaces) {
  const { dir, jobId, stamps, kind = 'hire-pay' } = p;
  const before = stamps.load();
  if (!(replaces && before && before.jobId === jobId)) {
    const plan = planHirePayment({ pending: before, now: Date.now(), force: Boolean(p.force) });
    if (!plan.ok) return { refused: { ok: false, code: plan.code, txid: null, retryable: true, message: plan.reason } };
  }
  const note = { v: 1, jobId, buyer: p.buyer, outputs: p.outputs, amount: p.amount, state: 'sending', txid: null, at: Date.now() };
  // The old note is kept beside the new one, and there is no moment with no note.
  const old = replaces ? path.join(dir, `${jobId}.before-${retired(dir, jobId).length + 1}`) : null;
  if (old) fs.linkSync(file, old);
  const putBack = () => { if (old) fs.renameSync(old, file); else fs.rmSync(file, { force: true }); };
  try { writeNote(file, note, { first: !old }); } catch (e) { if (old) fs.rmSync(old, { force: true }); throw e; }
  const stamp = (txid) => stamps.save({ txid, at: Date.now(), kind, amount: p.amount, jobId });
  const undo = () => {
    putBack();
    const now = stamps.load();
    if (!now || now.jobId !== jobId || now.txid) return; // another payment's stamp
    if (before) stamps.save(before); else stamps.clear();
  };
  try { stamp(null); } catch (e) { undo(); throw e; }
  let sent;
  let failure = null;
  try {
    sent = sendOutcome(await p.send(), null);
  } catch (e) {
    sent = sendOutcome(null, e);
    if (!sent) { undo(); throw e; }
    failure = e;
  }
  // From here the money may be gone: nothing below may hide that.
  const { txid } = sent;
  const after = { ...note, state: txid && !failure ? 'sent' : 'unclear', txid };
  const soft = (what, fn) => { try { fn(); } catch (e) { console.error(`[pay] ${told(p).what}: ${what} not saved (${e.message}); transaction ${txid || 'unknown'}`); } };
  soft('payment note', () => writeNote(file, after));
  if (txid) soft('wallet stamp', () => stamp(txid));
  if (p.recordSend) soft('spend record', () => p.recordSend(txid));
  if (failure || !txid) {
    return { unclear: unknown(p, txid, failure ? failure.message : 'the answer to the broadcast named no transaction', { mayPayAgain: false, sentNow: true }) };
  }
  return { note: after };
}

module.exports = { payJobOnce, resumeJobPayment, adoptPayment, openPayments, attemptsOf, extensionNotes };
