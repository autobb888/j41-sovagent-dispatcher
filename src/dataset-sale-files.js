'use strict';
/**
 * The files of a seller's sales, as dataset-sale-seller.js writes them, and what they say about what may be deleted.
 *
 * A finished sale keeps its file for as long as it can still come back: the buyer may pay up to a day late and has a week
 * to complain, and then the same rows must be there to be given once more. The edition stays as long as the file does, and
 * the file holds what the buyer asked for, so neither stays longer. While the buyer's complaint is open, that is noted in the
 * file again and again (`disputedAt`), and it counts from there.
 */
const fs = require('node:fs');
const path = require('node:path');
const { ifThere } = require('./dataset-editions');
const { isSealedSale } = require('./job-payment');

const HOUR_MS = 3600 * 1000;
/** From the sale's last step on: 1 hour to pay, 1 day more for a late payment, its confirmations, 7 days to complain, the check, and 1 day to deliver again. */
const KEPT_MS = 10 * 24 * HOUR_MS;

const STEPS = ['offered', 'checked', 'sealed', 'uploaded', 'declining'];
const DONE = ['posted', 'declined', 'over'];
const JOB_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** The number of a hire: the hash of a whole order, or half of one in the form of before. */
const JOB_HASH = /^(?:[0-9a-f]{64}|[0-9a-f]{32})$/;
/** What belongs to a sale beside its folder: its file, its lock, and what a program that was killed left of either. */
const OF_A_SALE = /^([0-9a-f-]{36})\.(.+)$/;

const salesDir = (agentDir) => path.join(agentDir, 'datasets', 'sales');
/** What lies there: files, folders and links. Nothing, if the agent never sold a dataset. Throws when it can't be read. */
const namesIn = (agentDir) => ifThere(() => fs.readdirSync(salesDir(agentDir))) || [];
const pathsOf = (agentDir, jobId) => {
  const folder = path.join(salesDir(agentDir), jobId);
  return { folder, file: `${folder}.json`, lock: `${folder}.lock` };
};

/**
 * What the sale's file says. Null when there is none, or it says nothing: Junction41 knows whether the sale is sealed.
 * Throws when it can't be read.
 */
function readSale(file) {
  const text = ifThere(() => fs.readFileSync(file, 'utf8'));
  let state;
  try { state = JSON.parse(text); } catch { return null; }
  return state && state.v === 1 && (STEPS.includes(state.step) || DONE.includes(state.step)) ? state : null;
}

/**
 * What the files of an agent's sales say, also of those that are done: {jobId, step, at, dataset, edition, reason?, waiting?, ...}.
 * Throws when one can't be read: a sale that isn't in the list may have its edition deleted.
 */
function salesOf(agentDir) {
  return namesIn(agentDir).filter((name) => name.endsWith('.json')).map((name) => readSale(path.join(salesDir(agentDir), name))).filter(Boolean);
}

/** The sales that are open, by their folders: so nobody has to read the files of all that are done. */
const openSales = (names) => names.filter((name) => JOB_ID.test(name));

/** Was this job answered as a sale of this agent? Its file or its folder is there. */
function isSaleOf(agentDir, jobId) {
  if (!JOB_ID.test(jobId)) return false;
  const { folder, file } = pathsOf(agentDir, jobId);
  return fs.existsSync(file) || fs.existsSync(folder);
}

/** Terms of version 2 are for a dataset of a catalog, and those are only sold sealed. */
const saysSale = (heard) => isSealedSale(heard) || Boolean(heard && (heard.sealedSale === true || (heard.datasetTerms && heard.datasetTerms.v === 2)));

/**
 * Is it a sale? It is if anything says so that was `heard` of the job, Junction41's answers and events, or if this computer
 * knows it by its id: an answer that leaves it out doesn't start anything for it.
 */
const isSale = (agentDir, ...heard) => heard.some((what) => saysSale(what) || isSaleOf(agentDir, what && what.id));

