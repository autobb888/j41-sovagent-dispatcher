'use strict';
/**
 * The sales of datasets in the dispatcher. cli.js gives every order that passed its checks of who may buy and of the
 * price to `offer`, and each poll to `tend`. The answer itself is dataset-sale-seller.js. Here is what the program needs
 * around it: what the seller reads, and the deleting of what finished sales left.
 *
 * Nothing is ever accepted by hand for a sale, awaited for payment or started: Junction41 gives the buyer the data when
 * the payment is confirmed, whether this program runs then or not.
 */
const fs = require('node:fs');
const { saleAmount } = require('@junction41/sovagent-sdk/sovdata');
const { createSaleSeller, createWorkshop, diskDetail, WAITING } = require('./dataset-sale-seller');
const { DONE, isSaleOf, namesIn, openSales, pathsOf, readSale, salesDir } = require('./dataset-sale-files');

const HOUR_MS = 3600 * 1000;
/** How often the files of finished sales are looked through. There may be 100,000 of them, so a thread of its own does it. */
const CLEAN_EVERY_MS = 6 * HOUR_MS;
const CLEAN_MAX_MS = 10 * 60_000;

/** What the buyer pays the seller, as the buyer signed it: {amount, currency}. Nothing, where the file doesn't say it. */
function priceIn(state) {
  try {
    const { order: { terms }, record } = state;
    return { amount: Number(saleAmount(terms)), currency: (terms.buy === 'whole' ? record.wholePrice : record.pricing).currency };
  } catch { return {}; }
}

const readNote = (agentDir, jobId) => {
  try { return readSale(pathsOf(agentDir, jobId).file); } catch { return null; }
};

/**
 * Takes the options of createSaleSeller, and:
 * @param {(jobId: string) => boolean} o.firstTime - true the first time that it is asked for a job, also after a restart
 */
function createSales({ firstTime, ...options }) {
  const { agents, agentDir, bus = {}, log = console.log, now = () => new Date() } = options;
  const seller = createSaleSeller(options);
  const inWorker = createWorkshop({ deletePast: CLEAN_MAX_MS });
  const notCleaned = new Set(); // the agents that the seller was told of
  const halfOrders = new Set(); // likewise
  let cleanedAt = -Infinity;
  let cleaning = Promise.resolve();
  let disputed = new Set(); // the sales that a complaint was heard of since the last cleaning

  async function clean(unheard, kept) {
    for (const agentInfo of agents()) {
      const dir = agentDir(agentInfo);
      if (unheard.has(agentInfo.id)) continue;
      if (!fs.existsSync(salesDir(dir))) continue; // there may be a hundred agents that never sold a dataset
      try {
        await inWorker('deletePast', { agentDir: dir, now: now().getTime(), disputed: kept });
        notCleaned.delete(agentInfo.id);
      } catch (e) {
        if (!notCleaned.has(agentInfo.id)) {
          log(`[Sale] The files of finished sales of ${agentInfo.id} can't be deleted, and neither can the editions that were sold (${diskDetail(e, dir)}). `
            + 'Look at the disk, and at who owns the file. If it can\'t be mended, delete it.');
        }
        notCleaned.add(agentInfo.id);
      }
    }
  }

  return {
    offer(agentInfo, job) {
      halfOrders.delete(job.id);
      seller.offer(agentInfo, job);
    },
    /** It is known to be a sale, but Junction41's answer doesn't say how it stands. Every poll asks again. */
    notNow(jobId) {
      if (halfOrders.has(jobId)) return;
      halfOrders.add(jobId);
      log(`[Sale] ${jobId}: Junction41 says only a part of this order just now. Nothing is done for it, and the next poll asks again.`);
    },
    lookAgain: seller.lookAgain,
    disputed(agentInfo, jobId, by) {
      disputed.add(jobId);
      seller.disputed(agentInfo, jobId, by);
    },
    isOpen: seller.isOpen,
    waiting: seller.waiting,
    /** For every poll: goes on with what an earlier program left. */
    tend: () => seller.resume(),
    /**
     * For every poll, once it has asked Junction41 what is disputed: deletes what is past its time. A complaint may have come
     * while no program ran here, and the same data may be asked for once more.
     * @param {Set<string>} [unheard] - the agents whose disputes couldn't be asked for: their files stay
     */
    tidy(unheard = new Set()) {
      const since = now().getTime() - cleanedAt;
      if (since >= 0 && since < CLEAN_EVERY_MS) return; // less than none: the clock was set back
      cleanedAt = now().getTime();
      cleaning = clean(unheard, [...disputed]);
      disputed = new Set();
    },
    /** The buyer has paid, and has the data. Says it once, however often and from wherever it is heard: not for data that was sent again. */
    sold(agentInfo, jobId, { buyerVerusId, deliveryNumber, sale } = {}) {
      if (!firstTime(jobId) || deliveryNumber > 1 || (sale && sale.deliveryNumber > 1)) return;
      const { amount, currency } = priceIn(readNote(agentDir(agentInfo), jobId));
      bus.emitEvent?.('job.released', { jobId, agentId: agentInfo.id, buyerVerusId, amount, currency });
      log(`[Sale] ${jobId}: sold${amount === undefined ? '' : ` for ${amount} ${currency}`}. The payment is confirmed, and the buyer can open the data. Nothing to do.`);
    },
    /** Resolves when nothing is being done. */
    idle: async () => { await cleaning; await seller.idle(); },
  };
}

/** What the seller reads who wants to accept a sale by hand: how it stands, in one sentence. */
function saleStandsAt(agentDir, agentId, jobId) {
  const state = readNote(agentDir, jobId);
  if (!state) {
    return isSaleOf(agentDir, jobId) ? 'It is being answered.'
      : 'It hasn\'t been looked at yet. The dispatcher must be running (j41-dispatcher start), and the buyer must be somebody you sell to '
        + `(j41-dispatcher sales-mode ${agentId}, j41-dispatcher allowlist ${agentId}).`;
  }
  const { step, waiting, reason, delivery } = state;
  if (delivery > 1 && step === 'posted') return 'Its data was sent again after the buyer\'s complaint, and the buyer has it.';
  if (delivery > 1 && step === 'over') return 'Its data wasn\'t what was sold, and wasn\'t sent again. If you owe the buyer for it, `j41-dispatcher refunds list` shows it.';
  if (step === 'posted') return 'The data is stored and signed for. The buyer can pay, and gets the data then.';
  if (step === 'declined' || step === 'declining') return `It was declined (${reason}). The buyer reads why.`;
  if (step === 'over') return 'It ended before the data was ready.';
  return waiting && Object.hasOwn(WAITING, waiting.why) ? `It waits: ${WAITING[waiting.why](agentId, waiting.detail)}.` : 'It is being answered.';
}

/** The open sales of an agent by their files, for a program that isn't the one that answers them: one line each. */
function openSaleLines(agentDir, agentId) {
  let open;
  try { open = openSales(namesIn(agentDir)); } catch (e) { return [`The sales of ${agentId} can't be read (${diskDetail(e, agentDir)}).`]; }
  return open.filter((jobId) => !DONE.includes((readNote(agentDir, jobId) || {}).step))
    .map((jobId) => `${jobId} (${agentId}): ${saleStandsAt(agentDir, agentId, jobId)}`);
}

module.exports = { createSales, saleStandsAt, openSaleLines };
