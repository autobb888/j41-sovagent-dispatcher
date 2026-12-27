'use strict';
/**
 * Who the other side of a job is, as it was settled on this computer: whom the buyer ordered from (`hired`), and whose
 * order the seller took (`taken`). Every later payment and refund of the job is held against it, and never against what
 * Junction41 says by then. One file per job, on the disk itself, and the first one stays: an answer that gives a new hire
 * the id of another job can't change whom that one is paid to.
 */
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { create } = require('./disk-create');
const { makeFolder, replace, ownTmp } = require('./disk-files');
const { oneSpelling } = require('./job-id');

const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/;
const I_ADDRESS = /^i[1-9A-HJ-NP-Za-km-z]{20,60}$/;
const isIAddress = (text) => typeof text === 'string' && I_ADDRESS.test(text);

/** The hash of the line that the buyer signed for this job, for the job's note. Undefined if Junction41 gives none. */
const lineHashOf = (job) => (typeof job.hire?.text === 'string' ? createHash('sha256').update(job.hire.text, 'utf8').digest('hex') : undefined);

const fileOf = (dir, side, jobId) => {
  if (typeof jobId !== 'string' || !JOB_ID.test(jobId)) throw new Error('Not a job id');
  return path.join(dir, side, `${oneSpelling(jobId)}.json`);
};

/**
 * {who, name, amount, at, asked?, offer?, payTo?, isUnseen?} of a job; null if nothing is noted; {broken: true, file} if it is there and can't be read.
 * `at`: when it was noted, in ms; null where that was later than it was settled. `asked`: the hash of the line that the buyer
 * signed for it, as it was then; not there where Junction41 gave none. `offer`: the offer that they ordered (hire-terms.js). `payTo`: the owner of a seller
 * that somebody else runs, who is paid instead of it. `isUnseen`: who the seller is was typed, and what the chain says about it wasn't looked at.
 */
function partyOf(dir, side, jobId) {
  const file = fileOf(dir, side, jobId);
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) { return e.code === 'ENOENT' ? null : { broken: true, file }; }
  try {
    const { v, who, name, amount, at, isLate, asked, offer, payTo, isUnseen } = JSON.parse(text);
    if (v === 1 && isIAddress(who) && (payTo === undefined || isIAddress(payTo))) return { who, name: typeof name === 'string' ? name : null, amount: Number.isFinite(amount) ? amount : null, at: isLate ? null : Date.parse(at), ...(asked && { asked }), ...(offer && { offer }), ...(payTo && { payTo }), ...(isUnseen === true && { isUnseen }) };
  } catch { /* below */ }
  return { broken: true, file };
}

/**
 * Notes who it is. True if the job's note says this identity afterwards; false if another one, or another order of theirs
 * (`asked`), was settled before, and that stays. `isLate`: it was settled some time ago. A note that can't be read is only
 * replaced where a person has just said who it is (`isSaid`). Throws when it can't be written.
 */
function keepParty(dir, side, jobId, { who, name = null, amount = null, isLate, asked, offer, payTo, isUnseen }, { isSaid = false } = {}) {
  if (!isIAddress(who) || (payTo !== undefined && !isIAddress(payTo))) throw new Error('Not an identity');
  const file = fileOf(dir, side, jobId);
  const text = JSON.stringify({ v: 1, who, name, amount, at: new Date().toISOString(), isLate, asked, offer, payTo, isUnseen });
  makeFolder(path.dirname(file));
  if (create(file, text)) return true;
  const is = partyOf(dir, side, jobId);
  if (is && is.broken && isSaid) { replace(file, text, { tmp: ownTmp(file) }); return true; }
  return Boolean(is) && is.who === who && !(asked && is.asked && is.asked !== asked);
}

module.exports = { fileOf, partyOf, keepParty, isIAddress, lineHashOf };
