'use strict';
/**
 * The data that a buyer has ordered from this computer: the list of it for `data-purchases` and `doctor`, and what `start`
 * does with a purchase that a command began. All of it is read from the purchases' files (data-purchase-files.js).
 */
const fs = require('node:fs');
const path = require('node:path');
const { isSealedPurchase, nameOf, purchasesDir, deliveryDir, readPurchase, readPurchases } = require('./data-purchase-files');
const { DAY_MS, factsOf, minute } = require('./dataset-sale-buyer');
const { deliveryNo, isOpen, isInQuestion, disputeCommand, disputeSoFar } = require('./dataset-sale-dispute');
const { printableText } = require('./hire');
const { readersLine } = require('./who-can-read');
const { purchaseKey } = require('./sale-key');

/** How an order ended that brought no data. */
const ENDS = { declined: 'the seller declined it', unanswered: 'the seller didn\'t answer in time', closed: 'it wasn\'t paid in full in time' };

/** Bought by a program through the local door, which goes on with it by itself and lists it: `j41-dispatcher purchases`. */
const isOfProgram = (state) => Boolean(state?.purchase);

/** One purchase: what was ordered, how far it is, and the command that goes on with it. */
function rowOf(state, { agentDir, buyerId, now }) {
  const { step, jobId, over, wrong, partsExpireAt, files = [], record } = state;
  const isOver = Date.parse(partsExpireAt) <= now;
  const isDated = Date.parse(partsExpireAt) > 0; // a file may lack it: then nothing is said of a time
  const canDispute = isOver ? '' : isDated ? ` You can open a dispute until ${minute(partsExpireAt)}.` : ' You can open a dispute for 7 days after the payment.';
  const run = (name) => `j41-dispatcher ${name} ${buyerId} ${jobId}`;
  const isSecond = deliveryNo(state) === 2;
  const soFar = disputeSoFar(state, { open: run('data-open'), buyerId });
  const name = nameOf(record);
  const far = wrong ? `Paid, and it isn't what was ordered${isSecond ? ', the second time either' : ''}.` : step === 'opened' ? 'Opened.' : isSecond ? `The seller sent the ${name} again, and it isn't opened yet.` : 'Paid, and not opened.';
  const at = over ? { how: `It ended without ${name === 'skill' ? 'the skill' : 'data'}: ${ENDS[over.stage] || 'it was cancelled'}.` }
    : step === 'keyed' ? { how: 'Nobody knows yet whether the order arrived. Run the same `hire` command again: it looks for it first.' }
      : ['hired', 'sealed'].includes(step) ? { how: 'Ordered, and not paid.', next: run('pay') }
        : ['paying', 'paid'].includes(step) ? { how: 'A payment is on its way.', next: run('pay') }
          : soFar ? { how: `${far} ${soFar.says}`, next: soFar.next ?? (wrong ? undefined : run('data-open')) }
            : wrong ? { how: `${far}${canDispute}`, next: isOver ? undefined : disputeCommand({ buyerId, jobId, state }, wrong) }
              : step === 'opened' ? { how: `${far}${canDispute}`, next: run('data-open') }
                : { how: `${far} ${isOver ? 'Junction41 has deleted its copy: it opens only if all of it was fetched before.' : `Open it ${isDated ? `by ${minute(partsExpireAt)}: then` : 'within 7 days after the payment: after that'} Junction41 deletes its copy, and you can't open a dispute any more.`}`, next: run('data-open') };
  return {
    ...factsOf(state), kind: name, sealed: isSealedPurchase(state), title: printableText(record.title, 120), openBy: partsExpireAt, ...(isSecond && { deliveryNumber: 2 }), files, storedIn: fs.existsSync(deliveryDir(agentDir, state)) ? deliveryDir(agentDir, state) : undefined, ended: over, wrong, dispute: state.dispute, ...at,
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
    if (isOfProgram(state)) continue;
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
    '', ...['data', 'skill'].flatMap((kind) => [true, false].filter((isSealed) => purchases.some((p) => p.kind === kind && p.sealed === isSealed)).map((isSealed) => readersLine({ kind, isSealed }))),
  ];
}

/** Not opened yet, and nothing speaks against trying. */
const isUnopened = (state) => state?.jobId && state.step !== 'opened' && !state.over && !state.wrong;
/** Junction41 may have something new about it: how a dispute ended, or a second delivery. */
const isAwaited = (state) => state?.jobId && !state.over && isInQuestion(state);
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
    for (const state of readPurchases(agentDir).filter((s) => isPaid(s) && !isOfProgram(s))) {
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
    detail: `${locked.length ? `What was paid for can't be opened here: ${shown(locked)}. Put the right file back from a backup. ` : ''}Paid and not opened: ${shown(lines)}.`,
  };
}

/** What a person paid for and didn't open yet, as `listPurchases` says it. A file that says too little is named there. */
const unopened = ({ agentDir, buyerId, now = Date.now() }) => readPurchases(agentDir).filter((s) => isPaid(s) && !isOfProgram(s)).flatMap((state) => {
  try { return [rowOf(state, { agentDir, buyerId, now })]; } catch { return []; }
});

// ── while the dispatcher runs ───────────────────────────────────────────────

/** A command that pays is at it first, and puts the data where the person said. This only goes on where that one was stopped. */
const FIRST_LOOK_MS = 2 * 60_000;
const TRIES = 6;
/** How often it is asked what came of an open dispute. Junction41 says it too, but that can get lost. */
const ASK_AGAIN_MS = 60 * 60_000;

