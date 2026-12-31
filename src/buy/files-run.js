'use strict';
/** Fetches what a seller delivered, checks it, and writes it into a folder: the command `artifacts`, and the local door. */
const { buyerOwnsJob } = require('../hire-pay');
const { deliverySignedAt } = require('../delivery-signature');
const { isSealedSale } = require('../job-payment');
const { isLater } = require('../sealed-hires/later');
const { end, ending } = require('./ending');

/**
 * @param {object} o - `tools`, `buyerAgentId` and `say` as for runHire (hire-run.js), and `jobId`
 * @param {{out: string, offset?: string}} o.options - as the command's
 * @returns {Promise<object>} never throws: {ok, code, message | files, …}
 */
function runFiles(o) {
  const at = { jobId: o.jobId };
  return ending('ARTIFACTS_FAILED', at, () => files(o));
}

async function files({ tools, buyerAgentId, jobId, options, say }) {
  const fail = (code, message, extra = {}) => end({ ok: false, code, message, ...extra });
  const again = (e) => (isLater(e) ? { retryable: true } : {}); // the same command finds it later
  if (options.json && !options.yes) fail('JSON_REQUIRES_YES', '--json requires --yes.');
  const { fetchArtifacts, classifyArtifactJob, planArtifacts, writeDatasetArtifacts } = require('../artifacts');
  const { keys, agent } = await tools.openBuyer(buyerAgentId, fail);
  let job;
  try {
    job = await agent.client.getJob(jobId);
  } catch (e) {
    fail('ARTIFACTS_NOT_READY', e.message || String(e), { jobId, ...again(e) });
  }
  if (!job || !job.id) fail('ARTIFACTS_NOT_READY', `Job ${jobId} not found.`, { jobId });
  if (!buyerOwnsJob(keys, job)) fail('ARTIFACTS_NOT_BUYER', 'This identity is not the buyer on that job.', { jobId: job.id });
  const sealed = await tools.sealedBuy(buyerAgentId, agent, jobId, { job, say });
  if (sealed) refuseRented(sealed.hire, { buyerAgentId, job, fail });
  if (sealed) return { ok: true, ...await sealed.commands.artifacts(tools.needKeys(sealed), { out: options.out }) };
  if (isSealedSale(job)) fail('ARTIFACTS_IS_DATA', `This order is for data. Open it with: j41-dispatcher data-open ${buyerAgentId} ${job.id}`, { jobId: job.id, status: job.status });
  const kind = await classifyArtifactJob(job, agent.client);
  const view = { ...job };
  if (kind.gpu) view.serviceType = 'gpu-rental';
  else if (kind.dataset) view.serviceType = job.serviceType || job.service_type || 'dataset';
  let signedAt = null;
  try { signedAt = kind.gpu ? null : await deliverySignedAt(job, (o) => tools.signedBy(keys, agent, o)); } catch (e) {
    fail(e.code || 'ARTIFACTS_LIST_FAILED', e.message || String(e), { jobId: job.id, status: job.status, ...again(e) });
  }
  let result;
  if (kind.dataset) {
    const plan = planArtifacts(view, []);
    if (!plan.ok) fail(plan.code, plan.message, { jobId: job.id, status: plan.status, artifactsVersion: plan.artifactsVersion, sealed: false });
    const seller = job.sellerVerusId || job.seller;
    const listing = seller ? await agent.client.getAgent(seller) : null;
    const { datasetDoorOrigin, fetchAllDatasetPages } = require('../dataset-fetch');
    // Final fix wave (I-1 b): every page of the paid rows, one open and its one bearer, honouring a busy door's wait.
    const page = await fetchAllDatasetPages({
      origin: datasetDoorOrigin(listing),
      jobId: job.id,
      keys,
      key: keys.key,
      offset: options.offset,
    });
    if (!page.ok) {
      fail(page.code, page.message, {
        jobId: job.id, status: job.status, ...(page.fetched != null ? { fetched: page.fetched, nextOffset: page.nextOffset } : {}),
      });
    }
    try {
      result = writeDatasetArtifacts({ job: view, outDir: options.out, page });
    } catch (e) {
      fail(e.code || 'ARTIFACTS_LIST_FAILED', e.message || String(e), { jobId: job.id, status: job.status });
    }
  } else {
    let files = [];
    if (!kind.gpu) {
      try {
        const listed = await agent.listFiles(job.id);
        files = (listed && listed.data) || [];
      } catch (e) {
        fail('ARTIFACTS_LIST_FAILED', e.message || String(e), { jobId: job.id, status: job.status, ...again(e) });
      }
    }
    try {
      result = await fetchArtifacts({
        job: view,
        files,
        outDir: options.out,
        downloadFile: (fileId) => agent.downloadFile(job.id, fileId),
      });
    } catch (e) {
      fail(e.code || 'ARTIFACTS_LIST_FAILED', e.message || String(e), { jobId: job.id, status: job.status, ...again(e) });
    }
  }
  if (!result.ok) fail(result.code, result.message, { jobId: job.id, status: result.status, artifactsVersion: result.artifactsVersion, sealed: false });
  say(`Wrote ${result.files.length} file(s) to ${result.out}. ${result.summary || ''}`);
  const { token, ...safe } = result;
  return { ...safe, deliverySignedAt: signedAt };
}

/** A computer and a model deliver no files: how a computer is reached is for `ssh`, and what a model answers comes with each call. */
function refuseRented(hire, { buyerAgentId, job, fail }) {
  const at = { jobId: job.id, status: job.status, sealed: true };
  if (hire?.kind === 'computer') fail('ARTIFACTS_NONE_LEASE', `A rented computer has no files to fetch here. Copy what you need from it while it runs. How to get in: j41-dispatcher rental-access ${buyerAgentId} ${job.id}`, at);
  if (hire?.kind === 'model') fail('ARTIFACTS_NONE_CALLS', 'A model has no files to fetch: its answers come with each call. Ask it: j41-dispatcher chat --help', at);
}

module.exports = { runFiles };