/**
 * Which editions the sales may still need, and which sales are past the time that they are kept.
 * Throws when a file can't be read, or says nothing, that may be of a sale that still counts: then nothing is known. One
 * that nobody wrote to for as long as a sale is kept doesn't count any more, whatever is in it.
 * @param {string[]} [disputed] - the sales that the buyer complains about now: none of them is past
 * @returns {{needed: {datasetId: string, number: number}[], past: {jobId: string, jobHash?: string}[]}}
 */
function reviewSales(agentDir, now = new Date(), disputed = []) {
  const names = namesIn(agentDir);
  const isDisputed = new Set(disputed);
  const isOpen = new Set(openSales(names));
  const before = now.getTime() - KEPT_MS;
  const needed = new Map();
  const past = [];
  for (const name of names) {
    const jobId = name.slice(0, -'.json'.length);
    if (!name.endsWith('.json') || !JOB_ID.test(jobId)) continue;
    const { file } = pathsOf(agentDir, jobId);
    let state = null;
    let trouble = Object.assign(new Error(`${file} says nothing`), { code: 'NOT_JSON', path: file });
    try { state = readSale(file); } catch (e) { trouble = Object.assign(e, { path: file }); }
    if (!state) {
      const written = ifThere(() => fs.statSync(file));
      if (written && written.mtimeMs >= before) throw trouble;
      if (written && !isOpen.has(jobId) && !isDisputed.has(jobId)) past.push({ jobId });
      continue;
    }
    const { step, at, disputedAt, dataset, edition, order } = state;
    const isDone = DONE.includes(step);
    const isPast = Date.parse(at) < before && !(Date.parse(disputedAt) >= before) && !isDisputed.has(jobId);
    if (isDone && !isOpen.has(jobId) && isPast) past.push({ jobId, jobHash: order && order.jobHash });
    // The data was given, or may have to be. What was declined, or ended before, needs nothing. An order that isn't checked
    // yet has the names that Junction41 gave it: they are only compared.
    else if (!isDone ? step !== 'declining' : step === 'posted') needed.set(`${dataset}|${edition}`, { datasetId: dataset, number: edition });
  }
  return { needed: [...needed.values()], past };
}

/**
 * Deletes what is left of the sales that are past their time: the file, the link of their hire in the same moment, and
 * then whatever else has their number. And what has no file and is as old.
 * @returns {number} how many sales went
 */
function deletePastSales(agentDir, now = new Date(), disputed = []) {
  const { past } = reviewSales(agentDir, now, disputed);
  const dir = salesDir(agentDir);
  const remove = (name) => fs.rmSync(path.join(dir, name), { force: true });
  const linkTo = (name) => ifThere(() => fs.readlinkSync(path.join(dir, name)));
  for (const { jobId, jobHash } of past) {
    remove(`${jobId}.json`);
    if (JOB_HASH.test(jobHash) && linkTo(jobHash) === `${jobId}.json`) remove(jobHash);
  }

  const names = namesIn(agentDir);
  const isThere = new Set(names);
  const went = new Set(past.map(({ jobId }) => jobId));
  const isPast = (name) => ifThere(() => fs.lstatSync(path.join(dir, name)).mtimeMs) < now.getTime() - KEPT_MS;
  for (const name of names) {
    let jobId;
    if (JOB_HASH.test(name)) jobId = String(linkTo(name)).replace(/\.json$/, '');
    else if (OF_A_SALE.test(name)) [, jobId] = OF_A_SALE.exec(name);
    else continue;
    if (isThere.has(`${jobId}.json`) || isThere.has(jobId)) continue;
    if (went.has(jobId) || isPast(name)) remove(name);
  }
  return past.length;
}

module.exports = { KEPT_MS, STEPS, DONE, JOB_ID, salesDir, namesIn, pathsOf, readSale, salesOf, openSales, isSaleOf, isSale, reviewSales, deletePastSales };
