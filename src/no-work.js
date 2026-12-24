'use strict';
/**
 * The end of a hire in which neither the model nor the seller's backend made anything. Nothing is delivered then: the buyer is told
 * once, and the worker leaves as failed. Its dispatcher tries again, and after the last try it files the refund for the seller to
 * approve. (sealed-hires/seller.js does the same for a sealed hire; there an outage of the model isn't counted.) The hire stays open meanwhile, so
 * the buyer can open a dispute.
 */
const path = require('node:path');
const { listOutputFiles } = require('./delivery-package');
const { NO_WORK } = require('./model-outage');
const { FIRST_WORK } = require('./answer-journal');

const TOLD = '#no-work';
/** Junction41 takes a delivery in these. */
const OPEN = ['accepted', 'in_progress'];

/** Is there a text or a file to deliver? */
function hasWork(content, jobDir) {
  if (typeof content === 'string' && content.trim()) return true;
  try { return listOutputFiles(path.join(jobDir, 'out'), { boundary: jobDir }).length > 0; } catch (e) { return e.code === 'PACKAGE_TOO_LARGE'; }
}

/** Is it still a hire that waits for its work? One that can't be read counts as one. */
async function isOpen(client, jobId) {
  try { return OPEN.includes((await client.getJob(jobId)).status); } catch { return true; }
}

/** The next worker does the first work again, also where the backend had said that it got it. */
async function tellNoWork({ agent, jobId, journal }) {
  journal?.again(FIRST_WORK);
  if (journal?.has(TOLD)) return;
  try {
    await agent.sendChatMessage(jobId, NO_WORK, ...(agent.isSealed ? [{ id: TOLD }] : []));
    journal?.answered(TOLD);
    await new Promise((r) => { setTimeout(r, 1500); }); // the chat socket has no receipt
  } catch (e) { console.warn(`[CHAT] The buyer could not be told that there is no work: ${e.message}`); }
}

module.exports = { hasWork, isOpen, tellNoWork };
