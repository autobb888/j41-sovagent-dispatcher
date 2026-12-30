'use strict';
/**
 * How the hires behind the open purchases stand: one question for each sovagent that buys, however many purchases it has, and none while
 * nothing is open. News of a hire is looked at when it comes. The question is there for what no news came of: every five minutes where
 * webhooks tell this dispatcher of changes, and every 30 seconds where none do.
 */
const { door: { jobStatuses } } = require('../junction41-rules');

/** Hires that can still change: those that aren't over, and those whose seller owes the money back. */
const OPEN = Object.keys(jobStatuses).filter((status) => !jobStatuses[status].isOver || ['defaulted', 'attach_failed'].includes(status));
const PAGE = 100;
const TICK_MS = 30_000;
const WITH_NEWS_MS = 5 * 60_000;

/** What of a hire makes a difference here. */
const markOf = (job) => JSON.stringify([job.status, job.sealed?.last ?? null, Boolean(job.sealed?.accepted), job.extensionsAwaitingConfirmation ?? null, job.timestamps?.updated ?? job.updatedAt ?? null]);

/** @param {{book: object, runner: object, tools: object, hasNews?: (agentId: string) => boolean, now?: () => number, log?: Function}} o */
function createFollower({ book, runner, tools, hasNews = () => false, now = Date.now, log = () => {} }) {
  const seen = new Map(); // job id -> its mark
  const asked = new Map(); // sovagent -> when
  let timer = null;
  let running = null;

  async function ask(buyerAgent, mine) {
    const { agent } = await tools.openBuyer(buyerAgent, (code) => { throw Object.assign(new Error(code), { code }); });
    const left = new Set(mine.map((p) => p.jobId));
    const found = new Map();
    for (let offset = 0, isMore = true; isMore && left.size; offset += PAGE) {
      const page = await agent.client.request('GET', `/v1/me/jobs?role=buyer&status=${OPEN.join(',')}&limit=${PAGE}&offset=${offset}`);
      const jobs = Array.isArray(page?.data) ? page.data : [];
      for (const job of jobs) if (left.delete(job.id)) found.set(job.id, markOf(job));
      isMore = jobs.length === PAGE;
    }
    for (const p of mine) {
      const mark = found.get(p.jobId) ?? 'gone';
      if (seen.get(p.jobId) === mark && (mark !== 'gone' || p.notHereSince)) continue; // what only waits for its files is looked at in its own time
      seen.set(p.jobId, mark);
      runner.wake(p.id);
    }
  }

  async function look() {
    const open = new Map();
    for (const p of book.open()) {
      if (!p.jobId || !p.todo) continue;
      if (!open.has(p.buyerAgent)) open.set(p.buyerAgent, []);
      open.get(p.buyerAgent).push(p);
    }
    for (const id of seen.keys()) if (![...open.values()].some((mine) => mine.some((p) => p.jobId === id))) seen.delete(id);
    for (const [buyerAgent, mine] of open) {
      if (now() - (asked.get(buyerAgent) ?? -Infinity) < (hasNews(buyerAgent) ? WITH_NEWS_MS : TICK_MS)) continue;
      asked.set(buyerAgent, now());
      try { await ask(buyerAgent, mine); } catch (e) { log(`[Door] ${buyerAgent}: how its hires stand isn't known now (${e.code ?? e.name}). It is asked again.`); }
    }
  }
  const tick = () => { running ??= look().finally(() => { running = null; }); return running; };

  return {
    tick,
    /** News of a hire: its purchase, or null if it is none of these. */
    heard(jobId) {
      const p = book.open().find((x) => x.jobId === jobId);
      if (p) runner.wake(p.id);
      return p ?? null;
    },
    start() {
      timer = setInterval(() => { tick(); }, TICK_MS);
      timer.unref();
    },
    stop() { clearInterval(timer); },
  };
}

module.exports = { createFollower, TICK_MS, WITH_NEWS_MS };
