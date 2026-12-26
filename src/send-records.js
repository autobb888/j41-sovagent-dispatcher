'use strict';
/**
 * Which payments went out, for the limits in spend-policy.js: the list send-history.json, and beside it send-records/, with one file for each
 * payment that isn't in the list yet.
 *
 * A payment that went out always gets a file of its own first; for that no program waits for another. Then it is folded into the list, under
 * the list's lock. Until then its file counts, and by its `id` each payment counts once. So none is lost to a slow disk, to somebody who holds
 * the lock, or to a program that dies in between.
 *
 * Before money leaves, its payment takes a place in the hour's list (spend-policy.reserveSend), under the same lock. Where the lock can't be had, the list
 * can't be read or the place can't be written there is none, and then nothing leaves. A list that can't be read is never written over: it says
 * how often each job was paid, for life, so somebody has to look at it.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { acquireFileLockSync, releaseFileLock } = require('./file-lock.js');
const { publishExclusive } = require('./steal-gate.js');
const { ifThere, makeFolder, ownTmp, replace } = require('./disk-files.js');

const SEND_HISTORY_PATH = path.join(os.homedir(), '.j41', 'dispatcher', 'send-history.json');
const SEND_RECORDS_DIR = path.join(path.dirname(SEND_HISTORY_PATH), 'send-records');
const LOCK = `${SEND_HISTORY_PATH}.lock`;
const RECORD = /^[0-9a-f]{16}\.json$/;

const HOUR_MS = 3_600_000;
const LOCK_WAIT_MS = 5000;
/** The money is gone already and its file is there, so nobody waits long for the list. */
const FOLD_WAIT_MS = 500;
/** A file that is older than this should be in the list. */
const WAITING_MS = 10 * 60_000;
/** Far more jobs than anybody pays, so each job's number of payments holds for life, and the list stays small. */
const MAX_JOBS = 5000;

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const isRows = (v) => Array.isArray(v) && v.every(isObject);
/** `look()`, or an error that names the file. Node's own words for what isn't JSON have a part of the text. */
function read(file, look) {
  try { return look(); } catch (e) { throw Object.assign(new Error(`${file} can't be read (${e.code || e.message})`), { file }); }
}

function readList() {
  return read(SEND_HISTORY_PATH, () => {
    const text = ifThere(() => fs.readFileSync(SEND_HISTORY_PATH, 'utf8'));
    if (text === null) return { global: [], perJob: {} };
    let list = null;
    try { list = JSON.parse(text); } catch { /* below */ }
    const { global = [], perJob = {} } = isObject(list) ? list : { global: null };
    if (!isRows(global) || !isObject(perJob) || !Object.values(perJob).every(isRows)) throw new Error('it holds no list of payments');
    return { global, perJob };
  });
}

/** The payments that have a file, oldest first: { id, key, kind, timestamp, amount }. One that goes while we look was folded into the list. */
function readRecords() {
  const names = read(SEND_RECORDS_DIR, () => ifThere(() => fs.readdirSync(SEND_RECORDS_DIR)) || []).filter((n) => RECORD.test(n));
  return names.flatMap((name) => {
    const file = path.join(SEND_RECORDS_DIR, name);
    return read(file, () => {
      const text = ifThere(() => fs.readFileSync(file, 'utf8'));
      if (text === null) return [];
      let record = null;
      try { record = JSON.parse(text); } catch { /* below */ }
      if (!isObject(record) || typeof record.key !== 'string' || !Number.isFinite(record.timestamp)) throw new Error('it holds no payment');
      return [{ ...record, id: name.slice(0, 16) }];
    });
  }).sort((a, b) => a.timestamp - b.timestamp);
}

/** Counts a payment that went out, once. It takes the place that its key had at that moment, and none that was taken later. */
function count(H, { key, ...record }) {
  const own = Object.hasOwn(H.perJob, key) ? H.perJob[key] : [];
  if (own.some((r) => r.id === record.id)) return;
  H.perJob[key] = [...own, record];
  H.global = H.global.filter((r) => r.reserved !== key || r.timestamp > record.timestamp);
  H.global.push(record);
}

/** The files are read before the list: one that is folded in between is in the list then. Throws where one of the two can't be read. */
function readAll() {
  const records = readRecords();
  const H = readList();
  for (const r of records) count(H, r);
  return { H, ids: records.map((r) => r.id) };
}

/**
 * { global, perJob }: the hour's payments and the places that are taken, and each limiter key's payments for life. Where they can't be read it is empty,
 * and `unreadable` says why: whoever asks for a payment's limits refuses it then.
 */
function loadSendHistory() {
  try { return readAll().H; } catch (e) { return { global: [], perJob: {}, unreadable: e.message }; }
}

/** Can it be told what went out? { ok: true }, or { ok: false, error }. */
function sendHistoryReadable() {
  const { unreadable } = loadSendHistory();
  return unreadable ? { ok: false, error: unreadable } : { ok: true };
}

