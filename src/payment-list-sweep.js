'use strict';
/**
 * The check of the payment list (financial-allowlist.json, `active_jobs`), every 10 minutes: takes away the entries of hires that
 * are over, and stops all payments of this computer after half an hour without an answer of Junction41, until one comes.
 *
 * The MCP server writes into the same list. Beside a hire's own entry it has `fee-<job id>` for the platform's fee, and
 * versions before 2.3.0 left that one behind.
 */
const OUTAGE_MS = 30 * 60 * 1000;
/** After these nothing goes to anybody for this hire. Any other state keeps the entry, also one that isn't known here. */
const OVER = new Set(['completed', 'resolved', 'resolved_rejected', 'cancelled', 'defaulted', 'attach_failed', 'failed', 'refunded']);
/**
 * A payment that died fails its hire, and the buyer may pay it once more. Junction41 tells only the buyer, so it can't be asked here.
 * What the MCP server noted for such a hire (its entries have an `amount`) stays: it takes them away itself when no payment can follow.
 */
const mayBePaidAgain = (status, entry) => status === 'failed' && entry.amount !== undefined;
/** What stands before Junction41 (its proxy, Cloudflare) answers with these while Junction41 itself is away. */
const NOT_FROM_JUNCTION41 = new Set([502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 527, 530]);

const hireOf = (jobId) => String(jobId).replace(/^fee-/, '');
const isAnswer = ({ statusCode }) => statusCode >= 400 && !NOT_FROM_JUNCTION41.has(statusCode);

/**
 * @param {() => {active_jobs: {jobId: string}[]}} o.load, @param {(jobId: string) => void} o.remove - one entry of the list
 * @param {() => boolean} o.isSuspended, @param {(on: boolean, now?: number) => void} o.suspend - for every program here, and
 *   over a restart
 * @param {object} o.client - a J41Client that isn't signed in: a job's state is public, so a sovagent that can't sign in is no outage
 * @returns {() => Promise<void>} one round
 */
function createPaymentListSweep({ load, remove, isSuspended, suspend, client, now = Date.now, log = console.log }) {
  let silentSince = null;
  const answered = () => {
    silentSince = null;
    // Whoever stopped the payments, and whenever: an answer is enough to go on.
    if (isSuspended()) { suspend(false); log('[allowlist-sweep] Junction41 answers: payments go on'); }
  };

  return async function sweep() {
    const entries = load().active_jobs;
    if (entries.length === 0) {
      silentSince = null;
      if (!isSuspended()) return;
      // Nothing to ask about is no sign that Junction41 is there.
      try { await client.getChainInfo(); answered(); } catch (e) {
        log(`[allowlist-sweep] payments are still stopped: Junction41 doesn't answer (${String(e.message || e).slice(0, 60)})`);
      }
      return;
    }

    let isThere = false;
    for (const id of new Set(entries.map((e) => hireOf(e.jobId)))) {
      let over = null;
      try {
        const job = await client.getJob(id);
        if (!job || typeof job.status !== 'string') throw new Error('the answer names no status');
        isThere = true;
        if (OVER.has(job.status)) over = job.status;
      } catch (e) {
        if (isAnswer(e)) isThere = true;
        if (e.statusCode === 404 && e.code === 'NOT_FOUND') over = 'Junction41 has no such job';
        else log(`[allowlist-sweep] no status for ${id}: ${String(e.message || e).slice(0, 120)}`);
      }
      if (!over) continue;
      const gone = entries.filter((e) => hireOf(e.jobId) === id && !mayBePaidAgain(over, e));
      for (const { jobId } of gone) remove(jobId);
      if (gone.length > 0) log(`[allowlist-sweep] Removed ${id} (${over})`);
    }
    if (isThere) { answered(); return; }

    silentSince ??= now();
    if (now() - silentSince >= OUTAGE_MS && !isSuspended()) {
      suspend(true, now());
      log('[allowlist-sweep] Junction41 didn\'t answer for half an hour: ALL payments of this computer are stopped until it does');
    }
  };
}

module.exports = { createPaymentListSweep };
