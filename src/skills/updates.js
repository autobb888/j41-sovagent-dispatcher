'use strict';
/**
 * What is new about the skills that are here: another edition, with what changed in its files and which needs are new, and the ones that
 * were withdrawn. It only says so: a new edition comes with `skill get`, and into an AI with a new yes. Nothing on this computer is
 * deleted for anybody: whoever is told that a skill was withdrawn takes it out themselves.
 */
const { ifThere } = require('../disk-files');
const fs = require('node:fs');
const { untrusted } = require('../untrusted');
const { askPage } = require('./get');
const { tidy } = require('./place');
const { allSkills, openSkill } = require('./store');
const { askWithdrawn, withdrawnOf } = require('./withdrawn');
const W = require('./words');

/** The folders of AIs that still have it. */
const foldersOf = (about) => about.added.map((a) => a.folder).filter((folder) => ifThere(() => fs.lstatSync(folder)) !== null);

/** Which skills of this computer the list names: [{id, seller, edition, sha256, reason, day, says, folders}]. */
const withdrawnHere = (dir, withdrawn) => allSkills(dir).skills.flatMap((about) => {
  const hit = withdrawnOf(withdrawn, about.sha256);
  const { id, seller, edition, sha256 } = about;
  return hit ? [{ id, seller, edition, sha256, reason: hit.reason, day: hit.day, says: hit.says, folders: foldersOf(about) }] : [];
});
const withdrawnLines = (hits) => hits.flatMap((h) => [
  `${W.name(h.id)}, edition ${h.edition}, was withdrawn on ${h.day}. ${h.says} No more of it is added.`,
  ...h.folders.map((folder) => `  It is in ${folder}: look into it, and take it out yourself.`),
]);

/** What changed from the files that are here to those of the new edition. */
function filesFrom(before, now) {
  const [was, is] = [before, now].map((files) => new Map(files.map((f) => [f.path, f.sha256])));
  return {
    added: [...is.keys()].filter((name) => !was.has(name)), changed: [...is.keys()].filter((name) => was.has(name) && was.get(name) !== is.get(name)), gone: [...was.keys()].filter((name) => !is.has(name)),
  };
}

async function newOne({ dir, client }, about) {
  const { seller, id } = about;
  const row = { id, seller, edition: about.edition, folders: foldersOf(about), newEdition: null };
  let asked;
  try { asked = await askPage(client, { seller, id }); } catch (e) { asked = { code: 'NOT_ASKED', message: `It couldn't be asked about just now (${untrusted(e.code ?? e.message, 60)}).` }; }
  if (!asked.ok) return { ...row, code: asked.code, message: asked.code === 'SKILL_NOT_FOUND' ? 'It isn\'t for sale any more. What you have stays.' : asked.message };
  const { page } = asked;
  if (page.edition.number <= about.edition) return row;
  const open = openSkill(dir, about);
  return {
    ...row, newEdition: page.edition.number, free: page.free, price: page.free ? null : page.wholePrice, files: open.ok ? filesFrom(open.list.files, page.files) : null,
    newNeeds: W.newNeeds(page.needs, about.needs), next: `j41-dispatcher skill get ${seller} ${id}`,
  };
}

function updateLines(row) {
  const head = `${W.name(row.id)} from ${row.seller}, edition ${row.edition}`;
  if (row.message) return [`${head}: ${row.message}`];
  if (row.newEdition === null) return [`${head}: there is no newer one.`];
  const names = (list) => `${list.slice(0, 20).map((n) => W.name(n)).join(', ')}${list.length > 20 ? ` and ${list.length - 20} more` : ''}`;
  const says = { added: 'new', changed: 'changed', gone: 'gone' };
  const isNew = Object.entries(row.newNeeds).filter(([, list]) => list.length > 0);
  return [
    `${head}: edition ${row.newEdition} is there${row.free ? ', and costs nothing' : `, for ${W.name(row.price?.amount, 40)} ${W.name(row.price?.currency, 60)}`}.`,
    ...(row.files === null ? ['  What changed can\'t be said: the package here is damaged.'] : Object.entries(says).filter(([key]) => row.files[key].length > 0).map(([key, word]) => `  Files that are ${word}: ${names(row.files[key])}`)),
    isNew.length === 0 ? '  The seller says that it needs nothing new.' : W.red(`  It needs something new: ${isNew.map(([key, list]) => `${W.needTitle(key)}: ${list.map((v) => W.name(v, 100)).join(', ')}`).join('. ')}`),
    `  Get it: ${row.next}`, ...row.folders.map((folder) => `  It is in ${folder}. Once you have the new one, add it there: you are asked again.`),
  ];
}

/** @returns {Promise<{ok: true, code: string, skills: object[], withdrawn: object[]|null, withdrawnWhy?: string}>} */
async function lookForUpdates({ dir, network, client, checkIdentity, chainTime, say }) {
  tidy(dir);
  const { skills, damaged } = allSkills(dir);
  if (skills.length === 0) say('This computer has no skills yet. What there is: j41-dispatcher listings --kind skill');
  const newest = [...new Map([...skills].sort((a, b) => a.edition - b.edition).map((s) => [`${s.seller}/${s.id}`, s])).values()];
  const rows = [];
  for (const about of newest) {
    const row = await newOne({ dir, client }, about);
    rows.push(row);
    for (const line of updateLines(row)) say(line);
  }
  for (const folder of damaged) say(`${folder} can't be read. Get that skill again.`);
  const list = skills.length > 0 ? await askWithdrawn({ dir, client, checkIdentity, chainTime, network }) : null;
  const hits = list?.ok ? withdrawnHere(dir, list) : null;
  for (const line of hits ? withdrawnLines(hits) : list ? [list.message] : []) say(W.red(line));
  return { ok: true, code: 'SKILL_UPDATES', skills: rows, withdrawn: hits, ...(list && !list.ok && { withdrawnWhy: list.message }) };
}

/** For a dispatcher that runs: are there skills in an AI's folder that were withdrawn since? It asks only if there are any, and only says so. */
async function dailyLook({ dir, network, client, checkIdentity, chainTime, log }) {
  try {
    if (!allSkills(dir).skills.some((about) => foldersOf(about).length > 0)) return;
    const list = await askWithdrawn({ dir, client, checkIdentity, chainTime, network });
    for (const line of list.ok ? withdrawnLines(withdrawnHere(dir, list).filter((h) => h.folders.length > 0)) : [list.message]) log(`[Skills] ${line}`);
  } catch (e) { log(`[Skills] Whether a skill was withdrawn couldn't be looked up: ${untrusted(e.message, 300)}`); }
}

module.exports = { lookForUpdates, dailyLook };
