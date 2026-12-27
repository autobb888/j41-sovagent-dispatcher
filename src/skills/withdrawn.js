'use strict';
/**
 * The list of the skills that nobody may add any more. Junction41 signs it with its VerusID. The signature is held against the keys that
 * the chain and Junction41 both name for that identity: a list and keys out of the same hand would prove nothing. Without a list that
 * holds, nothing is added. A list with a lower number than the last one here is an old one that somebody hands out again. So is one that Junction41 signed
 * days ago, for it signs the list anew every day. How old it is this computer can only say if its clock is right, so that is looked at too.
 */
const fs = require('node:fs');
const path = require('node:path');
const { WITHDRAWN_REASONS, checkWithdrawn } = require('@junction41/sovagent-sdk/sovskills');
const { platformIAddressOf } = require('@junction41/sovagent-sdk/dist/identity/platform-identity.js');
const { verifyIdentitySig } = require('../access-contract-keycheck');
const { ifThere, makeFolder, ownTmp, replace } = require('../disk-files');
const { junction41: RULES } = require('../rules/defaults.json');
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

const DAY = 86400;
const minuteOf = (seconds) => `${new Date(seconds * 1000).toISOString().slice(0, 16).replace('T', ' ')} UTC`;

/**
 * What says that this computer's clock is wrong by more than a day, or null. All times are in seconds. The newest block of the chain has the time, if the
 * node says it (`tip`, else null). A chain can stand still for a day; then a list of today says that the clock is right. Without a block the list says it, if it is from
 * tomorrow.
 */
function againstClock({ now, tip, ts }) {
  const isBlock = tip !== null && (tip > now + DAY || (tip < now - DAY && ts < now - DAY));
  if (isBlock) return `the newest block of the chain is from ${minuteOf(tip)}`;
  const isClockOfChain = tip !== null && Math.abs(tip - now) <= DAY;
  return ts > now + DAY && !isClockOfChain ? `Junction41 signed its list on ${minuteOf(ts)}` : null;
}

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
 * The list of now: {ok: true, no, ts, list}, or {ok: false, code, message}. The codes: NO_WITHDRAWN_LIST, WITHDRAWN_LIST_OLD, CLOCK_WRONG.
 * @param {object} o
 * @param {string} o.dir - the dispatcher's folder
 * @param {{getWithdrawnSkills: () => Promise<object>}} o.client
 * @param {(iAddress: string) => Promise<object>} o.checkIdentity - its keys by two sources (access-contract-keycheck.js)
 * @param {() => Promise<number|null>} [o.chainTime] - the time of the newest block, in seconds (the same file)
 */
async function askWithdrawn({ dir, client, checkIdentity, chainTime = async () => null, network, now = () => Date.now() / 1000 }) {
  const no = (why) => ({ ok: false, code: 'NO_WITHDRAWN_LIST', message: `Junction41 keeps a signed list of skills that were withdrawn, and there is none that can be trusted right now. ${why}` });
  const who = platformIAddressOf(network);
  if (!who) return no('This program doesn\'t know the identity that signs it on this network.');
  const file = fileOf(dir, network);
  const known = lastNumber(file);
  let answer;
  try { answer = await client.getWithdrawnSkills(); } catch (e) { return no(`Junction41 doesn't give the list (${untrusted(e.code ?? e.message, 60)}).`); }
  const at = now();
  const { ok, why, days, ...is } = checkWithdrawn(answer, { network, known, oldest: RULES['skill-list-old'].value, now: at, ...hashes });
  if (WHY[why]) return no(WHY[why]);
  const signed = await signedBy(who, answer, 'signdata', { checkIdentity, network });
  if (!signed.ok) return no(signed.why);
  const tip = await chainTime().catch(() => null);
  const isRight = againstClock({ now: at, tip, ts: is.ts });
  if (isRight) return { ok: false, code: 'CLOCK_WRONG', message: `This computer's clock says ${minuteOf(at)}, and ${isRight}. With a wrong clock nobody can say how old Junction41's list of withdrawn skills is. Set the clock, and try again.` };
  if (why === 'STALE') return { ok: false, code: 'WITHDRAWN_LIST_OLD', message: `Junction41's list of withdrawn skills is ${days} days old, so nobody knows what was withdrawn since.` };
  if (!ok) return no(`The list that came is dated ${minuteOf(is.ts)}, and that is still to come.`);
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