/**
 * Goes on with purchases that a command began and didn't end.
 * @param {object} o
 * @param {(agentInfo: object) => string} o.agentDir
 * @param {(agentInfo: object, jobId: string, more: {onlyNewer: boolean}) => Promise<object>} o.open - openSale for this one
 * @param {(line: string) => void} o.log
 */
function createPurchases({ agentDir, open, log, wait = (ms, run) => { setTimeout(run, ms).unref(); }, every = (ms, run) => { setInterval(run, ms).unref(); } }) {
  const going = new Set();
  const news = new Set(); // what was heard of these isn't looked at yet
  let turn = Promise.resolve();
  const stateOf = (agentInfo, jobId) => { try { return readPurchases(agentDir(agentInfo)).find((s) => s?.jobId === jobId); } catch { return undefined; } };

  async function goOn(agentInfo, jobId, tries) {
    const hasNews = news.delete(jobId);
    const state = stateOf(agentInfo, jobId);
    const onlyNewer = !isUnopened(state);
    if (onlyNewer && !(hasNews && state && !state.over)) { going.delete(jobId); return; }
    const { ok, code, message, retryable } = await open(agentInfo, jobId, { onlyNewer });
    const after = stateOf(agentInfo, jobId);
    // Data that is wrong is said at once, also if the seller's signature is still to be checked.
    if (!ok && retryable && tries < TRIES && after && (isUnopened(after) || (onlyNewer && deliveryNo(after) === deliveryNo(state)))) {
      if (onlyNewer) news.add(jobId);
      look(agentInfo, jobId, tries + 1);
      return;
    }
    going.delete(jobId);
    // Not confirmed yet: Junction41 says when it is.
    if (!['DATA_NOT_PAID', 'NOTHING_NEW'].includes(code)) log(`[Data] ${agentInfo.id}: ${message}`);
    if (news.has(jobId)) look(agentInfo, jobId); // heard while that one ran
  }
  /** One at a time, because each may need half a gigabyte of memory. */
  function look(agentInfo, jobId, tries = 1) {
    going.add(jobId);
    wait(FIRST_LOOK_MS * 2 ** (tries - 1), () => { inTurn(() => goOn(agentInfo, jobId, tries)); });
  }
  function inTurn(work) {
    const is = turn.then(work);
    turn = is.catch(() => {});
    return is;
  }
  const begin = (agentInfo, jobId) => { if (!going.has(jobId)) look(agentInfo, jobId); };
  /** Junction41 has something new about a purchase, or may have. */
  const ask = (agentInfo, jobId) => { news.add(jobId); begin(agentInfo, jobId); };
  function eachOf(agents, run) {
    for (const agentInfo of agents) {
      let states = [];
      try { states = readPurchases(agentDir(agentInfo)); } catch (e) { log(`[Data] ${agentInfo.id}: the purchases can't be read (${e.code}).`); }
      for (const state of states.filter((s) => !isOfProgram(s))) run(agentInfo, state);
    }
  }

  return {
    /** Opens other data in the same turn. */
    inTurn,
    /** What Junction41 says of a job. True if it is a purchase of this agent: then nothing of it is a job to do here. */
    heard(agentInfo, event, jobId, { reason, deliveryNumber, deliverAgainBy, action } = {}) {
      if (!['job.accepted', 'job.delivered', 'job.data_expiring', 'job.cancelled', 'job.declined', 'job.delivery_check_failed', 'job.dispute.resolved'].includes(event)) return false;
      const state = stateOf(agentInfo, jobId);
      if (!state) return false;
      if (isOfProgram(state)) return true;
      const what = `[Data] ${agentInfo.id}: your order ${jobId}`;
      const name = nameOf(state.record);
      if (['job.delivered', 'job.data_expiring'].includes(event)) {
        if (deliveryNumber > 1 && deliveryNo(state) === 1) ask(agentInfo, jobId);
        else if (isUnopened(state)) begin(agentInfo, jobId);
      } else if (event === 'job.delivery_check_failed') {
        ask(agentInfo, jobId);
        log(`${what}: Junction41 checked the ${name}, and it isn't what was sold. The seller has ${Date.parse(deliverAgainBy) > 0 ? `until ${minute(deliverAgainBy)}` : 'a day'} to send the right ${name}. You don't have to do anything: it is opened here when it comes. If it doesn't, the seller owes you the whole amount.`);
      } else if (event === 'job.dispute.resolved') {
        ask(agentInfo, jobId);
        log(`${what}: ${action === 'defaulted' ? `the right ${name} didn't come, so the seller owes you the whole amount. Junction41 tells you when it is paid back.` : `your dispute is closed${action ? ` (${printableText(action, 40)})` : ''}.`}`);
      } else if (event === 'job.accepted') log(`${what} is ready. Pay for it with: j41-dispatcher pay ${agentInfo.id} ${jobId}`);
      else log(`${what} has ended${reason ? ` (${printableText(reason, 60)})` : ''}. What became of it, and of a payment for it: j41-dispatcher pay ${agentInfo.id} ${jobId}`);
      return true;
    },
    /** At the start: what was paid before and not opened, and what may have come again since. From then on every hour what is disputed. */
    sweep(agents) {
      eachOf(agents, (agentInfo, state) => {
        if (isPaid(state)) begin(agentInfo, state.jobId);
        else if (isAwaited(state)) ask(agentInfo, state.jobId);
      });
      every(ASK_AGAIN_MS, () => eachOf(agents, (agentInfo, state) => { if (isAwaited(state) && isOpen(state)) ask(agentInfo, state.jobId); }));
    },
  };
}

module.exports = { listPurchases, unopened, purchaseLines, checkPurchases, createPurchases };
