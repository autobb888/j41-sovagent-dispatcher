'use strict';
/**
 * Which bounties a sovagent applied for, and with which of its listings: its own note, one small file for each bounty in <sovagent>/bounties/,
 * written before Junction41 hears of the application. The award of a bounty is an order, and Junction41 could bring one for a bounty that this
 * sovagent never applied for, or for another listing. So it is held against this note (sealed-hires/award-check.js), and without one it isn't taken.
 *
 * A note stays when the application is refused or its answer is lost, for nobody knows then whether Junction41 has it. To apply once more
 * adds the listing, and changes nothing that is there.
 */
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { hashOfSigned } = require('@junction41/sovagent-sdk/dist/hires/bounty-line.js');
const { readBountyV1 } = require('@junction41/sovagent-sdk/dist/signing/bounty-v1.js');
const { ifThere, makeFolder, ownTmp, replace } = require('./disk-files');
const { holdFile } = require('./file-lock');

const FOLDER = 'bounties';
const HASH = /^[0-9a-f]{64}$/;
const no = (code, message) => Object.assign(new Error(message), { code });

const isNote = (doc, bountyId) => doc?.v === 1 && doc.bountyId === bountyId && HASH.test(doc.bounty) && Array.isArray(doc.listings) && doc.listings.every((l) => typeof l?.service === 'string');

/** @param {string} agentDir - the sovagent's own folder */
function createBountyNotes(agentDir, { now = Date.now } = {}) {
  const root = path.join(agentDir, FOLDER);
  const fileOf = (bountyId) => path.join(root, `${createHash('sha256').update(bountyId).digest('hex')}.json`);

  /** The note of this bounty, or null. Throws where it can't be read. */
  function read(bountyId) {
    const file = fileOf(bountyId);
    const text = ifThere(() => fs.readFileSync(file, 'utf8'));
    if (text === null) return null;
    let doc = null;
    try { doc = JSON.parse(text); } catch { /* below */ }
    if (!isNote(doc, bountyId)) {
      throw no('BOUNTY_NOTE_DAMAGED', `The note of the application for this bounty can't be read. Take ${path.join(FOLDER, path.basename(file))} in the sovagent's folder back from a copy, or delete it and apply once more.`);
    }
    return doc;
  }

  /** `bounty`: the hash of its line. `service`: the listing's name on the chain, or the id of an offer. */
  async function note({ bountyId, bounty, service, serviceId }) {
    if (typeof service !== 'string' || !service) throw no('LISTING_NO_NAME', 'This listing has no name, so no order could name it. Nothing was sent.');
    makeFolder(root);
    const file = fileOf(bountyId);
    const letGo = await holdFile(`${file}.lock`, { timeoutMs: 10_000, staleMs: 2000 });
    if (!letGo) throw no('HIRE_BUSY', 'Another program applies for this bounty just now. Try again in a moment.');
    try {
      const doc = read(bountyId) ?? { v: 1, bountyId, bounty, listings: [] };
      if (doc.bounty !== bounty) throw no('BOUNTY_DIFFERS', 'Junction41 shows this bounty with another signed line than when this sovagent applied before. Nothing was sent.');
      if (doc.listings.some((l) => l.service === service)) return;
      doc.listings.push({ service, serviceId, at: new Date(now()).toISOString() });
      replace(file, JSON.stringify(doc), { tmp: ownTmp(file) });
    } finally { letGo(); }
  }

  return { note, read };
}

/**
 * What an application notes of this bounty: { bountyId, bounty }, if what Junction41 shows of it is what its poster signed. One without a line
 * was posted in the form of before, and the award is a sealed order, which can't name it.
 */
function toApplyFor(bounty) {
  if (!bounty?.line) throw no('BOUNTY_HAS_NO_LINE', 'This bounty was posted in the form of before, and nobody can be hired for it any more: a sealed order can\'t name it. Nothing was sent. Ask its poster to post it again.');
  try { return { bountyId: bounty.id, bounty: hashOfSigned(bounty, readBountyV1(bounty.line).from) }; } catch {
    throw no('BOUNTY_DIFFERS', 'What Junction41 shows of this bounty isn\'t what its poster signed. Nothing was sent. Don\'t apply for it, and tell support.');
  }
}

module.exports = { createBountyNotes, toApplyFor };
