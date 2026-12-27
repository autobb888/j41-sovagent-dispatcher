'use strict';
/**
 * Money back for a guest's hire. The buyer paid the owner, so the owner gives it back, with their own signature and out of their own wallet. This
 * dispatcher notes that a hire can't go on, says whose turn it is, and sends nothing.
 */
const { guestIn, readNote } = require('./guest');

const OWNER_PAYS = 'owner_pays';
const WAITING = new Set(['pending_approval', 'needs_review', 'approved']);

/** How the owner of a guest is called here: by name where it is known. */
function ownerName(agentDir) {
  let note = null;
  try { note = readNote(agentDir); } catch { /* then by address */ }
  return note?.ownerName || guestIn(agentDir)?.owner || 'its owner';
}

/**
 * Every refund in the queue that would wait for a yes here, and is of a guest, becomes the owner's. One that left stays as it is.
 * @param {Record<string, object>} entries - pending-refunds.json @param {(agentId: string) => string} dirOf - a sovagent's folder
 */
function toOwners(entries, dirOf) {
  for (const entry of Object.values(entries)) {
    if (!entry?.agentInfoId || entry.refundTxid || !WAITING.has(entry.status)) continue;
    const dir = dirOf(entry.agentInfoId);
    const guest = guestIn(dir);
    if (guest) Object.assign(entry, { status: OWNER_PAYS, owner: guest.owner, ownerName: ownerName(dir) });
  }
}

const ownerPaysText = (who, owner) => `${who === 'its owner' ? 'Its owner' : who}${owner && owner !== who ? ` (${owner})` : ''} pays this one: they were paid for this hire, and Junction41 shows them what to give back.`;
/** Throws where this is a guest's. `what`: what was not done. */
function onlyForOwn(agentDir, what = 'Nothing was sent.') {
  const guest = guestIn(agentDir);
  if (guest) throw Object.assign(new Error(`${ownerPaysText(ownerName(agentDir), guest.owner)} ${what}`), { code: 'OWNER_PAYS', exitCode: 1 });
}

module.exports = { OWNER_PAYS, onlyForOwn, ownerName, ownerPaysText, toOwners };
