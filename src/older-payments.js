'use strict';
/**
 * What 2.38.0 left on the disk about payments that Junction41 hadn't recorded: `unrecorded-payments.json`, one in each agent's
 * folder and one of scripts/pay-jobs.js, by `<job id>`, `ext:<job id>` and `rw:<job id>` (a rework). An entry has a txid, or
 * none: that send was cut off, and the money may have left. It also left a stamp in wallet-pending.json that names its job.
 *
 * Here they are only read, and taken away once hire-payment.js has them in a note of its own on the disk (`takeOlder`). That
 * module does this before it looks at any payment of a job, so nothing that pays has to think of it. An entry never counts
 * for less than it did: a file that can't be read blocks the payment, as it did in 2.38.0.
 */
const fs = require('node:fs');
const path = require('node:path');
const { acquireFileLockSync, releaseFileLock } = require('./file-lock');
const { ownTmp, replace } = require('./disk-files');
const { ownerAlive, parseOwner } = require('./steal-gate');

const FILENAME = 'unrecorded-payments.json';
const TXID = /^[0-9a-fA-F]{64}$/;
const FOLDER = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
/** No send of an older version takes this long. After it, a process with the same number is another one. */
const LONGEST_SEND_MS = 2 * 60 * 60 * 1000;

const txidOf = ({ txid }) => (typeof txid === 'string' && TXID.test(txid) ? txid.toLowerCase() : null);
const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** Says why nothing is paid. */
const blocked = (file, why) => Object.assign(new Error(
  `${file} can't be used: ${why}. A version before this one kept there what it had paid and Junction41 hadn't recorded, so it may name a payment for this. Nothing was sent now. `
  + 'Look at the file and at your wallet\'s transactions. Once nothing in it is open any more, move it away and run this again.'), { code: 'PAY_OLD_NOTES' });

/** The folders of an agent of this computer, by its i-address: scripts/pay-jobs.js of 2.38.0 kept its payments there if there is one. */
function foldersOf(base, iAddress) {
  const agents = path.join(base, 'agents');
  let names = [];
  try { names = fs.readdirSync(agents); } catch { /* none */ }
  return names.filter((name) => {
    try { return JSON.parse(fs.readFileSync(path.join(agents, name, 'keys.json'), 'utf8')).iAddress === iAddress; } catch { return false; }
  }).map((name) => path.join(agents, name));
}

/** The entries in one folder's file. Throws if there is a file that can't be read. */
function load(folder) {
  const file = path.join(folder, FILENAME);
  let text;
  try {
    const aside = fs.readdirSync(folder).find((name) => name.startsWith(`${FILENAME}.unreadable-`));
    if (aside) throw blocked(path.join(folder, aside), 'an older version couldn\'t read it and put it aside');
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT' || e.code === 'ENOTDIR') return {};
    throw e.code === 'PAY_OLD_NOTES' ? e : blocked(file, e.message);
  }
  let all;
  try { all = JSON.parse(text); } catch { throw blocked(file, 'it isn\'t whole'); }
  if (!isObject(all)) throw blocked(file, 'it isn\'t what an older version wrote');
  return all;
}

/** Takes one entry away, if it is still this one: another program may have added its txid meanwhile. False if it isn't. */
function drop(folder, key, entry) {
  const file = path.join(folder, FILENAME);
  const lock = `${file}.lock`; // the one that 2.38.0 takes
  const token = acquireFileLockSync(lock);
  if (!token) throw blocked(file, 'another program holds its lock');
  try {
    const all = load(folder);
    if (JSON.stringify(all[key]) !== JSON.stringify(entry)) return false;
    delete all[key];
    replace(file, JSON.stringify(all, null, 2), { tmp: ownTmp(file) });
    return true;
  } finally { releaseFileLock(lock, token); }
}

