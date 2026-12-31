'use strict';
// Pure operations over an array of reactivation entries. No I/O, no docker.
// Persistence is handled by config.js; scheduling/respawn by cli.js.

const { firstRules } = require('./junction41-rules');

/**
 * How long a pause of this hire lasts, in minutes, as Junction41 says it. An older one doesn't, and there the rules of its day hold. Null where the hire
 * can't be paused at all: then it waits here for something else, and no time of a pause ends that.
 */
const pauseMinutes = (job) => { const said = job?.lifecycle?.pauseTTL; return said == null ? firstRules.pauseMinutes : Number(said) > 0 ? Number(said) : null; };

function has(q, jobId) { return q.some(e => e.job.id === jobId); }

function enqueue(q, entry) {
  if (has(q, entry.job.id)) return q;
  q.push(entry);
  return q;
}

function markReady(q, jobId) {
  const e = q.find(x => x.job.id === jobId);
  if (!e) return false;
  e.readyToRespawn = true;
  return true;
}

function nextReady(q) {
  const ready = q.filter(e => e.readyToRespawn);
  if (ready.length === 0) return null;
  return ready.reduce((a, b) => (b.pausedAt < a.pausedAt ? b : a));
}

function removeJob(q, jobId) {
  const i = q.findIndex(e => e.job.id === jobId);
  if (i >= 0) q.splice(i, 1);
  return q;
}

function findExpired(q, nowMs) {
  return q.filter(e => e.pauseTtlMin > 0 && nowMs - e.pausedAt >= e.pauseTtlMin * 60000);
}

module.exports = { pauseMinutes, has, enqueue, markReady, nextReady, removeJob, findExpired };
