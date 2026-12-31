'use strict';
/**
 * Data and skills, sold in a sealed hire: what the seller's program does once the order is open and every check of a hire has passed (`ways` in seller.js).
 *
 * No worker and no yes beforehand. The sale (../dataset-sale-seller.js) holds the order against the catalog, seals what was ordered, stores it at Junction41, and
 * signs the yes to the order together with the delivery. From then on the buyer can pay, and Junction41 gives the data out when they have. If they complain
 * with proof and it was wrong, it is made ready once more. So all that is done here is to hand the sale what is heard of the hire.
 */
const { isPaidSale, isSealedSale } = require('../job-payment');

/** An open complaint is heard anew so often: the sale's file is kept for days after the last time (../dataset-sales.js). */
const COMPLAINT_AGAIN_MS = 3 * 3600_000;

/** Why an order can never be taken, in the words that Junction41 has for a sale. Which part of it was wrong is said here only. */
const REASONS = { HIRE_SIGNATURE_WRONG: 'signature_invalid', HIRE_ORDER_SOVGUARD: 'seller_cannot_sell', SOVGUARD_OTHER_SIDE: 'seller_cannot_sell', HIRE_ORDER_REFUSED: 'seller_cannot_sell' };

/**
 * @param {object} o
 * @param {() => {offer: Function, sold: Function, lookAgain: Function}} o.sales - createSales (../dataset-sales.js)
 * @param {(agentInfo: object, job: object) => void} o.complained - the buyer complained about what they got, or Junction41 waits for it once more
 */
const createDataWay = ({ sales, complained }) => (agentInfo) => ({ client, noteTaken, say, stage, again }) => ({
  async begin(hire, job) {
    await noteTaken(hire);
    stage(job.id, 'preparing');
    sales().offer(agentInfo, job); // one that is under way, or was answered, is passed over
  },
  async goOn(hire, job) {
    stage(job.id, job.sale?.stage === 'released' ? 'sold' : 'ready');
    if (isPaidSale(job)) sales().sold(agentInfo, job.id, job);
    if (!['disputed', 'rework'].includes(job.status)) return null;
    complained(agentInfo, job);
    again(job.id, COMPLAINT_AGAIN_MS);
    return null;
  },
  /** One that still waits for its data hears of the end at once. */
  async over(hire, job) { sales().lookAgain(job.id); },
  async came(hire) { say(hire, `the buyer wrote something. Read it: j41-dispatcher sealed show ${hire.jobId}`); },
  no: (code, job) => (isSealedSale(job) ? async () => {
    const reason = REASONS[code] ?? 'terms_invalid';
    await client().declineSale(job.id, { reason });
    return { reason };
  } : null),
});

module.exports = { createDataWay };
