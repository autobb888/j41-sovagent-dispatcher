'use strict';
// A buyer's payments the platform has not recorded yet, kept per buyer until it does
// (unrecorded-payments.json, beside wallet-pending.json).
//
// wallet-pending.json cannot hold this: it is one stamp, unlinked as soon as the transaction
// confirms and overwritten by the buyer's next spend. Either would make `pay` for the unrecorded
// job pay it a second time. An entry here is removed only when the platform has recorded it, so
// `pay` (and `extend`) resubmit the same txid instead of paying again.
//
// Fix round 1:
//  - I5: the entry is written BEFORE the send, as an intent ({ txid: null, inflight: true,
//    startedAt, owner }), and only if the key has no entry. A kill during the send leaves the
//    intent behind, so a rerun refuses instead of paying again; of two concurrent payments for one
//    key exactly one gets the intent and sends.
//  - I6 (ii): every write is a fresh read-modify-write under a file lock (src/file-lock.js), and an
//    unreadable file is never moved aside or overwritten: every operation throws until someone has
//    looked at it. A copy that item 18 moved aside (unrecorded-payments.json.unreadable-*) refuses
//    the same way, since it may name a payment.
//  - I7: an extension payment has its own key per job (extKey), carrying its extensionId.
//
// Keys: payKey(jobId) is the job id itself (item 18's format); extKey(jobId) is 'ext:<jobId>'.
// Entry: { txid|null, inflight?, startedAt?, sentAt?, at, amount, kind, jobId?, extensionId?,
//          dual?, ambiguous?, userSupplied?, owner? }  (owner: steal-gate token of the sender)

const fs = require('fs');
const path = require('path');
const sg = require('./steal-gate');
const { acquireFileLockSync, releaseFileLock } = require('./file-lock');
const { replaceFileDurable } = require('./durable-write');

const FILENAME = 'unrecorded-payments.json';
// The critical section is a read and a rename. The stale window applies only to a lock naming no
// pid; file-lock.js judges a lock by its owner's liveness (pid + boot nonce) first.
const LOCK_TIMEOUT_MS = 5000;
const LOCK_STALE_MS = 2000;

const payKey = (jobId) => String(jobId);
const extKey = (jobId) => `ext:${jobId}`;

/** Is the process that wrote this entry still running? Only a live sender's intent is "in progress". */
function ownerRunning(entry) {
  return !!(entry && typeof entry.owner === 'string') && sg.ownerAlive(sg.parseOwner(entry.owner)) === true;
}

/** An intent entry for a send that is about to start. */
function intentEntry(fields = {}) {
  const startedAt = Date.now();
  return { at: startedAt, ...fields, txid: null, inflight: true, startedAt, owner: sg.ownerToken() };
}

const same = (a, b) => JSON.stringify(a == null ? null : a) === JSON.stringify(b == null ? null : b);
const has = (m, k) => Object.prototype.hasOwnProperty.call(m, k);

function unrecordedStore(dir) {
  const file = path.join(dir, FILENAME);
  const lockPath = `${file}.lock`;

  function asideCopies() {
    try {
      return fs.readdirSync(dir).filter((f) => f.startsWith(`${FILENAME}.unreadable-`));
    } catch (e) {
      if (e && e.code === 'ENOENT') return [];
      throw e;
    }
  }

  /** { [key]: entry }. Throws when the file (or an aside copy of it) exists and cannot be read. */
  function load() {
    const aside = asideCopies();
    if (aside.length) {
      throw new Error(`${path.join(dir, aside[0])} is an unreadable copy of ${FILENAME} that an earlier version moved aside; it may name a payment. Check it, then delete it`);
    }
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch (e) {
      if (e && e.code === 'ENOENT') return {};
      throw e;
    }
    const v = JSON.parse(raw);
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(`${FILENAME} is not an object`);
    return v;
  }

  // Final review M1: an intent is the only thing that stops a rerun paying again after a host
  // crash, so it is on disk (content and directory entry) before the send starts.
  function save(map) {
    replaceFileDurable(file, JSON.stringify(map, null, 2));
  }

  /** fn(map) on a fresh read under the lock; the map is written when fn returns true. Throws on any failure. */
  function withLock(fn) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const token = acquireFileLockSync(lockPath, { timeoutMs: LOCK_TIMEOUT_MS, staleMs: LOCK_STALE_MS });
    if (!token) throw new Error(`${FILENAME} is locked by another process (${lockPath})`);
    try {
      const map = load();
      if (fn(map) === true) save(map);
    } finally {
      releaseFileLock(lockPath, token);
    }
  }

  /**
   * Compare-and-set one key under the lock: if its entry is still `expected` (null: no entry), make
   * it `next` (null: remove it). Returns { ok: true } or { ok: false, current }. Throws when the
   * file cannot be read or written.
   */
  function cas(key, expected, next) {
    let out;
    withLock((map) => {
      const current = has(map, key) ? map[key] : null;
      if (!same(current, expected)) { out = { ok: false, current }; return false; }
      if (next == null) delete map[key];
      else map[key] = next;
      out = { ok: true };
      return true;
    });
    return out;
  }

  return {
    file,
    load,
    /** The entry for `key`, or null. Throws when the file cannot be read. */
    get: (key) => {
      const m = load();
      return has(m, key) ? m[key] : null;
    },
    cas,
    /**
     * Claim `key` for a send about to start: write an intent only if the key has no entry (with
     * `replace`: only if its entry is still exactly `replace`). Returns { ok: true, entry } or
     * { ok: false, current }. Throws when the file cannot be read or written (nothing claimed).
     */
    begin: (key, fields, replace = null) => {
      const entry = intentEntry(fields);
      const r = cas(key, replace, entry);
      return r.ok ? { ok: true, entry } : r;
    },
    /** Merge `fields` into the entry for `key` (the txid once the send returned). Throws on failure. */
    update: (key, fields) => withLock((map) => { map[key] = { ...(map[key] || {}), ...fields }; return true; }),
    /** Remove the entry once the platform has recorded its txid. Throws on failure. */
    drop: (key) => withLock((map) => {
      if (!has(map, key)) return false;
      delete map[key];
      return true;
    }),
  };
}

module.exports = { unrecordedStore, payKey, extKey, ownerRunning, intentEntry, FILENAME };
