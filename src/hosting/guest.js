'use strict';
/**
 * A guest: a sovagent that this dispatcher runs for its owner. Its agent-config.json says so, `guest: { owner, agreement }`: whose it is, by i-address,
 * and the number of the agreement that both signed. It stays there after the hosting has ended (`endedAt`), because the money of its hires stays the owner's.
 *
 * guest.json beside it holds how far it has come: what was offered to the owner, and which step is next (host.js).
 */
const fs = require('node:fs');
const path = require('node:path');
const { readAgentConfig, writeAgentConfig } = require('../agent-config-file');
const { replace } = require('../disk-files');
const { isIAddress } = require('../job-parties');

const AGREEMENT = /^[A-Za-z0-9-]{8,80}$/;
/** What was hired before the end has long been over by then. */
const AFTER_END_MS = 60 * 86_400_000;
const noteOf = (agentDir) => path.join(agentDir, 'guest.json');

/**
 * { owner, agreement, endedAt? } of a guest, null for one's own sovagent. `isUnread`: it is one, and whose it is can't be said, so nothing is paid for
 * it. A broken agent-config.json of a sovagent that never was a guest makes it none.
 */
function guestIn(agentDir) {
  let guest;
  try { ({ guest } = readAgentConfig(agentDir)); } catch { /* guest.json says whether it is one */ }
  if (guest === undefined && !fs.existsSync(noteOf(agentDir))) return null;
  if (!isIAddress(guest?.owner) || !AGREEMENT.test(guest.agreement ?? '')) return { owner: null, agreement: null, isUnread: true };
  return { owner: guest.owner, agreement: guest.agreement, ...(guest.endedAt && { endedAt: String(guest.endedAt) }) };
}

/** Writes what is known of a guest beside its other settings. */
function keepGuest(agentDir, guest) {
  const config = readAgentConfig(agentDir);
  writeAgentConfig(agentDir, { ...config, guest: { ...config.guest, ...guest } });
}

/** guest.json, or null where there is none. Throws where it can't be read: a second offer in its place would be another agreement. */
function readNote(agentDir) {
  try { return JSON.parse(fs.readFileSync(noteOf(agentDir), 'utf8')); } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw Object.assign(new Error(`${noteOf(agentDir)} can't be read (${e.message}). It says what you offered the owner of this sovagent.`), { code: 'GUEST_NOTE' });
  }
}

/** Lays `patch` over it, and gives what stands there then. */
function writeNote(agentDir, patch) {
  const note = { ...readNote(agentDir), ...patch };
  replace(noteOf(agentDir), JSON.stringify(note, null, 2));
  return note;
}

/** Whether the end of its hosting is so near that its hires, and its owner's change of mind, still count here. */
const isLately = (guest, now) => now - Date.parse(guest.endedAt) < AFTER_END_MS;

/**
 * Is there nothing more to sign for the guest in this folder? Its owner has taken the name back, or it ended before it took any hire, or long ago. False
 * for one's own sovagent, and where that can't be read.
 */
function isDone(agentDir, now = Date.now()) {
  const guest = guestIn(agentDir);
  if (!guest?.endedAt) return false;
  let note;
  try { note = readNote(agentDir); } catch { return false; }
  // `published`, the step before `live`, has a transaction already.
  return note?.step === 'gone' || (note?.step === 'ended' && !note.liveAt && !note.txid) || !isLately(guest, now);
}

module.exports = { guestIn, isDone, isLately, keepGuest, readNote, writeNote };
