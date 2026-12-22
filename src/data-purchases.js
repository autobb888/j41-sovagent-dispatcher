'use strict';
/**
 * The data that a buyer has ordered from this computer: the list of it for `data-purchases` and `doctor`, and what `start`
 * does with a purchase that a command began. All of it is read from the purchases' files (data-purchase-files.js).
 */
const fs = require('node:fs');
const path = require('node:path');
const { purchasesDir, partsDir, readPurchase, readPurchases } = require('./data-purchase-files');
const { DAY_MS, factsOf, minute } = require('./dataset-sale-buyer');
const { printableText } = require('./hire');
const { purchaseKey } = require('./sale-key');

/** How an order ended that brought no data. */
const ENDS = { declined: 'the seller declined it', unanswered: 'the seller didn\'t answer in time', closed: 'it wasn\'t paid in full in time' };

/** One purchase: what was ordered, how far it is, and the command that goes on with it. */
function rowOf(state, { agentDir, buyerId, now }) {
  const { step, jobId, over, wrong, partsExpireAt, files = [], record } = state;
  const isOver = Date.parse(partsExpireAt) <= now;
  const isDated = Date.parse(partsExpireAt) > 0; // a file may lack it: then nothing is said of a time
  const canDispute = isOver ? '' : isDated ? ` You can open a dispute until ${minute(partsExpireAt)}.` : ' You can open a dispute for 7 days after the payment.';
  const run = (name) => `j41-dispatcher ${name} ${buyerId} ${jobId}`;
  const at = over ? { how: `It ended without data: ${ENDS[over.stage] || 'it was cancelled'}.` }
    : step === 'keyed' ? { how: 'Nobody knows yet whether the order arrived. Run the same `hire` command again: it looks for it first.' }
      : ['hired', 'sealed'].includes(step) ? { how: 'Ordered, and not paid.', next: run('pay') }
        : ['paying', 'paid'].includes(step) ? { how: 'A payment is on its way.', next: run('pay') }
          : wrong ? { how: `Paid, and it isn't what was ordered.${canDispute}`, next: isOver ? undefined : `${run('dispute')} --reason "The data isn't what I ordered: ${wrong.join(', ')}"` }
            : step === 'opened' ? { how: `Opened.${canDispute}`, next: run('data-open') }
              : { how: `Paid, and not opened. ${isOver ? 'Junction41 has deleted its copy: it opens only if all of it was fetched before.' : `Open it ${isDated ? `by ${minute(partsExpireAt)}: then` : 'within 7 days after the payment: after that'} Junction41 deletes its copy, and you can't open a dispute any more.`}`, next: run('data-open') };
  return {
    ...factsOf(state), title: printableText(record.title, 120), openBy: partsExpireAt, files, storedIn: fs.existsSync(partsDir(agentDir, state)) ? partsDir(agentDir, state) : undefined, ended: over, wrong, ...at,
  };
}

/** Every purchase of this buyer, the newest first, and the files that say nothing any more. */
function listPurchases({ agentDir, buyerId, now = Date.now() }) {
  const names = fs.existsSync(purchasesDir(agentDir)) ? fs.readdirSync(purchasesDir(agentDir)).filter((name) => name.endsWith('.json')) : [];
  const purchases = [];
  const damaged = [];
  for (const name of names) {
    const file = path.join(purchasesDir(agentDir), name);
    const state = readPurchase(file);
    if (state && !state.terms) continue; // it has only a number
    try { purchases.push([Date.parse(state.at), rowOf(state, { agentDir, buyerId, now })]); } catch { damaged.push(file); } // one that says too little doesn't hide the others
  }
  return { purchases: purchases.sort(([a], [b]) => b - a).map(([, row]) => row), damaged };
}

/** The same for a person. */
function purchaseLines({ purchases, damaged }) {
  if (purchases.length + damaged.length === 0) return ['Nothing was bought from here yet.'];
  return [
    ...purchases.flatMap((p) => [
      `${p.title} (${p.datasetId}, edition ${p.edition}): ${p.buy === 'whole' ? 'all of it' : `${p.rows} ${p.rows === 1 ? 'row' : 'rows'}`}, for ${p.amount} ${p.currency} and the fee`,
      `  ${p.how}`, ...p.files.map((file) => `  It is in ${file}`), ...(p.next ? [`  ${p.next}`] : []),
    ]),
    ...damaged.map((file) => `${file} can't be read. Put it back from a backup.`),
  ];
}

/** Not opened yet, and nothing speaks against trying. */
const isUnopened = (state) => state?.jobId && state.step !== 'opened' && !state.over && !state.wrong;
const isPaid = (state) => isUnopened(state) && ['paying', 'paid', 'released'].includes(state.step);

/**
 * What `doctor` says of data that is paid and not opened: {status, detail, next}, or null if there is none.
 * @param {{id: string, agentDir: string, iAddress: string}[]} buyers
 */
async function checkPurchases(buyers, now = Date.now()) {
  const lines = [];
  const locked = [];
  let next;
  for (const { id, agentDir, iAddress } of buyers) {
    for (const state of readPurchases(agentDir).filter(isPaid)) {
      const days = Math.floor((Date.parse(state.partsExpireAt) - now) / DAY_MS);
      let row;
      try { row = rowOf(state, { agentDir, buyerId: id, now }); } catch { continue; } // `data-purchases` names a file that says too little
      const when = state.step !== 'released' ? 'its payment isn\'t confirmed yet' : Number.isNaN(days) ? 'within 7 days after the payment' : days < 0 ? 'Junction41 has deleted its copy' : days === 0 ? 'less than a day left' : `${days} ${days === 1 ? 'day' : 'days'} left`;
      lines.push(`${row.datasetId} for ${id} (${when}): ${row.next}`);
      next ??= row.next;
      try { await purchaseKey(agentDir, iAddress, state); } catch (e) {
        if (!e.isSecret) throw e;
        locked.push(`${row.datasetId} for ${id}, because ${e.message}`);
      }
    }
  }
  if (lines.length === 0) return null;
  const shown = (all) => `${all.slice(0, 3).join('; ')}${all.length > 3 ? `; and ${all.length - 3} more` : ''}`;
  return {
    status: locked.length ? 'fail' : 'warn', next,
    detail: `${locked.length ? `Data that was paid for can't be opened here: ${shown(locked)}. Put the right file back from a backup. ` : ''}Paid and not opened: ${shown(lines)}.`,
  };
}

// ── while the dispatcher runs ───────────────────────────────────────────────

/** A command that pays is at it first, and puts the data where the person said. This only goes on where that one was stopped. */
const FIRST_LOOK_MS = 2 * 60_000;
const TRIES = 6;

/**
 * Goes on with purchases that a command began and didn't end.
 * @param {object} o
 * @param {(agentInfo: object) => string} o.agentDir
 * @param {(agentInfo: object, jobId: string) => Promise<object>} o.open - openSale for this one
 * @param {(line: string) => void} o.log
 */
function createPurchases({ agentDir, open, log, wait = (ms, run) => { setTimeout(run, ms).unref(); } }) {
  const going = new Set();
  let turn = Promise.resolve();
  const stateOf = (agentInfo, jobId) => { try { return readPurchases(agentDir(agentInfo)).find((s) => s?.jobId === jobId); } catch { return undefined; } };

  async function goOn(agentInfo, jobId, tries) {
    if (!isUnopened(stateOf(agentInfo, jobId))) { going.delete(jobId); return; }
    const { ok, code, message, retryable } = await open(agentInfo, jobId);
    // Data that is wrong is said at once, also if the seller's signature is still to be checked.
    if (!ok && retryable && tries < TRIES && isUnopened(stateOf(agentInfo, jobId))) { look(agentInfo, jobId, tries + 1); return; }
    going.delete(jobId);
    // Not confirmed yet: Junction41 says when it is.
    if (code !== 'DATA_NOT_PAID') log(`[Data] ${agentInfo.id}: ${message}`);
  }
  /** One at a time, because each may need half a gigabyte of memory. */
  function look(agentInfo, jobId, tries = 1) {
    going.add(jobId);
    wait(FIRST_LOOK_MS * 2 ** (tries - 1), () => { turn = turn.then(() => goOn(agentInfo, jobId, tries)); });
  }
  const begin = (agentInfo, jobId) => { if (!going.has(jobId)) look(agentInfo, jobId); };

  return {
    /** What Junction41 says of a job. True if it is a purchase of this agent: then nothing of it is a job to do here. */
    heard(agentInfo, event, jobId, { reason } = {}) {
      if (!['job.accepted', 'job.delivered', 'job.data_expiring', 'job.cancelled', 'job.declined'].includes(event)) return false;
      const state = stateOf(agentInfo, jobId);
      if (!state) return false;
      const what = `[Data] ${agentInfo.id}: your order ${jobId}`;
      if (['job.delivered', 'job.data_expiring'].includes(event)) {
        if (isUnopened(state)) begin(agentInfo, jobId);
      } else if (event === 'job.accepted') log(`${what} is ready. Pay for it with: j41-dispatcher pay ${agentInfo.id} ${jobId}`);
      else log(`${what} has ended${reason ? ` (${printableText(reason, 60)})` : ''}. What became of it, and of a payment for it: j41-dispatcher pay ${agentInfo.id} ${jobId}`);
      return true;
    },
    /** At the start: what was paid before, and not opened. */
    sweep(agents) {
      for (const agentInfo of agents) {
        let states = [];
        try { states = readPurchases(agentDir(agentInfo)); } catch (e) { log(`[Data] ${agentInfo.id}: the purchases can't be read (${e.code}).`); }
        for (const state of states.filter(isPaid)) begin(agentInfo, state.jobId);
      }
    },
  };
}

module.exports = { listPurchases, purchaseLines, checkPurchases, createPurchases };
