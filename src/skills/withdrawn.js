'use strict';
/**
 * The list of the skills that nobody may add any more. Junction41 signs it with its VerusID. The signature is held against the keys that
 * the chain and Junction41 both name for that identity: a list and keys out of the same hand would prove nothing. Without a list that
 * holds, nothing is added. A list with a lower number than the last one here is an old one that somebody hands out again.
 */
const fs = require('node:fs');
const path = require('node:path');
const { WITHDRAWN_REASONS, checkWithdrawn } = require('@junction41/sovagent-sdk/sovskills');
const { platformIAddressOf } = require('@junction41/sovagent-sdk/dist/identity/platform-identity.js');
const { verifyIdentitySig } = require('../access-contract-keycheck');
const { ifThere, makeFolder, ownTmp, replace } = require('../disk-files');
const { hashes } = require('../sovdata-hashes');
const { untrusted } = require('../untrusted');

/** Everything that this computer has of skills. */
const skillsDir = (dir) => path.join(dir, 'skills');
const fileOf = (dir, network) => path.join(skillsDir(dir), `withdrawn-${network}.json`);

/** The number of the list that was here last. A file that can't be read is an error: without it an old list would pass. */
function lastNumber(file) {
  const text = ifThere(() => fs.readFileSync(file, 'utf8'));
  if (text === null) return undefined;
  let no;
  try { ({ no } = JSON.parse(text)); } catch { /* said below */ }
  if (Number.isSafeInteger(no)) return no;
  throw Object.assign(new Error(`${file} can't be read any more. Move it away, and run this again.`), { code: 'WITHDRAWN_FILE_DAMAGED' });
}

const WHY = {
  TEXT: 'What came isn\'t such a list.',
  LIST: 'The list that came isn\'t the one that Junction41 signed.',
  OLDER: 'The list that came is older than the one that was here before.',
};

/** Did `who` sign this text, by the keys that they have today? {ok} or {ok: false, why}. `form`: `signdata` or `signmessage`. */
async function signedBy(who, { text, signature }, form, { checkIdentity, network }) {
  let is;
  try { is = await checkIdentity(who); } catch (e) { is = { reason: e.code ?? e.message }; }
  if (!is.ok) return { ok: false, why: `Who signed it couldn't be checked just now, with a Verus node and with Junction41 (${untrusted(is.reason, 60)}).` };
  let isTheirs = false;
  try { isTheirs = verifyIdentitySig(is.state, text, signature, form, { signerIAddress: who, network }); } catch { /* what can't be read is no signature */ }
  return isTheirs ? { ok: true } : { ok: false, why: 'Its signature doesn\'t fit.' };
}

/**
 * The list of now: {ok: true, no, ts, list}, or {ok: false, code, message}.
 * @param {object} o
 * @param {string} o.dir - the dispatcher's folder
 * @param {{getWithdrawnSkills: () => Promise<object>}} o.client
 * @param {(iAddress: string) => Promise<object>} o.checkIdentity - its keys by two sources (access-contract-keycheck.js)
 */
async function askWithdrawn({ dir, client, checkIdentity, network }) {
  const no = (why) => ({ ok: false, code: 'NO_WITHDRAWN_LIST', message: `Junction41 keeps a signed list of skills that were withdrawn, and there is none that can be trusted right now. ${why}` });
  const who = platformIAddressOf(network);
  if (!who) return no('This program doesn\'t know the identity that signs it on this network.');
  const file = fileOf(dir, network);
  const known = lastNumber(file);
  let answer;
  try { answer = await client.getWithdrawnSkills(); } catch (e) { return no(`Junction41 doesn't give the list (${untrusted(e.code ?? e.message, 60)}).`); }
  const { ok, why, ...is } = checkWithdrawn(answer, { network, known, ...hashes });
  if (!ok) return no(WHY[why]);
  const signed = await signedBy(who, answer, 'signdata', { checkIdentity, network });
  if (!signed.ok) return no(signed.why);
  makeFolder(skillsDir(dir));
  replace(file, JSON.stringify({ ...is, text: answer.text, signature: answer.signature }), { tmp: ownTmp(file) });
  return { ok: true, ...is };
}

/** What the list says of a package, in words, or null. */
function withdrawnOf({ list }, sha256) {
  const hit = list.find((w) => w.sha256 === sha256);
  return hit ? { ...hit, says: WITHDRAWN_REASONS[hit.reason] } : null;
}

module.exports = { askWithdrawn, signedBy, skillsDir, withdrawnOf };
