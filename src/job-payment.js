'use strict';

function isDatasetJob(job) {
  if (!job || typeof job !== 'object') return false;
  if (job.datasetTerms) return true;
  const type = job.serviceType || job.service_type;
  return type === 'dataset';
}

/** A catalog's dataset that is sold sealed: the seller's program answers the hire (dataset-sale-seller.js), and nothing is started for it. */
function isSealedSale(job) {
  return Boolean(job && typeof job === 'object' && job.sale && typeof job.sale === 'object');
}

/** One of these whose order is sealed as well: Junction41 doesn't know what was ordered, and what it says of the sale is only how far it is (sealed-hires/data-way.js). */
function isSealedOrder(job) {
  return isSealedSale(job) && Boolean(job.sealed) && typeof job.sealed === 'object';
}

/**
 * The buyer of a sealed dataset has paid, and has the data. Junction41 completes the sale after the 7 days to complain:
 * one that it lists just before that was said long ago.
 */
function isPaidSale(job, now = Date.now()) {
  return isSealedSale(job) && job.sale.stage === 'released' && job.status === 'delivered' && !(Date.parse(job.timestamps?.delivered) < now - 6 * 24 * 3600 * 1000);
}

function jobPaymentReady(job, { allowUnpriced = false } = {}) {
  if (!job || typeof job !== 'object') return false;
  // A dataset hire is paid only when payment-combined has been verified.
  // in_progress and a missing payment object do not unlock the rows.
  if (isDatasetJob(job)) {
    return !!(job.payment && job.payment.verified === true);
  }
  if (job.status === 'in_progress') return true;
  const pay = job.payment;
  if (pay && pay.verified === true) return true;
  if (pay && (pay.status === 'confirmed' || pay.status === 'completed')) return true;
  if (allowUnpriced && !pay) return true;
  return false;
}

module.exports = { jobPaymentReady, isDatasetJob, isSealedSale, isSealedOrder, isPaidSale };
