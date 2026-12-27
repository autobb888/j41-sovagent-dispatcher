'use strict';
/**
 * Gets a skill: a free one from the seller's own computer, one that costs something the way data is bought. A free one has to be the one in its
 * seller's own catalog (seller-catalog.js). Either way it is held against what its page says, and only then laid into a folder of ours. Nothing of it
 * is started, and no AI hears of it.
 */
const fs = require('node:fs');
const path = require('node:path');
const { LIMITS } = require('@junction41/sovagent-sdk/sovskills');
const { whyBlocked } = require('../buyer-browse');
const { readPurchases } = require('../data-purchase-files');
const { DATASET_ID_RE } = require('../dataset-filter');
const { readFailure } = require('../dataset-sale-buyer');
const { untrusted } = require('../untrusted');
const { SKILL_MD, checkNeeds, fitsList, hexOf, openPackage } = require('./package');
const { checkSellers } = require('./seller-catalog');
const { allSkills, folderOf, isWhole, keepSkill } = require('./store');

const no = (code, message, more = {}) => ({ ok: false, code, message, ...more });
/** Nothing came for so long. */
const SILENT_MS = 30_000;

/**
 * The bytes at an address of the seller's computer: at most `bytes` of them. Another computer names this address, so none in this computer's own
 * network is asked, and none that sends one on. J41_ALLOW_INSECURE=1, which only somebody with a Junction41 of their own sets, lets that be.
 */
async function fetchFree(address, bytes, { env = process.env } = {}) {
  let url;
  try { url = new URL(address); } catch { /* said below */ }
  if (!['http:', 'https:'].includes(url?.protocol)) throw new Error('the seller\'s page names no address on the web');
  const isBlocked = env.J41_ALLOW_INSECURE === '1' ? null : await whyBlocked(url.href);
  if (isBlocked) throw new Error(`the seller's address isn't asked: ${untrusted(isBlocked, 200)}`);
  const stop = new AbortController();
  let timer;
  const wait = () => { clearTimeout(timer); timer = setTimeout(() => stop.abort(new Error('nothing came for 30 seconds')), SILENT_MS); };
  wait();
  try {
    const res = await fetch(url, { redirect: 'error', signal: stop.signal });
    if (!res.ok) { stop.abort(); throw new Error(`the seller's computer answers ${res.status}`); }
    const parts = [];
    let size = 0;
    for await (const part of res.body) {
      wait();
      size += part.length;
      if (size > bytes) { stop.abort(); throw new Error(`the seller's computer sends more than ${bytes} bytes`); }
      parts.push(part);
    }
    return Buffer.concat(parts);
  } finally { clearTimeout(timer); }
}

/**
 * Are these bytes the edition that its page, or the order, speaks of? {ok: true, open}, or {ok: false, code, message}.
 * @param {object} record - `edition`, `filesSha256`, `format`, and `files` where somebody has the list
 */
function checkPackage(zip, record) {
  const differs = (what) => no('PACKAGE_DIFFERS', `This isn't edition ${record.edition.number} as the seller published it${what}.`);
  if (hexOf(zip) !== record.edition.sha256) return differs('');
  const open = openPackage(zip, { format: record.format });
  if (!open.ok) return open;
  if (open.list.sha256 === record.filesSha256) return { ok: true, open };
  const fits = record.files ? fitsList(open, record) : { ok: true };
  return fits.ok ? differs(': its files aren\'t those of the seller\'s list') : fits;
}

/** What stays known of a skill: about.json, and the file of a purchase. */
function aboutOf(record, more) {
  const { seller, sellerName = null, datasetId: id, title, edition: { number, date, sha256 }, filesSha256, format, licence } = record;
  return { v: 1, seller, sellerName, id, title, edition: number, date, sha256, filesSha256, format, licence, needs: checkNeeds(record.needs).needs, ...more, at: new Date().toISOString() };
}

/** Can anything be made of what Junction41 says of it? */
const isUsable = (page, { seller, id }) => page?.seller === seller && page.datasetId === id && DATASET_ID_RE.test(id) && page.kind === 'package' && Number.isSafeInteger(page.edition?.number)
  && /^[0-9a-f]{64}$/.test(page.edition.sha256) && typeof page.format === 'string' && checkNeeds(page.needs).ok;

/**
 * What Junction41 says of a skill now: {ok: true, page}, or why there is none.
 * @param {string} seller - an i-address
 */
async function askPage(client, { seller, id }) {
  let page;
  try { page = await client.getSkill(seller, id); } catch (e) {
    if (e.statusCode === 404 && e.code !== 'SKILLS_NOT_THERE') return no('SKILL_NOT_FOUND', `This seller has no skill ${untrusted(id, 60)} at the moment. What there is: j41-dispatcher listings --kind skill`);
    throw e;
  }
  return isUsable(page, { seller, id }) ? { ok: true, page } : no('RESPONSE_INVALID', 'What Junction41 says of this skill can\'t be used, so nothing was fetched or bought.');
}