/** Puts this list in the place of the one before it, on the disk itself: a payment leaves right after its place was taken. False where that didn't work. */
function saveSendHistory({ global, perJob }) {
  try {
    makeFolder(path.dirname(SEND_HISTORY_PATH));
    replace(SEND_HISTORY_PATH, JSON.stringify({ global, perJob }), { tmp: ownTmp(SEND_HISTORY_PATH) });
    return true;
  } catch (e) {
    console.error(`[payments] ${SEND_HISTORY_PATH} can't be written: ${e.message}`);
    return false;
  }
}

/** Runs `work` while no other program changes the list: { ok: true, value }. Where the lock can't be had `work` isn't run: { ok: false, reason }. */
function withSendHistoryLock(work, { timeoutMs = LOCK_WAIT_MS } = {}) {
  let token = null;
  let why = `another program holds ${LOCK}`;
  try { token = acquireFileLockSync(LOCK, { timeoutMs, staleMs: Math.min(2000, timeoutMs / 2), restMs: 10 }); } catch (e) { why = e.message; }
  if (!token) return { ok: false, reason: why };
  try { return { ok: true, value: work() }; } finally { releaseFileLock(LOCK, token); }
}

/** This moment. Others may have written while this program waited for the lock, so what the caller calls now can be older. */
const latest = (now) => Math.max(now, Date.now());
/** A clock that was ahead: what is dated later than now counts as now, or it would count for as long as the clock was wrong. */
const isAhead = (H, now) => [H.global, ...Object.values(H.perJob)].some((rows) => rows.some((r) => r.timestamp > now));
function setBack(H, now) {
  for (const rows of [H.global, ...Object.values(H.perJob)]) for (const r of rows) if (r.timestamp > now) r.timestamp = now;
}

/**
 * Reads everything, lets `change(H)` change it, and writes it, all under the lock. `change` says false where nothing is to be written. What had a file
 * is in the list then, and only after that its file goes. { ok: false, reason } where it wasn't read or written.
 */
function changeSendHistory(change, { now = Date.now(), timeoutMs } = {}) {
  const got = withSendHistoryLock(() => {
    let all;
    try { all = readAll(); } catch (e) { return { ok: false, reason: e.message }; }
    const { H, ids } = all;
    setBack(H, latest(now));
    if (change(H) === false) return { ok: true };
    H.global = H.global.filter((r) => r.timestamp > now - HOUR_MS);
    const jobs = Object.entries(H.perJob);
    if (jobs.length > MAX_JOBS) H.perJob = Object.fromEntries(jobs.slice(-MAX_JOBS));
    if (!saveSendHistory(H)) return { ok: false, reason: `${SEND_HISTORY_PATH} can't be written` };
    for (const id of ids) {
      try { fs.rmSync(path.join(SEND_RECORDS_DIR, `${id}.json`), { force: true }); } catch { /* it is in the list by its id, so it doesn't count again */ }
    }
    return { ok: true };
  }, { timeoutMs });
  return got.ok ? got.value : got;
}

/** Folds the files into the list, and sets back what a clock that was ahead has left. Nothing is done where there is neither. */
function foldSendRecords({ now = Date.now(), timeoutMs = FOLD_WAIT_MS } = {}) {
  let all;
  try { all = readAll(); } catch (e) { return { ok: false, reason: e.message }; }
  if (!all.ids.length && !isAhead(all.H, latest(now))) return { ok: true };
  return changeSendHistory(() => {}, { now, timeoutMs });
}

/** Writes down a payment that went out. This never throws: the money is gone, and whoever paid goes on. */
function recordSend({ key, kind, timestamp, amount }) {
  const id = crypto.randomBytes(8).toString('hex');
  const record = { id, key, kind, timestamp, amount };
  let why = null;
  try {
    makeFolder(SEND_RECORDS_DIR);
    if (!publishExclusive(path.join(SEND_RECORDS_DIR, `${id}.json`), JSON.stringify(record), { durable: true })) why = 'EEXIST';
  } catch (e) { why = e.message; }
  if (!why) { foldSendRecords({ now: timestamp }); return; }
  // No room for a file. Perhaps there is for the list.
  const { ok } = changeSendHistory((H) => count(H, record), { now: timestamp, timeoutMs: FOLD_WAIT_MS });
  if (!ok) console.error(`[payments] The payment ${id} of ${amount} for ${key} went out and couldn't be written down (${why}), so one payment too few is counted for that job. In the last hour's payments it counts. Look at the disk.`);
}

/** For /health: files that should have been in the list long ago, and why it can't be told what went out, or null. */
function sendRecordsHealth(now = Date.now()) {
  let names = [];
  try { names = fs.readdirSync(SEND_RECORDS_DIR).filter((n) => RECORD.test(n)); } catch { /* none, or `unreadable` says it */ }
  const isLate = (name) => {
    try { return now - fs.statSync(path.join(SEND_RECORDS_DIR, name)).mtimeMs > WAITING_MS; } catch { return false; } // folded just now
  };
  return { waiting: names.filter(isLate).length, unreadable: loadSendHistory().unreadable ?? null };
}

module.exports = {
  SEND_HISTORY_PATH, SEND_RECORDS_DIR, loadSendHistory, sendHistoryReadable, saveSendHistory, withSendHistoryLock, changeSendHistory, foldSendRecords, recordSend, sendRecordsHealth,
};
