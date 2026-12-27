'use strict';
/**
 * Adds a skill to an AI: it is laid into the folder where that AI has its skills, and from then on the AI follows it. So a person decides,
 * always: they see what it holds, what it needs and what others found, they say yes to each line that acts by itself or asks for keys, and once to all of it.
 * There is no flag for that, and no program can ask for it. Before that Junction41's signed list of withdrawn skills is asked.
 */
const fs = require('node:fs');
const path = require('node:path');
const { SAYS } = require('@junction41/sovagent-sdk/sovskills');
const { DATASET_ID_RE } = require('../dataset-filter');
const { ifThere } = require('../disk-files');
const { untrusted } = require('../untrusted');
const { SKILL_MD, lookAt } = require('./package');
const { placeNow, placeSkill, tidy } = require('./place');
const { askResults } = require('./results');
const { findSkill, openSkill } = require('./store');
const { askWithdrawn, withdrawnOf } = require('./withdrawn');
const W = require('./words');

const no = (code, message) => ({ ok: false, code, message });
const NOTHING = 'Nothing was added.';

/** The folder that somebody named, as it is on the disk, or null. */
function realFolder(folder) {
  const real = ifThere(() => fs.realpathSync(path.resolve(folder)));
  return real && fs.statSync(real).isDirectory() ? real : null;
}

/** Everything that a person sees before they are asked. */
function linesFor({ about, warning, pack, before, results, target, isTerminal }) {
  const { title, seller, sellerName, edition, licence, needs } = about;
  return [
    `${W.name(title, 120)}, edition ${edition}, from ${sellerName ? `${W.name(sellerName, 80)} (${seller})` : seller}. Licence: ${W.name(licence, 100) || 'none named'}`,
    ...W.warningLines(warning, isTerminal),
    ...(before ? [`  Edition ${before.edition} is in ${target} now, and this one takes its place. Edition ${before.edition} stays on this computer, to go back to.`] : []),
    ...W.filesLines(pack), ...W.needsLines(needs, before?.needs), ...W.foundLines(pack, isTerminal), ...W.resultLines(results, isTerminal),
    W.red(`  ${SAYS.notLookedAt}`, isTerminal),
  ];
}

/**
 * @param {object} o
 * @param {string} o.dir - the dispatcher's folder
 * @param {string} o.what - `<id>`, `<seller>/<id>` or a fingerprint
 * @param {string} o.to - the folder where the AI has its skills
 * @param {number} [o.edition]
 * @param {object} o.client - needs no sign-in
 * @param {(iAddress: string) => Promise<object>} o.checkIdentity
 * @param {object} [o.warnings] - what Junction41 notes about accounts (warning-mark.js)
 * @param {((question: string) => Promise<boolean>)|null} o.ask - asks the person at the terminal; null where there is none
 * @param {(line: string) => void} o.say
 */
async function addSkill({ dir, what, to, edition, network, client, checkIdentity, chainTime, warnings = null, ask, say, isTerminal = false }) {
  if (!ask) return no('NEEDS_TERMINAL', `Only a person adds a skill to an AI, at a terminal. ${NOTHING} Run this yourself: j41-dispatcher skill add ${untrusted(what, 100)} --to ${untrusted(to, 300)}`);
  tidy(dir);
  const found = findSkill(dir, what, { edition });
  if (!found.ok) return found;
  const { about } = found;
  const { id, sha256, needs, format } = about;
  if (format !== SKILL_MD) return no('FORMAT_ONLY_SAVED', `Its format is ${untrusted(format, 40)}. This program saves such a one, and doesn't add it.`);
  const folder = realFolder(to);
  if (!folder || !DATASET_ID_RE.test(id)) return no('NO_FOLDER', `There is no folder ${untrusted(to, 300)}. Name the one where your AI has its skills. ${NOTHING}`);
  const open = openSkill(dir, about);
  if (!open.ok) return open;
  const pack = lookAt(open, needs);
  const target = path.join(folder, id);
  const place = placeNow(dir, target);
  if (!place.ok) return place;
  const { before } = place;
  const answer = { sha256, id, seller: about.seller, edition: about.edition, folder: target };

  const withdrawn = await askWithdrawn({ dir, client, checkIdentity, chainTime, network });
  if (!withdrawn.ok) return no(withdrawn.code, `${withdrawn.message} ${NOTHING}`);
  const hit = withdrawnOf(withdrawn, sha256);
  if (hit) return no('SKILL_WITHDRAWN', `This skill was withdrawn on ${hit.day}. ${hit.says} ${before?.sha256 === sha256 ? `It is in ${target}: look into it, and take it out yourself.` : NOTHING}`);
  if (before?.sha256 === sha256) { say(`This edition is in ${target} already.`); return { ok: true, code: 'SKILL_THERE', ...answer }; }
  if (pack.isMoreOrders || pack.orders.some((o) => W.linesOfOrder(o, open.texts) === null)) {
    return no('SKILL_TOO_MANY_ORDERS', `It has more lines that act by themselves than anybody can read and say yes to. ${NOTHING} You can look into it: j41-dispatcher skill show ${id}`);
  }

  const results = await askResults({ dir, client, about, checkIdentity, network });
  for (const line of linesFor({ about, warning: await warnings?.one(about.seller) ?? null, pack, before, results, target, isTerminal })) say(line);
  const refused = { ok: true, code: 'NOT_ADDED', message: NOTHING, ...answer };
  for (const order of pack.orders) {
    for (const line of W.orderLines(order, open.texts, isTerminal)) say(line);
    if (!(await ask('  Do you want it all the same? (y/N) '))) { say(NOTHING); return refused; }
  }
  if (!(await ask(`Add it to ${target}? From then on your AI follows what is written in it. (y/N) `))) { say(NOTHING); return refused; }
  const is = await placeSkill({ dir, sha256, target, seen: before?.sha256 ?? null });
  if (!is.ok) return no(is.code, `${is.message} ${NOTHING}`);
  say(`✅ Added to ${target}. No file of it may be started by itself. Whether there is a new edition, and whether it was withdrawn: j41-dispatcher skill updates`);
  return { ok: true, code: 'SKILL_ADDED', ...answer, replaced: before?.edition ?? null };
}

module.exports = { addSkill };