/** When it may have left, at the latest that the entry says, and never later than now. */
function timeOf({ at, startedAt, sentAt }, now) {
  const times = [at, startedAt, sentAt].filter((t) => Number.isFinite(t) && t > 0);
  return times.length > 0 ? Math.min(now, Math.max(...times)) : now;
}

/** The older version is sending it at this moment. */
const isBeingSent = (entry, now) => !txidOf(entry) && typeof entry.owner === 'string'
  && now - timeOf(entry, now) < LONGEST_SEND_MS && ownerAlive(parseOwner(entry.owner)) === true;

const KINDS = [['job', ''], ['extension', 'ext:'], ['rework', 'rw:']];
const part = (n) => (Number(n) > 0 ? Number(n) : 0);

/**
 * @param {object} o
 * @param {string[]} o.folders - where an entry of this job may be
 * @param {string} o.jobId
 * @returns {Array<{kind: string, id: string, file: string, isBeingSent: boolean, note: object, drop: () => boolean}>} `id`: of the
 *   job, or of the extension that the payment is for. `note`: what it says, as in a note of hire-payment.js.
 * @throws PAY_OLD_NOTES when it can't be said
 */
function olderPayments({ folders, jobId, now = Date.now() }) {
  const found = [];
  for (const folder of folders) {
    const all = load(folder);
    for (const [kind, prefix] of KINDS) {
      const key = `${prefix}${jobId}`;
      if (!Object.hasOwn(all, key)) continue;
      const entry = all[key];
      const file = path.join(folder, FILENAME);
      if (!isObject(entry)) throw blocked(file, `its entry ${key} says nothing`);
      const id = kind === 'job' ? jobId : entry.extensionId;
      if (typeof id !== 'string' || !id) throw blocked(file, `its entry ${key} doesn't name the extension that was paid`);
      const legs = kind === 'rework' ? { agent: entry.legs?.agent !== false, fee: entry.legs?.fee !== false } : undefined;
      const amount = legs ? Number(((legs.agent ? part(entry.amount) : 0) + (legs.fee ? part(entry.fee) : 0)).toFixed(8)) : entry.amount;
      const txid = txidOf(entry);
      // `named`: the owner gave this id, and it may be wrong. One that an older version sent never makes room for another.
      const state = txid && entry.userSupplied === true ? 'named' : txid && !entry.ambiguous ? 'sent' : 'sending';
      found.push({
        kind, id, file, isBeingSent: isBeingSent(entry, now), drop: () => drop(folder, key, entry),
        note: { state, txid, amount, at: timeOf(entry, now), legs, ...(txid && state !== 'named' ? { isFinal: true } : {}), ...(txid && entry.status === 'refused' ? { refused: String(entry.refusedCode || '?') } : {}) },
      });
    }
  }
  return found;
}

/** The same from an older version's stamp of the wallet, which outlives the entry; null if it isn't of this job. The stamp stays. */
function olderStamp({ folder, jobId, now = Date.now() }) {
  let stamp;
  try { stamp = JSON.parse(fs.readFileSync(path.join(folder, 'wallet-pending.json'), 'utf8')); } catch { return null; } // unreadable: every payment waits for it already
  if (!isObject(stamp) || stamp.kind !== 'hire-pay' || stamp.jobId !== jobId || stamp.finish) return null; // `finish`: ours, and it has a note
  const txid = txidOf(stamp);
  return { state: txid && !stamp.ambiguous ? 'sent' : 'sending', txid, amount: stamp.amount, at: timeOf(stamp, now), ...(txid ? { isFinal: true } : {}) };
}

/** The refusal if one of these folders has a file that can't be read, or null. */
function whyBlocked(folders) {
  try { folders.forEach(load); return null; } catch (e) {
    if (e.code !== 'PAY_OLD_NOTES') throw e;
    return { code: e.code, message: e.message };
  }
}

module.exports = { FILENAME, FOLDER, blocked, whyBlocked, foldersOf, olderPayments, olderStamp };
