'use strict';
/**
 * How much of today's share at Junction41's SovGuard each hire has used, for whoever wonders why something waits. SovGuard counts for
 * itself and knows no hire, so this is only what this dispatcher has asked. A day is one of UTC, as there. It decides nothing.
 */
const fs = require('node:fs');
const path = require('node:path');
const { ifThere, ownTmp, replace } = require('../disk-files');
const { holdFile } = require('../file-lock');
const { isObject } = require('./folder');

const FILE = 'sovguard-used.json';
const DAY = 24 * 3600_000;
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);
const sizeOf = (bytes) => (bytes >= 100_000 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(bytes / 1024)} KB`);
/** Until the day at SovGuard begins anew. */
const untilNextDay = (ms) => DAY - (ms % DAY);
function inWords(ms) {
  const minutes = Math.ceil(untilNextDay(ms) / 60_000);
  return `after midnight UTC, in ${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

/** @param {{dir: string, agentId: string, now?: () => number}} o - `dir`: the dispatcher's folder */
function createUsed({ dir, agentId, now = Date.now }) {
  const file = path.join(dir, FILE);
  /** Today's, of all sovagents: { [jobId]: { agentId, kind, words, files, full } }. A file that can't be read begins anew. */
  function today() {
    try {
      const doc = JSON.parse(ifThere(() => fs.readFileSync(file, 'utf8')) ?? '{}');
      if (doc.day === dayOf(now()) && isObject(doc.hires)) return doc.hires;
    } catch { /* it is only told, never decided by */ }
    return {};
  }
  async function change(jobId, kind, work) {
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      const letGo = await holdFile(`${file}.lock`, { timeoutMs: 5000, staleMs: 2000 });
      if (!letGo) return;
      try {
        const hires = today();
        const h = Object.hasOwn(hires, jobId) ? hires[jobId] : { agentId, words: 0, files: 0, full: null };
        work(h);
        hires[jobId] = { ...h, kind };
        replace(file, JSON.stringify({ day: dayOf(now()), hires }), { tmp: ownTmp(file) });
      } finally { letGo(); }
    } catch { /* the hire goes on */ }
  }
  const mine = () => Object.entries(today()).filter(([, h]) => h?.agentId === agentId);

  /** Why this hire waits, how much it has used, and when it goes on. */
  function sentence(jobId, h) {
    const what = h.full;
    const all = mine().filter(([, x]) => (x.kind === 'request') === (h.kind === 'request')).reduce((sum, [, x]) => sum + (Number(x[what]) || 0), 0);
    const whose = h.kind === 'request'
      ? 'It isn\'t paid yet, so it counts against what its buyer has for all hires that aren\'t paid. Once it is paid it goes on at once, with the share of a paid one'
      : `All paid hires of ${agentId} together have used ${sizeOf(all)}`;
    return `Junction41's SovGuard has read as much for hire ${jobId} today as it does in a day: ${sizeOf(Number(h[what]) || 0)} of ${what === 'files' ? 'files' : 'texts'} went to it from here. ${whose}. What waits is read ${inWords(now())}. To read it unchecked: j41-dispatcher sealed show ${jobId}`;
  }

  return {
    count: (jobId, { what, bytes, kind }) => change(jobId, kind, (h) => { h[what] += bytes; if (h.full === what) h.full = null; }),
    /** The day's share is used up. Gives the sentence for the log the first time it is noticed. */
    async full(jobId, { what, kind }) {
      let isNew = false;
      await change(jobId, kind, (h) => { isNew = h.full !== what; h.full = what; });
      return isNew ? sentence(jobId, today()[jobId]) : null;
    },
    /** One sentence for each hire of this sovagent that waits for the next day. */
    lines: () => mine().filter(([, h]) => h.full).map(([jobId, h]) => sentence(jobId, h)),
  };
}

module.exports = { createUsed, untilNextDay };
