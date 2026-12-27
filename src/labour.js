'use strict';
const NOT_LABOUR = new Set(['gpu-rental', 'dataset', 'api-endpoint', 'data', 'model']);

/** Work with a worker. A rental has its lease; data and model access have no worker at all. (Without other files: the worker loads it too.) */
function isLabour(job) {
  if (!job || typeof job !== 'object') return false;
  if (NOT_LABOUR.has(job.serviceType || job.service_type || '')) return false;
  return !job.datasetTerms && !NOT_LABOUR.has(job.kind);
}

module.exports = { isLabour };