/** For `readDataset`: a skill that costs something, as it is on sale now. The purchase's file keeps this, so the lists of files and of results stay out of it. */
async function readForSale(client, { seller, id }) {
  const asked = await askPage(client, { seller, id });
  if (!asked.ok) return asked;
  const { files: _, results: __, warning: ___, says: ____, ...record } = asked.page;
  return record.free ? no('SKILL_IS_FREE', `This skill costs nothing, so it isn't bought: j41-dispatcher skill get ${seller} ${id}`) : { ok: true, record };
}

/** What is said of one that is here. */
function hereNow(dir, about, words) {
  const { id, seller, format, sha256 } = about;
  const folder = folderOf(dir, sha256);
  const isOneOfTwo = allSkills(dir).skills.some((s) => s.id === id && s.seller !== seller);
  const what = isOneOfTwo ? `${seller}/${id}` : id;
  return {
    ok: true, code: 'SKILL_HERE', folder, sha256, seller, id, edition: about.edition, format,
    message: `${words} It is in ${path.join(folder, 'files')}. Nothing of it was started, and no AI has it.`,
    next: [`Look into it: j41-dispatcher skill show ${what}`, format === SKILL_MD ? `Add it to an AI: j41-dispatcher skill add ${what} --to <the folder where that AI has its skills>`
      : `Its format is ${untrusted(format, 40)}. This program saves such a one, and doesn't add it.`],
  };
}

/** The edition that is on sale now, if all of it is here already. */
function thereAlready(dir, { edition: { sha256 }, seller, datasetId }) {
  const about = allSkills(dir).skills.find((s) => s.sha256 === sha256 && s.seller === seller && s.id === datasetId);
  return about && isWhole(dir, about) ? hereNow(dir, about, `Edition ${about.edition} is here already.`) : null;
}

/**
 * A free one.
 * @param {object} o
 * @param {string} o.dir - the dispatcher's folder
 * @param {object} o.client - needs no sign-in
 * @param {string} o.seller - an i-address
 * @param {object} [o.page] - what askPage gave
 * @param {object} o.chain - the Verus node that this computer asks
 */
async function getFree({ dir, client, seller, id, page, chain, say = () => {}, fetchBytes = fetchFree }) {
  if (!page) {
    const asked = await askPage(client, { seller, id });
    if (!asked.ok) return asked;
    ({ page } = asked);
  }
  const there = thereAlready(dir, page);
  if (there) return there;
  if (!page.free) return no('SKILL_COSTS', 'This one costs something.');
  if (!page.freeAt) return no('SKILL_NOT_REACHABLE', 'The seller\'s listing names no address where this can be fetched. Try again later.');
  if (!(page.bytes > 0 && page.bytes <= LIMITS.packedBytes)) return no('RESPONSE_INVALID', 'What Junction41 says of the size of this skill can\'t be right, so nothing was fetched.');
  const theirs = await checkSellers({ page, chain, fetchBytes });
  if (!theirs.ok) return theirs;
  say(`  Fetching edition ${page.edition.number} from the seller's computer.`);
  let zip;
  try { zip = await fetchBytes(page.freeAt, page.bytes); } catch (e) {
    return no('SKILL_NOT_FETCHED', `It couldn't be fetched: ${untrusted(e.cause?.message ?? e.message, 300)}. Nothing was kept. Try again later: the seller's computer has to be on.`, { retryable: true });
  }
  const is = checkPackage(zip, page);
  if (!is.ok) return no(is.code, `${is.message} Nothing was unpacked, and nothing of it is kept.`);
  const about = aboutOf(page, { free: true });
  keepSkill(dir, { zip, open: is.open, about });
  return hereNow(dir, about, `Edition ${about.edition} was fetched. It cost nothing.`);
}

/**
 * A skill that was bought, and that openSale has just put into the buyer's folder: it is laid into the folder of skills too. Everything else
 * that was bought stays as it is. Every command that opens a purchase ends here (cli.js, openDataOrder).
 * @param {object} opened - what openSale gave
 */
function keepBought(opened, { dir, agentDir, buyerId }) {
  if (!opened.ok) return opened;
  const retry = `j41-dispatcher data-open ${buyerId} ${opened.jobId}`;
  try {
    const { record } = readPurchases(agentDir).find((s) => s?.jobId === opened.jobId) ?? {};
    if (record?.kind !== 'package') return opened;
    const zip = fs.readFileSync(opened.file);
    const is = checkPackage(zip, record);
    if (!is.ok) return { ...opened, ok: false, code: is.code, message: `${opened.file} isn't what was bought any more. Move it away, and run this again: ${retry}`, next: retry };
    const about = aboutOf(record, { free: false, buyer: buyerId, jobId: opened.jobId });
    keepSkill(dir, { zip, open: is.open, about });
    const { message, next, ok: _, code: __, ...where } = hereNow(dir, about, `Edition ${about.edition} is yours.`);
    return { ...opened, ...where, message: `${opened.message} ${message}`, nextSteps: next };
  } catch (e) {
    return { ...opened, ok: false, code: 'SKILL_NOT_KEPT', message: `${opened.message} It couldn't be unpacked (${untrusted(readFailure(e).what ?? e.message, 300)}). Run this again: ${retry}`, next: retry, retryable: true };
  }
}

module.exports = { aboutOf, askPage, checkPackage, fetchFree, getFree, hereNow, keepBought, readForSale, thereAlready };
