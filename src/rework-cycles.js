'use strict';
/**
 * The reworks of each hire, as its seller counts them: how many were offered, and how many were delivered. The policy's `maxReworkCycles` is held against
 * those that were delivered. One that the buyer declined or didn't pay, or that never came, takes nothing from what the buyer is promised.
 *
 * Kept in a file (rework-cycles.json), because a dispute outlives its worker and the dispatcher's own run. A delivery is told by its time at Junction41:
 * another one than at the last offer means that this rework came.
 *
 *   { [jobId]: { offered, delivered, at } }   `at`: when the work had last been delivered as the last one was offered, null: never
 *
 * Until 2.42 there was one number, of the offers. It says nothing of what was delivered, so none of those is held against anybody.
 */
const fs = require('node:fs');

/** Undefined: Junction41 couldn't be asked. */
const deliveryOf = (job) => (job?.timestamps ? job.timestamps.delivered ?? null : undefined);
const count = (n) => (Number.isInteger(n) && n > 0 ? n : 0);

function readReworks(file) {
  try {
    const all = JSON.parse(fs.readFileSync(file, 'utf8'));
    return all && typeof all === 'object' ? all : {};
  } catch { return {}; } // absent is normal, and a damaged one must not keep an answer to a dispute back
}

const lineOf = (all, jobId) => {
  const is = Object.hasOwn(all, jobId) ? all[jobId] : null;
  return is && typeof is === 'object' ? is : { offered: is };
};
/** How many were offered: the number of the last one, under which its payment is noted. */
const offeredOf = (all, jobId) => count(lineOf(all, jobId).offered);
/** How many were delivered. `job`: as Junction41 shows it now. */
function deliveredOf(all, jobId, job) {
  const { delivered, at } = lineOf(all, jobId);
  const last = deliveryOf(job);
  return count(delivered) + (at !== undefined && last !== undefined && last !== at ? 1 : 0);
}

/** One more was offered. Returns its number, null: it couldn't be written down, which never fails the answer. */
function noteOffer(file, jobId, job) {
  try {
    const all = readReworks(file);
    const offered = offeredOf(all, jobId) + 1;
    all[jobId] = { offered, delivered: deliveredOf(all, jobId, job), at: deliveryOf(job) };
    fs.writeFileSync(`${file}.tmp`, JSON.stringify(all, null, 2), { mode: 0o600 });
    fs.renameSync(`${file}.tmp`, file); // whole or not at all: a torn file would lift the limit
    return offered;
  } catch (e) {
    console.error(`  ⚠️  The rework that was offered for ${String(jobId).slice(0, 8)} couldn't be noted: ${e.message}`);
    return null;
  }
}

module.exports = { readReworks, offeredOf, deliveredOf, noteOffer };
